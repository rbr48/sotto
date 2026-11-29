# Sotto Protocol — Identity, Envelopes and Local Storage (v1)

This document specifies how Sotto identities are formed, how messages are encrypted end to end, and how the app stores and backs up data on the device. It is implemented in `app/lib/crypto/` (Dart, native and web) and independently in `tools/crypto-vectors/gen.js` (Node.js), which produces the known-answer test vectors in `app/lib/crypto/test_vectors.dart`.

All primitives come from **libsodium 1.0.22** (the same sumo build on Android, Windows, Linux and the web; libsodium.js 0.8.4 on the web). No custom cryptographic primitives are used.

## 1. Conventions

- **base64url** means RFC 4648 §5 *without* padding. Decoders must reject padding, the standard alphabet, and non-canonical encodings (for example `AB` for a single byte), so every value has exactly one text form.
- **Domain labels** are ASCII strings followed by a single zero byte, written as `"label\0"`. They make each signature and hash usable for exactly one purpose.
- `||` is byte concatenation.

## 2. Identity

### 2.1 Keys

Every identity is derived from a 32-byte **master secret**:

| Key | Derivation |
|---|---|
| Ed25519 signing key pair | `crypto_sign_seed_keypair(crypto_kdf_derive_from_key(32, 1, "sottoid1", master))` |
| X25519 encryption key pair | `crypto_box_seed_keypair(crypto_kdf_derive_from_key(32, 2, "sottoid1", master))` |

- **Professionals** generate the master secret once (`crypto_kdf_keygen`) and keep it in the operating system keystore (Android Keystore, Windows DPAPI, Linux libsecret). Backups only need the master secret.
- **Guests** generate a fresh identity for each call and keep it only in memory.

Separate keys for signing and encryption avoid converting Ed25519 keys to X25519, which would require libsodium's larger "sumo" build on the web, and keep each key to a single purpose.

### 2.2 Identity ID

A user's **ID** (their address on the relay) is the base64url Ed25519 public key: 43 characters.

### 2.3 Identity card

An identity card binds the encryption key to the signing key so it can be sent over an untrusted channel:

```json
{"v":1,"sign":"<Ed25519 pk>","box":"<X25519 pk>","sig":"<signature>"}
```

`sig = crypto_sign_detached("sotto-card-v1\0" || sign_pk || box_pk, sign_sk)`

A valid card proves that the holder of the signing key chose this encryption key. It does **not** prove who the person is; safety numbers (§4) and, later, signed guest links do that.

## 3. Envelopes

Every end-to-end message is an envelope: a signed inner message, sealed to the recipient.

### 3.1 Inner message

UTF-8 JSON object:

| Field | Type | Meaning |
|---|---|---|
| `v` | int | Protocol version, `1` |
| `from` | string | Sender ID (base64url Ed25519 pk) |
| `fromBox` | string | Sender's X25519 pk, so the recipient can reply |
| `to` | string | Recipient ID |
| `ts` | int | Sender's clock, Unix milliseconds |
| `n` | string | 16 random bytes, base64url |
| `type` | string | Message type, e.g. `sdp.offer` |
| `callId` | string? | Optional call identifier |
| `body` | object | Type-specific content |

Maximum inner size: 48 KiB.

### 3.2 Sealing

```
signature = crypto_sign_detached("sotto-msg-v1\0" || inner, sender.sign_sk)    // 64 bytes
envelope  = base64url(crypto_box_seal(signature || inner, recipient.box_pk))
```

The signature is computed over the exact inner bytes that are sent, so no JSON canonicalisation is needed.

### 3.3 Opening

A recipient MUST perform these checks in order, and reject the envelope at the first failure:

| # | Check | Error |
|---|---|---|
| 1 | Valid base64url, at least `sealBytes + 64 + 2` bytes | `malformed` |
| 2 | `crypto_box_seal_open` succeeds with own encryption key | `undecryptable` |
| 3 | Inner is valid JSON with all fields, `v == 1`, 32-byte keys, 16-byte nonce, non-empty `type` | `invalidMessage` |
| 4 | `to` equals own ID | `wrongRecipient` |
| 5 | Signature verifies against `from` | `badSignature` |
| 6 | If an expected sender is known (relay-authenticated address, or the call's peer), `from` equals it | `unexpectedSender` |
| 7 | `now − 2 min ≤ ts ≤ now + 2 min` | `expired` |
| 8 | `(from, n)` not seen in the last 4 min 1 s | `replayed` |

Only after all checks pass is `(from, n)` recorded. The record is kept in memory only, so it starts empty when the app restarts.

### 3.4 Properties

- **Confidentiality:** only the recipient's X25519 key opens the envelope. The relay sees only the outer routing data.
- **Sender authentication:** the Ed25519 signature; the sealed box itself is anonymous.
- **No re-addressing:** `to` is signed, so a recipient can't forward a signed message to a third party as if it were addressed to them.
- **Replay protection:** timestamp window plus nonce cache.
- **Not provided in v1:** forward secrecy for signaling. Compromise of a long-term encryption key would expose past signaling captured by an attacker (SDP, ICE candidates, call metadata). Call **media** keeps forward secrecy, because DTLS-SRTP keys are ephemeral. See `THREAT_MODEL.md`.

## 4. Safety numbers

```
(lo, hi) = the two Ed25519 public keys, sorted by bytes
h        = BLAKE2b-512("sotto-safety-v1\0" || lo || hi)       // crypto_generichash, 64 bytes, no key
groups   = for i in 0..11: (big-endian uint40 of h[5i .. 5i+5]) mod 100000, zero-padded to 5 digits
number   = groups joined with spaces                             // 12 groups, 60 digits
```

Both people compute the same number. If a relay substituted either identity card, the numbers would differ.

## 5. Relay protocol (Phase 3)

The relay (`server/src/relay/`) routes envelopes between Sotto IDs over a WebSocket at `/relay`. All frames are UTF-8 JSON.

### 5.1 Login

```
server → {"type":"challenge","nonce":"<32 random bytes>","server":"<this relay's name>"}
client → {"type":"auth","id":"<Sotto ID>","sig":"<signature>"}
server → {"type":"ready","id":"<Sotto ID>"}            or  {"type":"error","code":"auth-failed"} + close 4001
```

`sig = crypto_sign_detached("sotto-relay-auth-v1\0" || nonce || lowercase(server), sign_sk)`, where `server` is the name the relay sends in its challenge: its own name, `SOTTO_DOMAIN` (`name` or `name:port` for non-default ports). The relay signs in and verifies with its own name, never with the `Host` header of the connection, which a malicious relay can set to anything. A client checks that the challenge's `server` is the server it dialed, and signs nothing if it isn't: that stops a relay forwarding another server's challenge to a victim. A relay that doesn't send `server` gets no signature: its challenge could be forwarded to another relay that doesn't name itself, and the signature would work there. Relays older than this rule must be updated to name themselves. Clients that don't log in within 10 s are disconnected (close 4002).

### 5.2 Messages

```
client → {"type":"send","to":"<Sotto ID>","body":"<envelope>","ref":"<optional, ≤64 chars>"}
server → {"type":"message","from":"<authenticated sender ID>","body":"<envelope>"}     (to every device of the recipient)
server → {"type":"ack","ref":"…","status":"delivered" | "queued" | "dropped"}           (only if ref was given)
server → {"type":"error","code":"bad-message" | "bad-recipient" | "too-large" | "rate-limited" | "not-authenticated" | …}
client → {"type":"ping"}   server → {"type":"pong"}                                      (also before login)
```

Clients send `ping` every 25 s, and right away when a call loses its connection or the browser comes back online. If nothing at all arrives within 10 s (5 s for the immediate check), the connection is considered dead (after a network change a WebSocket can stay "open" for minutes without delivering anything): the client drops it and reconnects. An older relay answers `ping` with `bad-message`, which proves the connection works just as well. The relay closes a connection that stays silent (no frame from the client, no pong to its WebSocket ping) for 30–60 s, so the 25 s `ping` keeps a healthy connection open.

- The relay never reads `body`. It attaches `from` itself; anything the client puts there is ignored.
- Recipients receive `from` and must open the envelope with `expectedSender = from` (§3.3 check 6).
- If the recipient has no connected device, the envelope is held **in memory** for up to 60 s (at most 50 per recipient, 4 MiB per source address, 64 MiB in total). Each device that logs in while it waits receives it once; otherwise it is dropped. A device that isn't reading its socket gets nothing more (the relay holds at most 1 MiB for it), and the sender's ack says `dropped`.

### 5.3 STUN/TURN servers

`ready` carries `"ice": [ {"urls": ["stun:…"]}, {"urls": ["turn:…", "turns:…"], "username": "…", "credential": "…"} ]`, usable directly as WebRTC `iceServers`. Clients refresh credentials older than one hour before a call with `{"type":"ice"}` → `{"type":"ice","ice":[…]}`. Only logged-in clients receive credentials.

TURN credentials follow coturn's `use-auth-secret` scheme: `username = "<unix expiry>:<random>"`, `credential = base64(HMAC-SHA1(secret, username))`, valid for 6 hours. Usernames contain no Sotto ID, and nothing is stored.

With **Hide my IP address**, the app sets `iceTransportPolicy: "relay"`, so it only offers TURN relay candidates and the other person never learns its IP address.

### 5.4 Limits (in memory, defaults)

| Limit | Value |
|---|---|
| WebSocket frame | 96 KiB |
| Envelope (`body`) | 72 Ki characters |
| Messages per connection | 20/s, bursts of 60 |
| Connections per network address | 20 (addresses kept only as an HMAC under a random per-process key) |
| Devices per Sotto ID | 5 |
| Held for a device that isn't reading its socket | 1 MiB |
| Held for offline recipients, per source address | 4 MiB |

### 5.5 Call messages (inside envelopes)

| `type` | Direction | `body` |
|---|---|---|
| `call.invite` | caller → callee | `{"video": bool, "name"?: string}` |
| `call.ringing` | callee → caller | `{}` |
| `call.accept` / `call.reject` | callee → caller | `{"name"?: string}` / `{}` |
| `call.busy` | callee → caller | `{}` (callee is in another call) |
| `call.cancel` | caller → callee | `{}` (hung up before answer, or 45 s without answer) |
| `call.end` | either | `{}` |
| `sdp.offer` / `sdp.answer` | caller → callee / callee → caller | `{"sdp": "…"}`; during the call `{"sdp": "…", "restart": n}` |
| `ice.candidate` | either | `{"candidate", "sdpMid", "sdpMLineIndex"}` |
| `call.restart` | callee → caller | `{}` (the callee lost the connection and asks for an ICE restart) |

`name` is the sender's own profile name (the professional's app; guests and browser quick calls send none). It is not verified: the other side shows it only if the sender isn't a contact, as *“Name (not in your contacts)”*, cleaned of control characters and cut to 80 characters. `call.accept` may carry `{"auto": true}` when the callee's device answered automatically (an admitted guest, or a trusted caller with auto-answer on); both sides then show *Auto-answered* (not shown for guest admissions). Every call message carries the same random `callId` (16 bytes). Messages for another call, or from anyone but the call's peer, are ignored. An incoming call stops ringing after 60 s if no `call.cancel` arrives; media setup must finish within 30 s of acceptance.

**Reconnecting.** When a connected call's WebRTC connection becomes `disconnected` or `failed` (e.g. Wi-Fi to mobile data), both apps show *Reconnecting…*, check their relay connection (§5.2), and look for a new path with an ICE restart; the call and its media tracks stay as they are. Only the caller sends offers, so the two sides never offer at once: a numbered `sdp.offer` with `"restart": n` (made after `restartIce()`), answered by an `sdp.answer` carrying the same `n`; answers to an older number are ignored. The callee asks for a restart with `call.restart`. A `disconnected` connection gets 2 s to recover by itself first; a `failed` one restarts at once. Attempts repeat every 8 s and right after the relay connection comes back; without a new path within 45 s, the call ends as failed (`call.end`).

### 5.6 Call links (Phase 3)

A call link is `https://<host>/?call=<base64url(identity card JSON)>`. It contains only public keys and lets anyone ring its owner. Opened in a browser, it dials right away with a temporary identity. Clients should get guest links (§5.7) instead; colleagues, contact links (§5.8).

### 5.7 Guest links (Phase 5)

A guest link is `https://<host>/#g=<payload>`. Everything after `#` stays in the browser and is never sent to the web server or the relay.

`payload = base64url(JSON {v:1, card, lid, s, n, exp?, sig})`:

| Field | Meaning |
|---|---|
| `card` | The professional's identity card (§2.3) |
| `lid` | Link ID (16 random bytes) |
| `s` | Link secret (16 random bytes); proves the guest holds the link |
| `n` | Name shown to the guest |
| `exp` | Optional expiry (Unix seconds); one-time links expire after 7 days |
| `sig` | `Ed25519("sotto-link-v1\0" || JSON[sign_pk, box_pk, lid, s, n, exp])` by the professional |

The guest's page verifies the card and `sig` (rejecting tampered or expired links) before sending anything. The professional's app keeps its links only on the device (OS keystore) and checks every knock against them: unknown link or wrong secret, revoked, expired, or already-used one-time link → declined with that reason.

Guest messages (inside envelopes, no `callId`):

| `type` | Direction | `body` |
|---|---|---|
| `guest.knock` | guest → professional, repeated every 25 s while waiting | `{"knock", "link", "secret", "name", "video"}` |
| `guest.leave` | guest → professional | `{"knock"}` |
| `guest.declined` | professional → guest | `{"knock", "reason": "declined" \| "unknown" \| "revoked" \| "expired" \| "used" \| "full"}` |
| `guest.message` | professional → guest | `{"knock", "text"}` (quick replies) |

Admitting a guest is an ordinary call (§5.5) from the professional whose `call.invite` body carries `"knock": "<knock id>"`; the guest's page answers it immediately because it matches its own knock from that professional (`call.accept` carries `"auto": true`). A waiting guest who stops knocking for 75 s (closed tab) disappears from the waiting room; at most 20 guests wait at once.

### 5.8 Contact links (Phase 6)

A contact link lets colleagues add each other: `https://<host>/#c=<payload>` (after `#`, so it never reaches a web server). The app also shows it as a QR code.

`payload = base64url(JSON {v:1, card, n, o?, sig})`, where `card` is the identity card (§2.3), `n` the name (1–80 characters), `o` the optional organisation, and

`sig = Ed25519("sotto-contact-v1\0" || JSON[sign_pk, box_pk, n, o])` by the card's key.

The name and organisation are self-asserted, but nobody can change them without breaking the signature. *Add contact* also accepts a call link or bare call code (no name). A contact is stored only on the device that adds it; marking it **verified** means the user confirmed that the safety number (§4) matches. Opened in a browser, a contact link shows the person's name with *Video call* / *Voice call* buttons (temporary identity).

### 5.9 Short links and profile lookup

Since 0.1.7 the app shares **short** call and contact links that carry only the signing key (the relay ID, 43 characters of base64url):

```
https://<host>/?call=<signing key>     dials right away (call link)
https://<host>/#c=<signing key>        shows the person first (contact link)
```

Whoever opens one looks the person up through the relay:

```
request = "p1." || base64url(requester's identity card JSON)     not encrypted
reply   = envelope (§3) of type "profile", body {n, o?, av?}      sealed, signed
```

- The request holds only the requester's public card. The answering app checks that the card belongs to the relay-authenticated sender, and seals the reply to it.
- The reply is an ordinary signed envelope. It is accepted only when its verified signer is the key in the link, so the encryption key, name and organisation are as trustworthy as a full contact link (§5.8).
- `n` is the name and `o` the organisation (each at most 80 characters). `av` is the profile photo, if the person set one: a `data:image/jpeg;base64,…` URI of at most 24 KB. The app re-encodes the photo as a small JPEG (about 12 KB at most), which also removes its metadata. A reply that would not fit is sent without `av`. Anyone who has the short link gets the photo, as they get the name.
- Only the professional's app answers. Guest pages and browser quick calls don't, and answers are rate limited: one per requester every 3 s, at most 30 a minute.
- The person must be online for a first lookup, as for a call. After that, the app keeps the verified result in its encrypted settings, and uses it while the person is offline. A short link of someone already in the contacts needs no lookup at all.
- Full links (§5.7, §5.8) are still accepted everywhere.

### 5.10 Chat sessions (peer-to-peer messages)

A chat is set up with envelopes and then runs over a WebRTC data channel
labelled `sotto-chat`, directly between the two devices (see
`MESSAGING_PLAN.md`). The relay carries only the envelopes below and the group
envelopes in "Groups".

Envelope types. `callId` is the session id: 16 random bytes.

| `type` | Direction | `body` |
|---|---|---|
| `chat.open` | opener → contact | `{}` |
| `chat.accept` | answering device → opener | `{"tag"}`: 16 random bytes, made by that device |
| `chat.decline` | contact → opener | `{"reason": "not-contact" \| "disabled"}` |
| `chat.taken` | opener → contact | `{"tag"}`: the winning device's tag |
| `chat.offer` / `chat.answer` | offerer ↔ winning device | `{"tag", "sdp"}` |
| `chat.ice` | either, with the winning device | `{"tag", "candidate", "sdpMid", "sdpMLineIndex"}` |
| `chat.close` | either | `{}` |
| `chat.text` | sender → contact | `{"id", "ts", "text"}`: a text message, when no direct chat is ready |
| `chat.text.ack` | contact → sender | `{"id", "group"?}`: the text is stored. `group` is set for a group text (see "Groups"). |

- Only contacts can open a chat. Others get `chat.decline` with `not-contact`.
- Every logged-in device of the contact answers `chat.open` with its own tag.
  The first `chat.accept` wins. The opener sends `chat.taken` with that tag, and
  the other devices drop their sessions.
- `chat.offer`, `chat.answer` and `chat.ice` carry the winning tag, so no other
  device applies them. They use their own types, not `sdp.*`, so call handling
  (§5.5) is unaffected.
- When both people open a chat at the same moment, the side with the lower
  Sotto ID keeps its own invitation; the other side answers it.
- An open with no answer after 20 seconds fails. An answering device that
  hears nothing decisive after 20 seconds drops its session.
- Texts through the relay. When no direct chat is ready, a text message also
  goes as a `chat.text` envelope, sealed to the contact like every envelope, so
  it reaches a device whose app runs in the background (the relay connection
  is kept by the Android service and desktop tray mode). The relay holds it in
  memory for at most 60 seconds and cannot read it. Every device of the
  contact that is connected stores it; a device stores a message id once and
  answers each copy with `chat.text.ack`, which marks it delivered. A text that
  is still being sent, or was marked not sent for any reason but a cancel, is
  sent again on each check (every 30 seconds) for 15 minutes from its `ts`,
  while the sender's app runs, up to 20 per check across all chats; a contact
  with a ready direct chat is skipped. A text the person queued is sent on
  every check, with no time limit, up to 20 per chat per check. Each copy is a
  new envelope, sealed again with a fresh nonce `n` and `ts` (§3.1), so the
  receiver's replay check (§3.3) does not drop it. The relay cannot read the
  copies, but it can see that the same sender sends again to the same
  recipient (`THREAT_MODEL.md`, limitation 19). Files and voice notes need the direct
  chat, and so do replies and forwarded texts: their fields are negotiated in
  `hello` (see "Features" below), which the relay never sees. Reactions, edits
  and deletes never go this way. Texts from anyone who is not a contact are
  dropped without an answer.

Data-channel frames: UTF-8 JSON, at most 16 KiB each. Text is at most 4,000
characters after cleaning: control characters (except line breaks and tabs)
and the Unicode direction controls U+202A–U+202E and U+2066–U+2069 are removed,
and the ends are trimmed.

| Frame | Meaning |
|---|---|
| `{"t":"hello","v":1,"features":[…]}` | The first frame of the offering side (the side that opened the data channel). The answering side sends its own hello once it has this one, and sends nothing before. Another version ends the session. `features` lists the optional features this side supports (below), and is left out when there are none. |
| `{"t":"msg","id","ts","text","reply"?,"fwd"?}` | A message. `id`: 16 random bytes. `ts`: sender's clock, ms (see "Clocks" below). `reply`: `{"id","text"}`, the message replied to and a copy of its text. `fwd`: `true` for a forwarded text. |
| `{"t":"react","id","emoji","ts","group"?}` | The sender's reaction on message `id`. An empty `emoji` removes it. `group` is set for a message in a group (see "Groups"). |
| `{"t":"edit","id","ts","text","group"?}` | New text for the sender's own message `id`, made at `ts`. `group` is set for a message in a group (see "Groups"). |
| `{"t":"delete","id","ts","group"?}` | The sender's own message `id` is deleted for everyone, at `ts`. `group` is set for a message in a group (see "Groups"). |
| `{"t":"ack","id","group"?}` | The message is stored on the receiving device. Sent for every copy received. `group` is set for a group message. |
| `{"t":"bye"}` | The session is ending. |

Messages are sent only after the other side's `hello`. The offering side
says hello first, because its data channel is open by then. The answering side
says hello only after it has the offering side's, so that every frame is sent
when the other side can take it: a data channel can drop what it receives
before its own side has finished opening. A session whose other side has not
said hello within 20 seconds ends (`no-hello`), and its messages are marked
not sent. A message received again (same `id`) is acknowledged but stored once. "Delivered" means that one
device of the contact has stored the message and acknowledged it (`ack` on the
data channel, or `chat.text.ack` through the relay). It says nothing about the
contact's other devices, and nothing about reading. A session that ends before
an acknowledgement marks the message not sent; it is sent again in the next
session. A session with no activity for five minutes closes, unless the chat
is open on screen or messages are waiting.

### Features

`hello` lists the optional features a side supports, in `features`. The
version stays 1, and the version check is unchanged.

| Feature | Adds |
|---|---|
| `reply` | the `reply` field of `msg` |
| `fwd` | the `fwd` field of `msg` |
| `react` | the `react` frame |
| `edit` | the `edit` frame |
| `delete` | the `delete` frame |
| `groups` | the group frames, and the `group` field of `ack`, `read`, `react`, `edit` and `delete` (see "Groups"). Listed only when groups are on. |

A side sends a field or frame only when the other side's `hello` lists its
feature. A `hello` with no `features`, or with a `features` value that is not
a list, lists none. A name this app does not know is ignored, and a list item
that is not a string is skipped. Older versions ignore the new fields and
frames, so text and files work unchanged between old and new versions.

### Replies, forwards, reactions, edits and deletes

- **Reply.** `reply` is `{"id", "text"}`: the id of the message replied to,
  and a copy of its text. The sender cuts the copy to 200 characters and
  cleans it as messages are cleaned. The receiver refuses a quote over 200
  characters (`too-long`) or with a malformed id. If the quote would take the
  frame past 16 KiB, the message is sent without it, so the message itself
  still goes. On arrival the receiver sets the quote from its own copy of the
  message replied to, as that copy is at the time: its text cut to 200
  characters, or empty if it is deleted for everyone. The quote the sender sent
  is kept only when the receiver does not hold that message.
- **Forward.** A forwarded text is an ordinary message with `"fwd": true`. It
  keeps no reference to the original, and only text is forwarded.
- **Reaction** (`react`). `emoji` is trimmed. An empty one removes the
  sender's reaction. Otherwise it must be 1 to 16 UTF-16 code units, with no
  control characters (U+0000 to U+001F and U+007F), no direction controls
  (U+202A to U+202E and U+2066 to U+2069) and no lone surrogates. Anything
  else is refused. Each person has at most one reaction per message, and a new
  `react` replaces the old one. A reaction may be on any message in the chat.
  One on an unknown message, or on a message deleted for everyone, is ignored.
- **Edit** (`edit`). Only the contact's own text messages can be edited. The
  receiver applies it only if the message is stored, not deleted, `ts` is no
  earlier than the message's `ts` and at most 15 minutes after it, and the edit
  is current (below). `text` is cleaned and limited like a message, and it may
  not be empty. The receiver replaces the text and sets `editedAt` to `ts`. No
  earlier text is kept.
- **Delete** (`delete`). Only the contact's own text messages can be deleted
  for everyone. The receiver applies it only if the message is stored, not
  already deleted, `ts` is no earlier than the message's `ts` and at most one
  hour after it, and the delete is current (below). The message stays on record
  with no text and no reactions, and `deletedForAll` is set. Deleting for
  everyone is best effort: another device may keep its copy.
- **Current.** An edit or delete is refused when its `ts` is more than five
  minutes ahead of the receiver's clock, or more than seven days plus five
  minutes behind it. The windows above are measured on the control's `ts`; this
  check keeps that `ts` near the receiver's own clock, so a control cannot
  rewrite a message long after it was sent, whatever `ts` it carries. A control
  that waited in the sender's pending list applies when it arrives, as long as
  it is less than seven days old.
- **Quotes of a deleted message.** A delete takes the text out of quotes. The
  deleted message keeps no quote of its own, and each reply to it keeps its
  `id` with an empty quote text. This happens on the device that deletes and on
  the contact's device when the delete arrives. A reply still waiting in the
  outbox is sent with its quote emptied.
- **Quotes of an edited message.** An edit gives each reply to the message the
  new text, cut to 200 characters as a quote is, so no quote keeps the earlier
  text. This happens on the device that edits and on the contact's device when
  the edit arrives. A reply still waiting in the outbox is sent with the new
  quote, and a reply that arrives after the edit takes its quote from the
  receiver's copy (see Reply), so it shows the new text too.
- Files and voice notes are never edited or deleted for everyone: an edit or
  delete of one is ignored.
- A control frame is checked against the owner of its message, and the checks
  above. One that fails is ignored: no exception, no `ack`, no change.
- **Clocks.** A message whose `ts` is more than five minutes ahead of the
  receiver's clock keeps the arrival time as its `ts`. The chat list and search
  are ordered by each message's time on the device that holds it: the arrival
  time for an incoming message, its own `ts` for an outgoing one. So a peer
  cannot pin a chat to the top. `editedAt` is the edit's `ts`, which the
  current check keeps within seven days of the receiver's clock.

On the sending side, a reaction, edit or delete is applied to this device's
copy at once. It is sent to the contact over the chat, never through the relay:

- A reaction or an edit on one of this device's messages waits until the
  contact has stored that message (its state is delivered or read). Otherwise
  the contact would receive it first and ignore it. A delete does not wait:
  the message's text is taken off the outbox at once, so it is not sent after
  the delete, and an unknown id is ignored.
- A message deleted for everyone is final on the sending device. It is never
  sent again: not by Retry, a queue flush, a relay copy or a new chat. Its
  state is not moved back to sending, queued or not sent, so it is not counted
  as unsent, and a queued one is not offered. Only its `delete` goes out, and a
  contact that never stored the message ignores it.
- An edit to a message the contact has not stored yet replaces the text of
  every copy of it still waiting to go: the outbox and the copies waiting for
  a chat. Relay retries read the stored text, so they carry the edit too. A
  relay copy already sent cannot be taken back. So whatever is delivered
  carries the newest text. The message frame has no edit mark, because the
  contact keeps no edit history: a message delivered after an edit shows no
  `editedAt` from it. The `edit` control is still sent as above. The contact
  applies it if it arrives within the message's 15 minutes, so the message can
  then show as edited, and an edit more than seven days old is dropped.
- A control that cannot be sent (no ready chat, or the contact does not list
  its feature, or the message has not been stored yet) is kept in the vault
  under `sotto.chats.pending.<contact id>`, as a list of the frames above in
  the order made. The list is included in backups, like the chat history. At
  most one reaction and one edit per message are kept, and a newer one of
  either kind replaces the older. A delete replaces both. At most 100 controls
  are kept per contact; past that, the oldest is dropped.
- A ready chat sends the pending controls after its messages, when the
  contact's `hello` lists the feature. This is at the `hello`, when a
  message is acknowledged, and when a control is made. Opening a chat only for
  pending controls does not happen. A control is dropped without being sent
  when its message is gone, when a reaction or edit is on a message deleted
  for everyone, or when an edit or delete is more than seven days old by its
  own `ts` on the sender's clock, since the contact would refuse it (see
  "Current" above). A delete is the exception to "its message is gone": it is
  sent even when this device no longer holds the message (for example, after
  it was deleted for me), because the contact may still hold it. The windows
  are not checked again when the control is sent: an edit or delete made
  within its window is sent when a chat opens, even after the window has
  closed, because the contact checks the control's `ts`, not the time it
  arrives. A contact offline for longer than seven days does not get an edit
  or delete made in that time; its copy stays as it was.
  A message it has not stored yet is the exception: it goes with its newest
  text (see above).

### Groups

A group has three or four people, the device's own person included. Every
member is a contact of every other member, so the members form a full mesh:
each pair has one direct session, the one the one-to-one chat with that person
uses. A group is named by its id, 16 random bytes in unpadded base64url, and
its members by their Sotto IDs. No member forwards another's messages, so each
message comes from its author's session. There are no admins and no renaming.
The name is cleaned as a message is (control characters, line separators,
direction controls and lone surrogates removed, ends trimmed), with line breaks
removed too, and it must be 1 to 64 characters. A group of two stays active
when the others leave.

What the relay learns: the key of each recipient, the member set (from each
invite and each pair's session), and the timing and size of each copy. It never
sees message text or names.

**On by default.** Groups are on in every build except one made with
`--dart-define=SOTTO_GROUPS=false`. With groups on, `hello` lists the feature `groups`. With groups off, a device sends
no group envelope or group frame, ignores those it receives, and does not list
`groups`.

**Envelopes.** A group envelope goes through the relay like the envelopes above,
sealed to its recipient, with body `{"body": text}`. `text` is the JSON object
in the table, padded as described under "Padding". The envelope type names the
kind, and the `t` in the text repeats it; a text with another `t` is dropped.
Unlike the envelopes above, group envelopes do not wait for a `hello`. An
envelope from anyone who is not a contact is dropped.

| `type` | Sent by, to | `text` fields |
|---|---|---|
| `group.invite` | the inviter, to each invitee | `t`, `group`, `name`, `members`, `ts` |
| `group.accept` | the member who accepts, to every other member | `t`, `group`, `ts`, `inviteTs` |
| `group.decline` | the member who declines, to every other member | `t`, `group`, `ts`, `inviteTs` |
| `group.leave` | the member who leaves, to every other member | `t`, `group`, `ts` |
| `group.reinvite` | the member who sends a new invite, to every other member | `t`, `group`, `member`, `ts` |
| `group.text` | the sender, to each member with no ready session | `t`, `group`, `id`, `ts`, `text` |

- `group` is the group id. `ts` is the sender's clock, in milliseconds.
- `members` in an invite lists every member, the inviter and the invitee
  included. `ts` is the inviter's time for that invitee's invite.
- `inviteTs` in an accept or a decline is the `ts` of the invite it answers, in
  milliseconds: the invite the answering member holds for itself. It is
  required; an accept or a decline without a positive integer `inviteTs` is
  dropped. A leave answers no invite and has no `inviteTs`; one it carries is
  ignored.
- `member` in `group.reinvite` is the member the new invite is for, and `ts` is
  the time of that invite.
- `id` and `ts` in `group.text` are the message's own, as in a one-to-one relay
  text. `text` is cleaned and limited as a message is, and may not be empty.
- A copy of a group text is acknowledged with `chat.text.ack` and body
  `{"id", "group"}`. Without `group`, it is the one-to-one acknowledgement.

**Invites.** A receiver drops an invite, without change and without an answer,
when an id, the name, the ts or the member list is malformed; when the list
does not hold three or four distinct members, including the inviter and the
receiver; when the inviter is the receiver; or when the inviter is not a
contact. An invite to a group the receiver does not hold makes it: the inviter
is accepted, and every other member is invited at the invite's ts. An invite
for a group the receiver holds counts only from a member of that group, and
only as a new invite to the receiver (see "New invites").

**New invites.** An accepted member may invite a member again: one that
declined, let an invite expire, or has not answered yet. The member gets a new
`group.invite`, dated now, and every other member gets a `group.reinvite`
naming it. A device takes a `group.reinvite` only from an accepted member of
the group, and applies it only when its `ts` is later than the invite it holds
for that member. Then a declined or expired member is invited again, and a
member that has not answered starts a new window from that `ts`. An accepted
member, or one that has left, does not change.

**Answers.**

- Each device holds, for each member, the ts of the invite it knows of: the
  first invite, or a later one it has learned of from a `group.invite` or a
  `group.reinvite`. An accept or a decline names the invite it answers by
  `inviteTs`. A device applies it only when `inviteTs` equals the invite it
  holds for that member, and drops it otherwise: an answer to an earlier invite
  no longer counts, and an answer to a later invite the device has not learned
  of yet is applied when it is sent again after the device has learned of it.
- An accept counts when its `ts` is within 15 minutes after its `inviteTs`, with
  each end widened by the clock-skew allowance (`clockSkew`, 5 minutes). Only
  those two ts values are compared, never the time of arrival or the device's
  own idea of the invite, so every device that applies the accept reaches the
  same result. An accept outside the window marks the member expired.
- A decline is final until a new invite.
- A leave counts from an accepted member and is final: a member who has left
  is not invited again. It names no invite.
- On the inviter's device, an invite with no answer by the end of its window
  (its ts plus 15 minutes, on that device's own clock) shows as expired. The
  other devices do not expire it by their clocks. An accept that is still in
  the window joins the member on every device.

**Direct frames.** Sent on a ready session when the peer lists `groups`:

| Frame | Fields |
|---|---|
| `{"t":"group.invite", …}` | The `group.invite` text fields, as a frame. It goes with the relay copy, so the invitee gets it from either. |
| `{"t":"group.state", …}` | `type` (`accept`, `decline` or `leave`), `group`, `ts`, and `inviteTs` for an accept or a decline, as in the `group.accept`, `group.decline` and `group.leave` texts. Applied under the same rules (see "Answers"), once; a repeat changes nothing. |
| `{"t":"group.msg", …}` | The `msg` fields, plus `group`. Accepted only from an accepted member of a group that is active here. Acknowledged with `{"t":"ack","id","group"}`. A message already held is acknowledged again and not stored twice. |

- `react`, `edit` and `delete` take the `group` field for a message in a group.
  The receiver accepts them only from an accepted member, under the one-to-one
  rules. An edit or delete applies only to a message the member wrote. A
  reaction may be on any message in the group, and each member has one reaction
  per message.
- `read` takes `group` for group messages. The ids are messages the receiver
  wrote; any other id is ignored. A device sends a group read receipt to a
  member only for that member's own messages, so no member learns of a read of
  another member's message.

**Quotes.** A reply in a group quotes only the replier's own message. The sender
refuses a quote of another member's message. A receiver keeps the quote only
when the quoted message is held and the replier wrote it. A quote of a message
that is not held cannot be checked, so it is dropped too, and the reply is
stored without it. The 200-character limit of "Reply" applies.

**Padding.** A frame or envelope body with a `group` field gets a `pad` field of
spaces. Its text is the smallest multiple of 1024 bytes that holds it, at most
16 KiB. The field is always present, empty when no padding is needed, and
receivers ignore it. A body that is over 16 KiB even with the empty field is
refused. Padding hides size only. It does not hide membership or timing.

**Relay copies.**

- A text to a group reaches a member through the relay only when that member has
  no ready session, and only when it is a plain text. A reply or a forwarded
  text goes only on a direct session, and a message deleted for everyone is not
  sent again.
- Until the member acknowledges it, the copy is sent again every 30 seconds
  while the sender's app is open, for 15 minutes from the message's `ts`. At
  most 20 copies go per check, across all groups. A member still waiting when
  the 15 minutes end is marked not sent. Each copy, and each repeat of an
  invite or an answer, is a new envelope sealed with a fresh nonce and `ts`,
  as for `chat.text`.
- A member's copy is delivered when one of that member's devices acknowledges
  it: `{"t":"ack","id","group"}` on the direct session, or `chat.text.ack` with
  `group` through the relay. There is no separate `group.text.ack` type. The
  sender shows "Delivered to all" when every member that is accepted, not this
  device and still a contact has a delivered or read copy, and otherwise "Sent
  to X of Y".
- An invite is sent again through the relay every 30 seconds until it is
  answered or its window ends. An accept, a decline and a `group.reinvite` are
  sent again every 30 seconds for 15 minutes plus the allowed clock skew, as
  long as an accept can still count, so a member offline for most of
  that time still learns of them. These repeats run while the sender's app is
  open and are not kept across a restart. A leave is sent once.
- A receiver stores a relay text once, by id, and acknowledges every copy. A
  text from a member that is not accepted in an active group is dropped without
  an acknowledgement.

**Pending.**

- An answer (`group.state`) and a group control (`react`, `edit`, `delete`) wait
  for each member separately, in the vault under
  `sotto.groups.pending.<group id>.<member id>`. They go on the member's ready
  session, after its messages, once the member lists `groups`. The one-to-one
  rules apply: a newer reaction or edit replaces the older one on the same
  message, a delete replaces both, and a reaction or edit on one of this
  device's messages waits until the member has stored that message. An
  identical state frame is kept once.
  At most 100 frames wait per member, and the oldest is dropped past that.
- A frame is dropped after 7 days, by its own `ts`.
- A ready session also sends the group messages this device wrote in the last
  15 minutes that the member has not acknowledged.

**Contacts and leaving.**

- A member removed as a contact on this device keeps its place in the group.
  This device sends it nothing further: no message, relay copy, invite, answer
  or control. Membership does not change, and no message is sent to say so.
- A device cannot accept an invite while a member is not its contact. Nothing is
  sent, and the reason shows on that device only.
- A creator can invite only contacts, and each invitee must be one.
- A leaver's copy of the history stays on its device, read-only. Senders skip a
  member who has left.

## 6. Test vectors

`tools/crypto-vectors/gen.js` implements §2–§4 independently and prints the vectors stored in `app/lib/crypto/test_vectors.dart`:

- identities from master secrets `00 01 … 1f` and `20 21 … 3f`
- identity card of A (Ed25519 signatures are deterministic)
- safety number of A and B
- a reference envelope from A to B, which the Dart code must open

`runCryptoSelfTest` checks these on the Dart VM (unit tests) and in the browser (`?selftest=1`, run by the end-to-end test), proving all platforms agree.

## 7. Supply chain

`app/web/sodium.js` is the sumo build of libsodium.js 0.8.4 with Argon2id: the file `dist/browsers-sumo/sodium.js` at upstream commit `a79e5ddbbcfd130e27dcbbda1b5ba072c7a9787d`. `dart run sodium:update_web --sumo` downloads it and checks its SHA-512, which the sodium package pins; CI checks the same value:
SHA-512: `d95956f041be5bcf8a9644027e3f4866138903a38f8fe84fdb0410a0076b0121e201379b8966281b2105c67b7c85e79df6e8a68eab0eea9a8dea48bfdaf0cd2a`
(SHA-256 of the same file: `dedbeb3a33be1cf9d1b923832c5f188f990a6ed543f94eae366c5e73aed3c34e`.)

## 8. Backups (Phase 6, native apps)

A backup is one line of JSON:

```
{"sotto":"backup","v":1,
 "kdf":{"alg":"argon2id13","ops":<int>,"mem":<bytes>,"salt":"<16 bytes>"},
 "nonce":"<24 bytes>","data":"<ciphertext>"}
```

```
key       = crypto_pwhash(32, passphrase, salt, ops, mem, ALG_ARGON2ID13)   // defaults: ops 3, mem 64 MiB
ad        = "sotto-backup-v1\0" || JSON[1, "argon2id13", ops, mem, salt, nonce]
data      = crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, ad, nonce, key)
plaintext = JSON {"master": "<32-byte master secret>", "values": {<vault entries>}, "created": "<ISO 8601>"}
```

- The passphrase must be at least 12 characters (after trimming); the app offers a generated one (25 Crockford base32 characters, 125 bits).
- Changing any header field (for example lowering the cost) changes `ad`, so decryption fails.
- To open a backup, the app accepts only `1 ≤ ops ≤ 10` and `8 MiB ≤ mem ≤ 1 GiB`, so a crafted file can't make it hang or run out of memory.
- `values` holds the vault (§9) except device-only entries (`sotto.lock.v1`, `sotto.devices.v1`, `sotto.settings.desktop`); call history and notes are optional.
- Restoring writes the master secret to the OS keystore and replaces the vault's contents, keeping the device's own app lock and device choices.

## 8A. Chat exports

A chat export is a file of one chat's messages, for the person who owns the chat to read or keep. It is not a backup (section 8) and restores nothing. The app does not import exports.

It holds the chat and nothing else. It never contains the master secret, keystore or vault values, the identity, other chats, pending controls (queued reactions, edits and deletes), chat settings (archived, muted, pinned) or stars, contact or message ids, or the bytes, keys or paths of files.

### Encrypted file (the default)

The file is one line of JSON:

```
{"sotto":"chat-export","v":1,
 "kdf":{"alg":"argon2id13","ops":<int>,"mem":<bytes>,"salt":"<16 bytes>"},
 "nonce":"<24 bytes>","data":["<segment>", …]}
```

```
key       = crypto_pwhash(32, passphrase, salt, ops, mem, ALG_ARGON2ID13)   // once per file; defaults as section 8
segment_i = crypto_aead_xchacha20poly1305_ietf_encrypt(plain_i, ad_i, nonce_i, key)
nonce_i   = nonce[0..16] || uint64_be(i)
ad_i      = "sotto-chat-export-v1\0" || JSON[1, "argon2id13", ops, mem, salt, nonce, i, last]
plain     = the payload, cut into segments of 65,536 bytes; the last holds 1 to 65,536 bytes
```

- `salt`, `nonce` and each `<segment>` are unpadded base64url (section 1). A segment is the ciphertext followed by its 16-byte tag. `i` counts segments from 0. `last` is `true` for the final segment and `false` for every other, so a file cut short or with segments reordered does not open.
- The passphrase is trimmed and must be at least 12 characters, as for backups.
- Opening accepts only `1 ≤ ops ≤ 10`, `8 MiB ≤ mem ≤ 1 GiB`, a 16-byte salt, a 24-byte nonce and at least one segment. A file that fails any of these is not a chat export. A file with another `sotto` tag is not a chat export. One with another version or key algorithm is refused as unsupported. A segment that fails to open is reported as a wrong passphrase, or as changed or damaged, as for backups.
- The app writes the header first, then each segment as it is sealed, then `]}`, and waits for the file to take each 64 KiB before it seals the next. A long chat's text is therefore never held whole in memory, and writing in pieces gives the same bytes as writing in one piece. The salt and nonce are drawn before the first byte is written.

### Payload

The plaintext is UTF-8 JSON, the segments concatenated:

```
{"with": "<the contact's name, as the chat shows it>",
 "exported": "<ISO 8601, UTC>",
 "messages": [ <message>, … ]}
```

The messages are the chat's stored messages, oldest first. Each has:

| Field | Meaning |
|---|---|
| `out` | `true` when this device's owner sent it. `false` when the contact did; the sender is then the name in `with` |
| `sent` | Milliseconds since the epoch, on the sender's clock (`ts`) |
| `delivered` | When the other device first acknowledged it (`deliveredAt`), when known |
| `read` | When the contact first read it (`readAt`), when known |
| `edited` | When the text was last edited (`editedAt`), when edited |
| `forwarded` | `true` when forwarded from another chat |
| `text` | The text, for an ordinary message |
| `file` | For a file or voice note: `{"name": "<file name>", "size": <bytes>}`, the size when known. No other field |
| `quote` | For a reply: the quoted text as stored with the reply |
| `reactions` | Array of `{"out": bool, "emoji": "<emoji>"}`: the owner's reaction first, then the contact's |
| `deleted` | `true` when deleted for everyone. Such a message has no `text`, `file`, `quote` or `reactions`; its times and marks stay |

A message has either `text` or `file` (or `deleted`), never both. Field names are as listed; a reader ignores fields it does not know.

### Plain text (opt-in)

The plain export is not encrypted. The app writes it only after the owner confirms a warning that anyone with the file can read it. It holds the same messages, marks, times and file names and sizes as the payload, and the same exclusions. It is UTF-8 text with LF line endings:

```
<contact's name>
Exported <UTC time, to the second>

[<sent, UTC>] <sender>: <text>
    Reply to: "<quote>"
    Reactions: <emoji> (<who>), …
    Edited <time>
    Forwarded
    Delivered <time>
    Read <time>
```

The sender is the owner's label ("You" in English) or the contact's name. A file is `File: <name> (<size> bytes)` and a deleted message `Message deleted`. Words other than the names are passed in by the app, in the person's language, and default to English. Messages are separated by a blank line.

### Where the export goes

The export is made and saved on the device. Nothing is uploaded, and no relay, server or third party receives it. The app does not keep a copy.

## 9. Local storage: the vault (Phase 6)

All local data except the identity (profile, contacts, call history and notes, guest links, settings) is one key-value map of strings, stored as a single file in the app's private support directory (`sotto.vault`):

```
file      = "SOTTOVAULT1\0" || nonce (24) || crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, "SOTTOVAULT1\0", nonce, vault_key)
plaintext = JSON {"v":1, "values": {"<key>": "<string>", …}}
```

- `vault_key` is 32 random bytes, stored in the OS keystore under `sotto.vault.key.v1` (never next to the file). The identity's master secret stays in its own keystore entry (`sotto.identity.master.v1`).
- Every change rewrites the file with a fresh nonce, atomically (temporary file, then rename).
- A file whose key is missing, or that fails to decrypt, is never silently replaced: the app explains the problem and offers to start with empty storage (keeping the identity) or to restore a backup.
- In the browser, the same vault lives in memory and disappears with the tab, unless the user turns on **Remember me on this browser** (below).

**Received files** are not in the vault file. Each one is a separate blob in `received_files/` under the app's private support directory, named by 16 random bytes in hex (never the sender's file id or name). It is sealed with XChaCha20-Poly1305 under its own random 256-bit key, with the stored name as additional data. The key and the blob's name are kept in the chat record, so they are in the vault and are deleted with the message. Files from earlier versions, which were plaintext, are moved into this form the next time the app starts. "Open" writes a decrypted copy into the temporary folder for another app to open; that copy is removed when the app next starts, and on erase. The browser keeps received files and voice notes in memory for the life of the tab only, never in its storage, so after a reload they are gone; a file can be saved with the browser's download. On Android, *Save to Downloads* writes a decrypted copy to the shared Downloads folder, where it stays until the user deletes it (`THREAT_MODEL.md`, limitation 14).

**Voice notes** are files offered with `file.offer` (`FILE_SHARING_PLAN.md`) and marked by an optional `kind` field: `"voice"` for a voice note, and `"file"` or no field for an ordinary file. Any other `kind` makes the frame malformed. A receiver decides from `kind` alone, never from the MIME type, and older clients show a voice note as an ordinary file. A `voice` offer is declined (`file.decline`) unless its MIME type, with parameters ignored and case folded, is `audio/mp4` (AAC-LC in an MPEG-4 container, `.m4a`) or `audio/wav` (16-bit PCM, mono, 8 to 48 kHz, `.wav`), its name ends in the extension of that type, and its size is at most 2 MiB for `audio/mp4` or 9,600,044 bytes for `audio/wav`. A voice note lasts at most 300 seconds. The sender enforces that limit, and the receiver checks only the byte caps, so it cannot check the duration. An offer with no `kind`, including other audio such as `audio/mpeg`, is an ordinary file under the usual file limits. A completed voice note must look like its format (an `ftyp` box with the major brand `M4A `, `mp42` or `isom`; or a RIFF/WAVE file with a PCM `fmt ` chunk of 1 channel and 16 bits, followed by a `data` chunk), or it is treated as damaged and never saved. A voice note from a contact that passes these checks is downloaded at once; playback still needs a tap. It is kept encrypted like any received file, and so is the sender's own copy. An ordinary file waits for the receiver to accept it, unless they turn on *Download files automatically* in Settings (off by default). Playback decrypts the note into memory on Android, Windows and in the browser. On iOS, macOS and Linux the player needs a file, so a decrypted copy is written into the temporary folder and removed when playback stops, completes or the player is disposed. A player disposed while its note is still being read neither plays it nor keeps a copy. Recording writes a temporary file, which is read and deleted at once, and it is deleted too when the recording fails to stop. Not yet signed off by the owner (see the voice decision's open questions): the `kind` field, and in the browser a voice note (sent or received) held in memory for the life of the tab only, never in storage, so after a reload it is unavailable.

| Key | Contents |
|---|---|
| `sotto.profile.v1` | Name and practice |
| `sotto.contacts.v1` | Contacts (keys, name, organisation, verified, auto-answer choices) and the auto-answer switch and delay |
| `sotto.history.v1` | Call history with notes, and the retention period |
| `sotto.chats.v1` | Chat history in the format of earlier versions, one record for all chats. Moved into the per-contact keys below on first use, then deleted |
| `sotto.chats.contacts.v1` | The ids of the contacts that have a chat on this device |
| `sotto.chats.contact.<id>` | One chat's messages (§5.10), oldest first, kept until the person deletes the chat or they disappear (`sotto.chats.retention.<id>`). Each message holds its text or file record, state, times (`deliveredAt`, `readAt`, `editedAt`), quote, reactions, and the `forwarded`, `deletedForAll` and `starred` marks. Included in backups |
| `sotto.chats.summary.<id>` | Each chat's last message and unread count, which the chat list reads in place of the messages. Derived from the chat's messages but trusted as stored, so a build that changes a chat without writing this record leaves the list stale. One vault is not shared with such a build. Included in backups |
| `sotto.chats.pending.<id>` | Reactions, edits and deletes waiting for the contact's direct chat (§5.10), at most 100. Included in backups |
| `sotto.chats.meta.<id>` | A chat's settings on this device: `archived`, `muted`, `pinnedAt`. Absent means the defaults. A group's settings use the same key with the group id. Never sent to anyone. Included in backups |
| `sotto.chats.retention.<id>` | Disappearing messages for a chat: the time in seconds after which its messages are erased on this device. Absent means off. Included in backups |
| `sotto.groups.v1` | The ids of the groups on this device (§5.10, "Groups") |
| `sotto.groups.<group id>` | A group's record: id, name, this device's member id, creation time, whether this device left, and each member's id, state and invite time |
| `sotto.groups.msgs.<group id>` | A group's messages, oldest first, as `sotto.chats.contact.<id>`, plus each message's author and each member's state of this device's messages |
| `sotto.groups.summary.<group id>` | A group's last message and unread count, as `sotto.chats.summary.<id>`. Absent while the group has no messages |
| `sotto.groups.invites.<group id>` | Invites this device sent that are not answered yet: invitee, attempts, sent time and expiry |
| `sotto.groups.pending.<group id>.<member id>` | Answers (`group.state`) and group reactions, edits and deletes waiting for that member's direct session, at most 100 |
| `sotto.settings.send_read_receipts` | Send read receipts: `0` when off. On unless switched off |
| `sotto.settings.send_typing` | Send typing notices: `0` when off. On unless switched off |
| `sotto.settings.auto_download_files` | Download files automatically: `1` when on. Off unless switched on |
| `sotto.guest_links.v1` | Guest links (§5.7) |
| `sotto.lock.v1` | App lock: PIN verifier (Argon2id `crypto_pwhash_str` on every platform; a PIN set before the browser had Argon2id is stored again on its next successful unlock, §9.1), failed attempts, auto-lock time. Device-only |
| `sotto.devices.v1` | Chosen camera, microphone and speaker. Device-only |
| `sotto.settings.hide_ip` | "Hide my IP address" |
| `sotto.settings.sounds` | Ringtone and chimes on/off |
| `sotto.server.v1` | A server chosen instead of the built-in one (web and relay URLs). Included in backups, so restored links keep working |
| `sotto.settings.desktop` | Tray and notification choices. Device-only |

Every chat and group key above is included in encrypted backups (§8), as all vault data except the device-only entries is.

Earlier versions kept settings directly in the keystore; on first start they are moved into the vault and deleted from the keystore.


### 9.1 Remember me on this browser

Off by default. When on, the browser keeps what the OS keystore and the vault file keep in the apps, in an IndexedDB database `sotto` (table `kv`):

| Record | Contents |
|---|---|
| `wrapping-key` | An AES-256-GCM `CryptoKey` created by Web Crypto as **non-extractable**: scripts (ours included) can use it but can't read it |
| `secret:<name>` | Each keystore entry (`sotto.identity.master.v1`, `sotto.vault.key.v1`, `sotto.lock.key.v1`) as `iv (12) || AES-GCM(value, wrapping-key)` |
| `vault` | The vault file's bytes, as above (already encrypted with the vault key) |

- `sotto.lock.key.v1` is the 32-byte key of the browser's older PIN verifier (keyed BLAKE2b), kept with the secrets so that a PIN set before the browser had Argon2id still checks after reloading. The first successful unlock stores the PIN as Argon2id; the key is not used for new PINs.
- Turning it on copies the session's identity, PIN key and vault into this storage; *Forget this browser* copies them back to memory and deletes the database (the tab keeps working until it is closed). Erasing everything deletes it too.
- Non-extractable means a script can't copy the key out; it does not protect against someone who can use this browser profile or read its files. The option is meant for one's own computer.

