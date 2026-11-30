import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:sodium/sodium.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../crypto/encoding.dart';
import '../crypto/identity.dart';

enum RelayStatus { offline, connecting, online }

/// An envelope received from the relay. [from] is the sender's ID as
/// authenticated by the relay; the envelope itself is verified separately.
class RelayMessage {
  const RelayMessage({required this.from, required this.body});
  final String from;
  final String body;
}

/// What the call layer needs from a relay connection (faked in tests).
abstract interface class RelayConnection {
  RelayStatus get status;
  Stream<RelayStatus> get statusChanges;
  Stream<RelayMessage> get messages;

  /// Sends an envelope. While offline, it is held for up to
  /// [RelayClient.outgoingTtl] and sent after reconnecting.
  void send(String to, String body);

  /// STUN/TURN servers for the next call, with TURN credentials that are
  /// still valid for a while. Empty if the relay offers none.
  Future<List<Map<String, dynamic>>> freshIceServers();
}

/// Connects to the Sotto relay (`server/src/relay/relay.ts`), logs in by
/// signing the relay's challenge with the identity key, and reconnects with
/// exponential backoff when the connection drops.
class RelayClient implements RelayConnection {
  RelayClient({
    required this.url,
    required this._sodium,
    required this._identity,
    WebSocketChannel Function(Uri url)? connect,
    Duration Function(int attempt)? backoff,
    DateTime Function()? clock,
    this.pingInterval = const Duration(seconds: 25),
    this.pingTimeout = const Duration(seconds: 10),
  }) : _connect = connect ?? WebSocketChannel.connect,
       _backoff = backoff ?? defaultBackoff,
       _clock = clock ?? DateTime.now;

  static const Duration outgoingTtl = Duration(seconds: 60);
  static const int maxOutgoing = 200;
  static const Duration loginTimeout = Duration(seconds: 10);

  /// How often a quiet connection is checked. After a network change (Wi-Fi
  /// to mobile data, say), a WebSocket can stay "open" for minutes without
  /// delivering anything; a ping that gets no reply in [pingTimeout] ends
  /// it, and the client reconnects.
  final Duration pingInterval;
  final Duration pingTimeout;

  /// TURN credentials older than this are refreshed before a call (the
  /// relay issues them for six hours).
  static const Duration iceMaxAge = Duration(hours: 1);

  final Uri url;
  final Sodium _sodium;
  final Identity _identity;
  final WebSocketChannel Function(Uri) _connect;
  final Duration Function(int attempt) _backoff;
  final DateTime Function() _clock;

  final _messages = StreamController<RelayMessage>.broadcast();
  final _statusChanges = StreamController<RelayStatus>.broadcast();
  final _outgoing = <({DateTime at, String json})>[];

  List<Map<String, dynamic>> _iceServers = const [];
  DateTime? _iceReceivedAt;
  Completer<void>? _iceRefresh;

  RelayStatus _status = RelayStatus.offline;
  WebSocketChannel? _channel;
  bool _running = false;
  Completer<void>? _wake;

  /// Completes to end the current connection (it stopped answering).
  Completer<void>? _abandon;
  Timer? _pingTimer;
  Timer? _pongTimer;
  Completer<bool>? _pingWaiter;

  /// Last error reported by the relay (for diagnostics), e.g. `auth-failed`.
  String? lastError;

  @override
  RelayStatus get status => _status;

  @override
  Stream<RelayStatus> get statusChanges => _statusChanges.stream;

  @override
  Stream<RelayMessage> get messages => _messages.stream;

  /// 1 s, 2 s, 4 s … capped at 30 s, with jitter so clients don't reconnect
  /// in lockstep after a server restart.
  static Duration defaultBackoff(int attempt) {
    final base = min(30000, 1000 * pow(2, min(attempt, 5)).toInt());
    return Duration(milliseconds: base ~/ 2 + Random().nextInt(base ~/ 2 + 1));
  }

  /// The string signed at login: the host the client connected to, as an
  /// HTTP Host header names it (`name`, or `name:port` for a port that isn't
  /// the scheme's default).
  @visibleForTesting
  static String hostOf(Uri url) {
    final secure = url.scheme == 'wss' || url.scheme == 'https';
    final defaultPort = secure ? 443 : 80;
    return url.hasPort && url.port != defaultPort
        ? '${url.host}:${url.port}'
        : url.host;
  }

  static List<int> authMessage(List<int> nonce, String host) => concatBytes([
    domainLabel('sotto-relay-auth-v1'),
    nonce,
    utf8.encode(host.toLowerCase()),
  ]);

  /// The ICE servers last received from the relay.
  List<Map<String, dynamic>> get iceServers => _iceServers;

  @override
  Future<List<Map<String, dynamic>>> freshIceServers() async {
    final receivedAt = _iceReceivedAt;
    final stale =
        receivedAt == null || _clock().difference(receivedAt) > iceMaxAge;
    if (stale && _status == RelayStatus.online) {
      final refresh = _iceRefresh ??= Completer<void>();
      _write(jsonEncode({'type': 'ice'}));
      try {
        await refresh.future.timeout(const Duration(seconds: 3));
      } on TimeoutException {
        // Use what we have.
      } finally {
        if (identical(_iceRefresh, refresh)) _iceRefresh = null;
      }
    }
    return _iceServers;
  }

  void _setIce(Object? ice) {
    if (ice is! List) return;
    _iceServers = [
      for (final server in ice)
        if (server is Map<String, dynamic> && server['urls'] is List) server,
    ];
    _iceReceivedAt = _clock();
    final refresh = _iceRefresh;
    if (refresh != null && !refresh.isCompleted) refresh.complete();
  }

  void start() {
    if (_running) return;
    _running = true;
    unawaited(_run());
  }

  Future<void> stop() async {
    _running = false;
    if (_wake case final wake? when !wake.isCompleted) wake.complete();
    if (_abandon case final abandon? when !abandon.isCompleted) {
      abandon.complete();
    }
    _completePing(false);
    await _channel?.sink.close();
    _setStatus(RelayStatus.offline);
  }

  /// Skips the current backoff wait and reconnects now (e.g. network is back).
  void reconnectNow() {
    if (_wake case final wake? when !wake.isCompleted) wake.complete();
  }

  /// The network may have changed (a call's connection dropped, the browser
  /// came back online): if connected, makes sure the connection still
  /// answers within [timeout], and reconnects otherwise; if not connected,
  /// reconnects now.
  void checkConnection({Duration timeout = const Duration(seconds: 5)}) {
    if (_status == RelayStatus.online) {
      _ping(timeout);
    } else {
      reconnectNow();
    }
  }

  /// Like [checkConnection], but completes once the relay replies or
  /// reconnects (or [timeout] elapses), so Android can release its wake lock
  /// as soon as the check settles.
  Future<bool> verifyConnection({
    Duration timeout = const Duration(seconds: 5),
  }) async {
    if (_status != RelayStatus.online) {
      reconnectNow();
      try {
        await statusChanges
            .firstWhere((s) => s == RelayStatus.online)
            .timeout(timeout);
        return true;
      } on TimeoutException {
        return false;
      } on StateError {
        return false;
      }
    }
    final waiter = _pingWaiter ??= Completer<bool>();
    _ping(timeout);
    return waiter.future;
  }

  /// Sends a ping unless one is already waiting for its reply. Any message
  /// from the relay counts as the reply (a relay without `ping` answers
  /// with an error, which proves the connection works just as well).
  void _ping(Duration timeout) {
    final channel = _channel;
    if (channel == null || _pongTimer != null) return;
    _writeTo(channel, jsonEncode({'type': 'ping'}));
    _pongTimer = Timer(timeout, () {
      _pongTimer = null;
      _completePing(false);
      if (_abandon case final abandon? when !abandon.isCompleted) {
        abandon.complete();
      }
    });
  }

  void _heard() {
    _pongTimer?.cancel();
    _pongTimer = null;
    _completePing(true);
  }

  void _completePing(bool ok) {
    final waiter = _pingWaiter;
    _pingWaiter = null;
    if (waiter != null && !waiter.isCompleted) waiter.complete(ok);
  }

  @override
  void send(String to, String body) {
    final json = jsonEncode({'type': 'send', 'to': to, 'body': body});
    if (_status == RelayStatus.online) {
      _write(json);
      return;
    }
    _outgoing.add((at: _clock(), json: json));
    while (_outgoing.length > maxOutgoing) {
      _outgoing.removeAt(0);
    }
  }

  Future<void> _run() async {
    var attempt = 0;
    while (_running) {
      _setStatus(RelayStatus.connecting);
      var reachedOnline = false;
      try {
        final channel = _connect(url);
        _channel = channel;
        await channel.ready;
        reachedOnline = await _session(channel);
      } catch (_) {
        // Connection failed; retry below.
      }
      _channel = null;
      if (!_running) break;
      _setStatus(RelayStatus.offline);
      if (reachedOnline) attempt = 0;
      final wake = _wake = Completer<void>();
      await Future.any([
        Future<void>.delayed(_backoff(attempt++)),
        wake.future,
      ]);
    }
    _setStatus(RelayStatus.offline);
  }

  /// Runs one connection until it closes, or stops answering. Returns
  /// whether login succeeded.
  Future<bool> _session(WebSocketChannel channel) async {
    var loggedIn = false;
    final abandon = _abandon = Completer<void>();
    final timeout = Timer(loginTimeout, () {
      if (!loggedIn && !abandon.isCompleted) abandon.complete();
    });
    final subscription = channel.stream.listen(
      (raw) {
        _heard();
        if (raw is! String) return;
        if (_handleSafely(channel, raw)) {
          if (!loggedIn) {
            loggedIn = true;
            _pingTimer = Timer.periodic(
              pingInterval,
              (_) => _ping(pingTimeout),
            );
          }
        }
      },
      onError: (Object _) {
        if (!abandon.isCompleted) abandon.complete();
      },
      onDone: () {
        if (!abandon.isCompleted) abandon.complete();
      },
      cancelOnError: true,
    );
    try {
      await abandon.future;
    } finally {
      timeout.cancel();
      _pingTimer?.cancel();
      _pingTimer = null;
      _pongTimer?.cancel();
      _pongTimer = null;
      _completePing(false);
      _abandon = null;
      await subscription.cancel();
      // A dead connection may never finish closing: don't wait for it.
      unawaited(channel.sink.close().catchError((Object _) {}));
    }
    return loggedIn;
  }

  /// Handles one message from the relay. Returns whether it was the login
  /// confirmation.
  bool _handle(WebSocketChannel channel, String raw) {
    final Map<String, dynamic> message;
    try {
      message = jsonDecode(raw) as Map<String, dynamic>;
    } catch (_) {
      return false;
    }
    switch (message['type']) {
      case 'challenge':
        final nonce = b64Decode(message['nonce'] as String);
        if (nonce.length != 32) {
          lastError = 'bad-challenge';
          return false;
        }
        final dialed = hostOf(url);
        // The relay names itself in its challenge, and we sign only for that
        // name. A name other than the one we dialed means the challenge came
        // from another relay, forwarded to us by one that opened its own
        // connection to this one: sign nothing, and drop the connection.
        final named = message['server'];
        if (named is! String) {
          // A relay that names nothing could be forwarding a challenge from
          // another relay that doesn't name itself either, and the signature
          // would work there. Sign for no relay that doesn't name itself.
          lastError = 'relay-too-old';
          unawaited(channel.sink.close().catchError((Object _) {}));
          return false;
        }
        if (named.toLowerCase() != dialed.toLowerCase()) {
          lastError = 'wrong-server';
          debugPrint('relay: the challenge names another server, not signing');
          unawaited(channel.sink.close().catchError((Object _) {}));
          return false;
        }
        final signature = _sodium.crypto.sign.detached(
          message: Uint8List.fromList(authMessage(nonce, named)),
          secretKey: _identity.signSecretKey,
        );
        _writeTo(
          channel,
          jsonEncode({
            'type': 'auth',
            'id': _identity.id,
            'sig': b64Encode(signature),
          }),
        );
      case 'ready':
        _setIce(message['ice']);
        _setStatus(RelayStatus.online);
        _flushOutgoing(channel);
        return true;
      case 'message':
        final from = message['from'];
        final body = message['body'];
        if (from is String && body is String) {
          _messages.add(RelayMessage(from: from, body: body));
        }
      case 'ice':
        _setIce(message['ice']);
      case 'error':
        lastError = message['code'] as String?;
    }
    return false;
  }

  /// Handles a frame. A frame that can't be handled (malformed, or of a
  /// shape this client doesn't read) is ignored, so it can't end the session.
  bool _handleSafely(WebSocketChannel channel, String raw) {
    try {
      return _handle(channel, raw);
    } catch (e) {
      lastError = 'bad-frame';
      debugPrint('relay: ignored a frame it could not handle: $e');
      return false;
    }
  }

  /// Writes to the current connection. A connection that is closing can't take
  /// the write; the session notices that and reconnects, so this never throws.
  void _write(String json) {
    final channel = _channel;
    if (channel != null) _writeTo(channel, json);
  }

  void _writeTo(WebSocketChannel channel, String json) {
    try {
      channel.sink.add(json);
    } catch (_) {
      // Closing: the session ends on its own.
    }
  }

  void _flushOutgoing(WebSocketChannel channel) {
    final cutoff = _clock().subtract(outgoingTtl);
    for (final item in _outgoing) {
      if (item.at.isAfter(cutoff)) channel.sink.add(item.json);
    }
    _outgoing.clear();
  }

  void _setStatus(RelayStatus status) {
    if (_status == status) return;
    _status = status;
    _statusChanges.add(status);
  }
}
