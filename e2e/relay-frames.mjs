// What the browsers may send to the relay, and the checks on those frames.
// No browser code here, so the rules can be tested on their own (relay-frames.test.mjs).

/** The only fields each kind of frame may carry (app/lib/relay/relay_client.dart). */
export const RELAY_FRAME_FIELDS = Object.freeze({
  auth: ['type', 'id', 'sig'],
  send: ['type', 'to', 'body'],
  ice: ['type'],
  ping: ['type'],
});

/** A sealed envelope is a libsodium box: a 32-byte key and a 16-byte tag around the contents. */
const MIN_ENVELOPE_BYTES = 48;
/** From this length, a body that is mostly printable text is plaintext, not ciphertext. */
const READABLE_MIN_BYTES = 32;
const READABLE_SHARE = 0.9;
const BASE64 = /^[A-Za-z0-9+\/_-]+={0,2}$/;

/**
 * A profile lookup is the one send that is not sealed: "p1." and then the requester's identity
 * card, JSON {v, sign, box, sig}, which holds only public keys (docs/PROTOCOL.md §5.9).
 */
const LOOKUP_PREFIX = 'p1.';
const CARD_FIELDS = ['box', 'sig', 'sign', 'v']; // the order Object.keys(card).sort() gives
const CARD_KEY_BYTES = { sign: 32, box: 32, sig: 64 };

function mostlyPrintable(bytes) {
  let printable = 0;
  for (const b of bytes) {
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) printable += 1;
  }
  return printable / bytes.length >= READABLE_SHARE;
}

/** The problem with the card of a profile lookup, or null if it holds only public keys. */
function lookupProblem(text) {
  if (!BASE64.test(text)) return 'relay saw a profile lookup that is not base64';
  let card;
  try {
    card = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
  } catch {
    return 'relay saw a profile lookup that is not JSON';
  }
  if (card === null || typeof card !== 'object' || Array.isArray(card)) {
    return 'relay saw a profile lookup that is not a card';
  }
  const fields = Object.keys(card).sort();
  if (fields.join(',') !== CARD_FIELDS.join(',')) {
    return `relay saw a profile lookup with fields other than a card's (${fields.join(', ')})`;
  }
  if (card.v !== 1) return 'relay saw a profile lookup with an unknown card version';
  for (const [field, size] of Object.entries(CARD_KEY_BYTES)) {
    const value = card[field];
    const key = typeof value === 'string' && BASE64.test(value) ? Buffer.from(value, 'base64') : null;
    if (!key || key.length !== size) {
      return `relay saw a profile lookup whose ${field} is not ${size} bytes`;
    }
  }
  return null;
}

/**
 * The problems with the frames the browsers sent to the relay. An empty list means the relay
 * saw only logins, ICE requests, pings, profile lookups and opaque envelopes, with no readable text.
 */
export function relayFrameProblems(frames, extraLeaks = []) {
  const problems = [];
  for (const frame of frames) {
    const message = JSON.parse(frame);
    if (!Object.hasOwn(RELAY_FRAME_FIELDS, message.type)) {
      problems.push(`unexpected frame type ${message.type}`);
      continue;
    }
    for (const field of Object.keys(message)) {
      if (!RELAY_FRAME_FIELDS[message.type].includes(field)) {
        problems.push(`relay saw an unexpected field (${field}) in a ${message.type} frame`);
      }
    }
    if (message.type === 'send') {
      const body = typeof message.body === 'string' ? message.body : '';
      if (body.startsWith(LOOKUP_PREFIX)) {
        const problem = lookupProblem(body.slice(LOOKUP_PREFIX.length));
        if (problem) problems.push(problem);
      } else {
        const bytes = BASE64.test(body) ? Buffer.from(body, 'base64') : null;
        if (!bytes) {
          // The start of the body is shown so the failure can be read (test data only).
          const start = JSON.stringify(body.slice(0, 24));
          problems.push(`relay saw a send body that is not an opaque envelope (not base64), starting ${start}`);
        } else if (bytes.length < MIN_ENVELOPE_BYTES) {
          problems.push(`relay saw a send body too short to be an envelope (${bytes.length} bytes)`);
        } else if (bytes.length >= READABLE_MIN_BYTES && mostlyPrintable(bytes)) {
          problems.push('relay saw readable text in a send body');
        }
      }
    }
    // The word checks stay as a backstop, so nothing gets weaker.
    for (const leak of ['v=0', 'a=fingerprint', 'candidate:', 'sdp.', 'call.', 'guest.', 'video', ...extraLeaks]) {
      const at = frame.indexOf(leak);
      if (at >= 0) {
        const near = JSON.stringify(frame.slice(Math.max(0, at - 40), at + leak.length + 40));
        problems.push(`relay saw readable data (${leak}) near ${near}`);
      }
    }
  }
  return problems;
}
