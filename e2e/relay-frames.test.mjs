// Tests for the relay-frame checks in relay-frames.mjs. `npm test` runs this first; no browser needed.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { relayFrameProblems } from './relay-frames.mjs';

const random = (bytes) => randomBytes(bytes).toString('base64url');
const send = (body, extra = {}) => JSON.stringify({ type: 'send', to: random(32), body, ...extra });
/** A profile lookup as the app sends it: "p1." and the requester's public identity card. */
const lookup = (fields = {}) =>
  `p1.${Buffer.from(
    JSON.stringify({ v: 1, sign: random(32), box: random(32), sig: random(64), ...fields }),
  ).toString('base64url')}`;

test('an opaque envelope is allowed', () => {
  assert.deepEqual(relayFrameProblems([send(random(120))]), []);
});

test('a profile lookup is allowed when it carries only the public card', () => {
  assert.deepEqual(relayFrameProblems([send(lookup())]), []);
});

test('a profile lookup may not carry anything but the card fields', () => {
  const extra = relayFrameProblems([send(lookup({ name: 'Meera Rao' }))]);
  assert.match(extra.join('\n'), /fields other than a card's \(box, name, sig, sign, v\)/);
  const missing = relayFrameProblems([send(lookup({ sig: undefined }))]);
  assert.match(missing.join('\n'), /fields other than a card's \(box, sign, v\)/);
});

test('a profile lookup needs keys of the right size and a known card version', () => {
  const box = relayFrameProblems([send(lookup({ box: random(31) }))]);
  assert.match(box.join('\n'), /box is not 32 bytes/);
  const sig = relayFrameProblems([send(lookup({ sig: random(32) }))]);
  assert.match(sig.join('\n'), /sig is not 64 bytes/);
  const version = relayFrameProblems([send(lookup({ v: 2 }))]);
  assert.match(version.join('\n'), /unknown card version/);
});

test('plaintext in a send body is refused, and the start of it is shown', () => {
  const problems = relayFrameProblems([send('{"name":"Meera Rao"}')]);
  assert.match(problems[0], /not an opaque envelope \(not base64\), starting ".*Meera/);
});

test('readable text dressed up as base64 is refused', () => {
  const text = Buffer.from('Meera Rao is calling you about the quarterly plan today').toString(
    'base64url',
  );
  assert.match(relayFrameProblems([send(text)]).join('\n'), /readable text in a send body/);
});

test('a body too short to be an envelope is refused', () => {
  const problems = relayFrameProblems([send(random(20))]);
  assert.match(problems.join('\n'), /too short to be an envelope \(20 bytes\)/);
});

test('only the frame types and fields the protocol allows', () => {
  const type = relayFrameProblems([JSON.stringify({ type: 'hello' })]);
  assert.match(type.join('\n'), /unexpected frame type hello/);
  const field = relayFrameProblems([send(random(120), { extra: 1 })]);
  assert.match(field.join('\n'), /unexpected field \(extra\)/);
});

test('call data in any frame is refused by the word checks', () => {
  const frame = JSON.stringify({ type: 'send', to: 'video', body: random(120) });
  assert.match(relayFrameProblems([frame]).join('\n'), /readable data \(video\)/);
});
