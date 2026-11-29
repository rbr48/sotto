import type { WebSocket } from 'ws';
import { newChallenge, verifyAuth } from './auth.js';
import { isValidId } from './ids.js';
import { ConnectionCounter, TokenBucket } from './limits.js';
import { MessageQueue, type QueueLimits } from './queue.js';
import type { IceServer } from './turn.js';

/**
 * The Sotto relay: routes end-to-end encrypted envelopes between Sotto IDs.
 *
 * It can't read envelope bodies (they are sealed to the recipient) and it
 * keeps everything in memory: who is connected, and envelopes waiting up to
 * `queue.ttlMs` for a recipient to connect. Nothing is logged or stored.
 *
 * Protocol (JSON text frames):
 *
 *   server → { type: "challenge", nonce, server }
 *   client → { type: "auth", id, sig }          sig over auth.ts:authMessage
 *   server → { type: "ready", id, ice }          ice = STUN/TURN servers
 *   client → { type: "ice" }                    fresh TURN credentials
 *   server → { type: "ice", ice }
 *   client → { type: "send", to, body, ref? }   body = envelope (opaque)
 *   server → { type: "message", from, body }    from = authenticated sender
 *   server → { type: "ack", ref, status }       delivered | queued | dropped
 *   server → { type: "error", code }
 */
export interface RelayLimits {
  authTimeoutMs: number;
  /**
   * How often the relay pings sockets. A socket with no activity (no frame and
   * no pong) for a full interval is closed.
   */
  pingIntervalMs: number;
  maxBodyChars: number;
  messagesPerSec: number;
  messageBurst: number;
  maxConnectionsPerAddress: number;
  maxDevicesPerId: number;
  /**
   * Most bytes the relay will hold for one device that isn't reading its
   * socket. Past this, envelopes for that device are dropped, so a stalled or
   * slow device can't make the relay buffer without bound.
   */
  maxBufferedBytes: number;
  queue: QueueLimits;
}

export const DEFAULT_LIMITS: RelayLimits = {
  authTimeoutMs: 10_000,
  pingIntervalMs: 30_000,
  maxBodyChars: 72 * 1024,
  messagesPerSec: 20,
  messageBurst: 60,
  maxConnectionsPerAddress: 20,
  maxDevicesPerId: 5,
  maxBufferedBytes: 1024 * 1024,
  queue: {
    ttlMs: 60_000,
    maxPerRecipient: 50,
    maxTotalBytes: 64 * 1024 * 1024,
    maxBytesPerSource: 4 * 1024 * 1024,
  },
};

export type RelayErrorCode =
  | 'bad-message'
  | 'auth-failed'
  | 'auth-timeout'
  | 'not-authenticated'
  | 'bad-recipient'
  | 'too-large'
  | 'rate-limited'
  | 'too-many-connections'
  | 'too-many-devices';

/** WebSocket close codes used by the relay. */
export const CloseCode = {
  authFailed: 4001,
  authTimeout: 4002,
  tooManyDevices: 4003,
  tryAgainLater: 1013,
} as const;

interface Connection {
  ws: WebSocket;
  id: string | null;
  nonce: Buffer;
  bucket: TokenBucket;
  /** Opaque key for the client's network address (see ConnectionCounter). */
  source: string;
  /** Unique per connection, so the queue can tell devices apart. */
  serial: number;
  /** Whether the client answered a ping or sent a frame since the last sweep. */
  alive: boolean;
}

export class Relay {
  private readonly connections = new Set<Connection>();
  private readonly online = new Map<string, Set<Connection>>();
  private readonly queue: MessageQueue;
  private readonly addresses: ConnectionCounter;
  private readonly pruneTimer: NodeJS.Timeout;
  private readonly pingTimer: NodeJS.Timeout;
  private nextSerial = 1;

  constructor(
    private readonly limits: RelayLimits = DEFAULT_LIMITS,
    /** Fresh ICE servers (with new TURN credentials) for each request. */
    private readonly iceServers: () => IceServer[] = () => [],
    /** This relay's name, signed into every login (see auth.ts). */
    private readonly serverName: string,
  ) {
    if (serverName === '') throw new Error('SOTTO_DOMAIN must be set');
    this.queue = new MessageQueue(limits.queue);
    this.addresses = new ConnectionCounter(limits.maxConnectionsPerAddress);
    this.pruneTimer = setInterval(() => this.queue.prune(), 10_000);
    this.pruneTimer.unref();
    this.pingTimer = setInterval(() => this.sweepDead(), limits.pingIntervalMs);
    this.pingTimer.unref();
  }

  /** Number of distinct IDs online (aggregate only). */
  get onlineCount(): number {
    return this.online.size;
  }

  get queuedCount(): number {
    return this.queue.size;
  }

  close(): void {
    clearInterval(this.pruneTimer);
    clearInterval(this.pingTimer);
  }

  /**
   * Takes over a freshly upgraded WebSocket. `address` identifies the client
   * network address for connection limits only; the Host header plays no part
   * in the login (see auth.ts).
   */
  attach(ws: WebSocket, address: string): void {
    const handle = this.addresses.acquire(address);
    if (handle === null) {
      send(ws, { type: 'error', code: 'too-many-connections' });
      ws.close(CloseCode.tryAgainLater, 'too many connections');
      return;
    }
    const conn: Connection = {
      ws,
      id: null,
      nonce: newChallenge(),
      bucket: new TokenBucket(this.limits.messagesPerSec, this.limits.messageBurst),
      source: handle,
      serial: this.nextSerial++,
      alive: true,
    };
    this.connections.add(conn);
    const authTimer = setTimeout(() => {
      if (conn.id === null) {
        send(ws, { type: 'error', code: 'auth-timeout' });
        ws.close(CloseCode.authTimeout, 'auth timeout');
      }
    }, this.limits.authTimeoutMs);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      conn.alive = true;
      if (isBinary) {
        ws.close(1003, 'binary not supported');
        return;
      }
      this.onMessage(conn, data.toString());
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      this.connections.delete(conn);
      this.addresses.release(handle);
      this.goOffline(conn);
    });
    ws.on('error', () => ws.terminate());

    send(ws, {
      type: 'challenge',
      nonce: conn.nonce.toString('base64url'),
      server: this.serverName,
    });
  }

  /** Closes sockets that stopped answering. A dropped connection sends no close frame. */
  private sweepDead(): void {
    for (const conn of this.connections) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      if (conn.ws.readyState === conn.ws.OPEN) conn.ws.ping();
    }
  }

  private onMessage(conn: Connection, raw: string): void {
    if (!conn.bucket.take()) {
      send(conn.ws, { type: 'error', code: 'rate-limited' });
      return;
    }
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      message = parsed as Record<string, unknown>;
    } catch {
      send(conn.ws, { type: 'error', code: 'bad-message' });
      return;
    }

    // Clients check that a quiet connection still works (browsers can't see
    // WebSocket-level pings).
    if (message.type === 'ping') {
      send(conn.ws, { type: 'pong' });
      return;
    }

    if (conn.id === null) {
      if (message.type !== 'auth') {
        send(conn.ws, { type: 'error', code: 'not-authenticated' });
        return;
      }
      this.authenticate(conn, message.id, message.sig);
      return;
    }

    if (message.type === 'ice') {
      send(conn.ws, { type: 'ice', ice: this.iceServers() });
      return;
    }
    if (message.type !== 'send') {
      send(conn.ws, { type: 'error', code: 'bad-message' });
      return;
    }
    const ref = typeof message.ref === 'string' && message.ref.length <= 64 ? message.ref : null;
    if (!isValidId(message.to)) {
      send(conn.ws, { type: 'error', code: 'bad-recipient' });
      return;
    }
    if (typeof message.body !== 'string' || message.body.length === 0) {
      send(conn.ws, { type: 'error', code: 'bad-message' });
      return;
    }
    if (message.body.length > this.limits.maxBodyChars) {
      send(conn.ws, { type: 'error', code: 'too-large' });
      return;
    }
    const status = this.route(conn.id, message.to, message.body, conn.source);
    if (ref !== null) send(conn.ws, { type: 'ack', ref, status });
  }

  private authenticate(conn: Connection, id: unknown, sig: unknown): void {
    if (!verifyAuth(id, sig, conn.nonce, this.serverName)) {
      send(conn.ws, { type: 'error', code: 'auth-failed' });
      conn.ws.close(CloseCode.authFailed, 'auth failed');
      return;
    }
    const verifiedId = id as string;
    const devices = this.online.get(verifiedId) ?? new Set<Connection>();
    if (devices.size >= this.limits.maxDevicesPerId) {
      send(conn.ws, { type: 'error', code: 'too-many-devices' });
      conn.ws.close(CloseCode.tooManyDevices, 'too many devices');
      return;
    }
    conn.id = verifiedId;
    devices.add(conn);
    this.online.set(verifiedId, devices);
    send(conn.ws, { type: 'ready', id: verifiedId, ice: this.iceServers() });
    // Envelopes held for this ID go to every device that logs in while they
    // wait, as live envelopes go to every connected device.
    for (const queued of this.queue.undelivered(verifiedId, conn.serial)) {
      send(conn.ws, { type: 'message', from: queued.from, body: queued.body });
    }
  }

  private route(
    from: string,
    to: string,
    body: string,
    source: string,
  ): 'delivered' | 'queued' | 'dropped' {
    const devices = this.online.get(to);
    if (devices !== undefined) {
      let open = 0;
      let delivered = 0;
      for (const device of devices) {
        if (device.ws.readyState !== device.ws.OPEN) continue;
        open += 1;
        // A device that isn't reading its socket gets nothing more. Holding
        // data for it is what would let a sender exhaust the relay's memory.
        if (device.ws.bufferedAmount > this.limits.maxBufferedBytes) continue;
        send(device.ws, { type: 'message', from, body });
        delivered += 1;
      }
      if (delivered > 0) return 'delivered';
      // Connected but not reading: there is nothing to hold the envelope for.
      if (open > 0) return 'dropped';
    }
    return this.queue.push(to, from, body, source) ? 'queued' : 'dropped';
  }

  private goOffline(conn: Connection): void {
    if (conn.id === null) return;
    const devices = this.online.get(conn.id);
    devices?.delete(conn);
    if (devices?.size === 0) this.online.delete(conn.id);
  }
}

function send(ws: WebSocket, message: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}
