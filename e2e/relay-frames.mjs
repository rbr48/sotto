// What the browsers may send to the relay, and the checks on those frames.
// No browser code here, so the rules can be tested on their own.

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

function mostlyPrintable(bytes) {
  let printable = 0;
  for (const b of bytes) {
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) printable += 1;
  }
  return printable / bytes.length >= READABLE_SHARE;
}

/**
 * The problems with the frames the browsers sent to the relay. An empty list means the relay
 * saw only logins, ICE requests, pings and opaque envelopes, with no readable text.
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
      const bytes = BASE64.test(body) ? Buffer.from(body, 'base64') : null;
      if (!bytes) {
        problems.push('relay saw a send body that is not an opaque envelope (not base64)');
      } else if (bytes.length < MIN_ENVELOPE_BYTES) {
        problems.push(`relay saw a send body too short to be an envelope (${bytes.length} bytes)`);
      } else if (bytes.length >= READABLE_MIN_BYTES && mostlyPrintable(bytes)) {
        problems.push('relay saw readable text in a send body');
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
