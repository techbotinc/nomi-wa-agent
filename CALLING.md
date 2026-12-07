# CALLING.md — WhatsApp Calling Feasibility Report

**Date checked:** 2026-12-02 · **Scope:** can our own Baileys-based agent *answer / make
real WhatsApp voice calls and hold a two-way AI conversation*, the way Wapzen claims to?
**Short answer:** Chat = solved (Phase 1, this repo). Calls = an experimental,
reverse-engineered route exists and has been demonstrated at proof-of-concept level for
**playing audio into a call**. A full two-way AI voice conversation (hear the caller →
speech-to-text → AI → text-to-speech → speak back) is **not demonstrated end-to-end by
any of the three public sources below**. Upstream Baileys itself only exposes call
*events* + `rejectCall` — no call media at all. That is why Phase 1 of this repo logs
and rejects calls instead of pretending to answer them.

> All three routes are unofficial and against WhatsApp's automation terms in the same
> way the chat bot is — with a higher risk profile, because call automation is a
> classic spam vector and is watched more closely. **Test numbers only, never the
> main number first** (see Phase 3 plan at the end).

---

## 1. Salman's blog — "Reverse engineering WhatsApp calls"

Source: https://hisalman.in/blog/reverse-engineering-whatsapp-calls (13 Apr 2026, 15-min read)

**What it actually does**

- Goal was deliberately small: **answer ONE incoming call from code** — not outgoing
  calls, not a phone system.
- Method: WhatsApp Web already ships a VoIP engine as a **compiled WASM module**
  (C++/pjlib/pjmedia, Opus) with JS adapters. Voice calling was not enabled on his
  WhatsApp Web account, so he forced the hidden experiment flags
  (`enable_web_calling`, `web_voip_call_tab_new_call`, `calling_lid_version`) with a
  Tampermonkey script so the browser would fetch the `.wasm`, then ran that WASM
  **outside the browser, in Node**, glued to Baileys.
- Baileys' parsed `call` event is *not* enough — the WASM needs the **raw call stanza**.
  His bridge listens to `sock.ws.on("CB:call")`, re-encodes the child node with
  Baileys' `encodeBinaryNode`, base64s it, and feeds `handleIncomingSignalingOffer`.
  Encrypted `enc` payloads must first be decrypted via Baileys' Signal repository to
  extract the call key, or the WASM fails with `bad enc size`.
- The WASM then drives everything through callbacks the bridge must implement:
  signaling out (wrap child nodes in a `call` node, `sock.sendNode`), **UDP relay I/O**
  (Node `dgram` sockets to Meta relays on port 3478, incl. an IPv4/IPv6 alias hack),
  and virtual **audio capture/playback drivers** (16 kHz, mono, 320 samples/frame).
- Audio in: **prerecorded file** converted with FFmpeg to raw PCM
  (`ffmpeg -i input.mp3 -ac 1 -ar 16000 -f s16le greeting.pcm`) and fed as a fake
  microphone — chosen because it is deterministic to test. A real mic via
  FFmpeg/ALSA and playback via `ffplay` are sketched, but the demonstrated,
  verified path is **prerecorded audio in**, with the call staying connected until
  he ended it.

**What it does NOT do**

- No outgoing calls. No speech-to-text, no LLM, no TTS — **no AI conversation loop**.
- No maintained public product: the post describes his private dev folders
  (`files/`, `wasm-loader/`, `baileys/`); it is an educational write-up
  ("educational research only"), not a library you can `npm install`.

**Maturity / brittleness**

- Single-author research, April 2026. Every layer is version-sensitive: the WASM file
  name is a content hash (`KwJJIha0f3H.wasm`) that changes with WhatsApp Web builds,
  the calling feature sits behind server-controlled AB-props, and the offer/enc/relay
  formats can shift without notice. Expect it to break on WhatsApp Web updates and
  need re-reversing.

## 2. chama-baileys-caller (GitHub: chamanemax02/chama-baileys-caller)

**Checked 2026-12-02 via GitHub API:** ⭐ 1 star · 1 fork · 0 open issues ·
created 2026-09-17 · last push 2026-09-22. Single author ("Chama").

**Claims (from its README)**

- Same architecture as Salman: Baileys signaling + WhatsApp Web VoIP WASM in-process.
- `acceptCall` **auto-answer** for incoming calls, **streams MP3/WAV into the call**
  via FFmpeg → Opus, **auto-hangup** when playback finishes.
- **Outbound 1:1 calls** via `client.call()`, event API (`call`, `connected`, …).
- Requires Node ≥ 20 and FFmpeg.

**Reality check**

- What is documented is a **play-audio-into-call engine**: answer → play file → hang up.
  The README documents **no inbound-audio decoding, no transcription, no dialogue** —
  i.e. a talking announcement / IVR-style one-way agent, not a two-way AI conversation.
- With 1 star, ~2 months of history and no issues/discussions, there is no independent
  verification trail. Treat the claims as *plausible (the underlying technique is
  proven by Salman's write-up) but unproven at scale*.

## 3. innovatorssoft/Baileys fork — release 7.4.5 "Voice Calling & Audio Streaming"

**Checked 2026-12-02 via GitHub API:** repo ⭐ 57 stars · 26 forks · created
2025-11-19 · actively pushed (2026-12-02, mostly for its many other fork features).
Release **7.4.5 published 2026-08-10**.

**Claims (from the 7.4.5 release notes)**

- `sock.initiateCall(jid, { audioSource, durationMs })` — **outbound** 1:1 voice calls.
- **Live audio streaming** of MP3/WAV into the call via FFmpeg & WebAssembly (16 kHz PCM).
- Lifecycle events: `ringing`, `connected`, `audio`, `ended`, `error`; phone-number,
  `@lid` and multi-device JID support.
- Explicit credit: the core WASM VoIP stack comes from **SheIITear/baileys-caller**
  (checked: ⭐ 66 · 45 forks · created *and* last pushed 2026-05-14 — i.e. essentially
  a single-drop codebase, no ongoing maintenance visible).

**Reality check**

- Again, the documented feature is **outbound call + play/stream audio**. An `audio`
  event is listed, but no receive-audio → STT → reply loop is documented or
  demonstrated. Not a proven two-way AI conversation.
- It is a heavily diverged fork of Baileys (rich/AI messages, carousels, username
  APIs, …). Using it means trusting a small team's fork with your WhatsApp session
  (`auth_info` = full account access). Code-review before use, and never mix it into
  this repo's clean upstream dependency — test it in a **separate throwaway folder**.

## Cross-cutting risks

| Risk | Detail |
|---|---|
| **Ban / restriction** | Unofficial automation already risks the number; automated *calling* is the highest-risk pattern (spam detection). A restriction can be permanent. |
| **Brittleness** | WASM hash, AB-prop flags, stanza formats and relay behaviour all change with WhatsApp Web releases. Any calling build is a maintenance subscription, not a one-time install. |
| **Identity (LID)** | Upstream Baileys issue #2154: call events often arrive with only an opaque `@lid`, no phone number — knowing *who* called (for allowlists/transcripts) is unreliable at call time. |
| **Session security** | Whoever holds `auth_info/` holds the account. Forks/WASM blobs from small repos must be treated as untrusted code. |
| **Consent / recording** | Transcribing or recording callers may need consent under local law; an AI caller/answerer should announce itself. |
| **Two-way gap** | Nobody above ships: inbound PCM → VAD/turn-taking → Whisper STT → LLM → TTS → timed audio injection, with acceptable latency. That pipeline is the real Phase 3 work, on top of a fragile media layer. |

**Watch item (not evaluated in depth):** `oxidezap/whatsapp-rust` v0.7.0 claims full
1:1 voice/video VoIP in a from-scratch Rust client (media plane included). Different
stack (not Baileys/Node) — a possible future route, unverified by us.

---

## Phase 3 — concrete test plan (spare/test number ONLY)

Pre-conditions: a **spare SIM/number** that can be lost without harm; a second phone
as the caller; this repo's Phase 1 already verified on that number (chat replies,
`!pause`, call events logged + rejected). **Never** first-test calling on the user's
main number (+92 311 …) — that number stays on Phase 1 chat only until every step
below passes on the spare.

1. **Freeze the baseline.** Copy the working Phase 1 folder; snapshot `auth_info/`.
   Any restriction/logout during calling tests → stop, discard the test number,
   do not retry on another number the same day.
2. **Isolated calling sandbox.** New folder, install `chama-baileys-caller` *or* the
   innovatorssoft fork (one at a time, chama first — smaller surface). Fresh QR link
   for the test number (do not reuse the Phase 1 session). Pin exact versions.
3. **Inbound play test.** Call the test number from phone #2. Pass = auto-answer,
   the prerecorded greeting (16 kHz PCM/MP3) is heard clearly, call auto-hangs up,
   logs show offer → preaccept → accept → relay traffic, no crash.
4. **Outbound play test.** `initiateCall` / `client.call()` to phone #2 with the same
   greeting file. Pass = rings, connects, audio heard, `ended` event fires.
5. **Stability soak.** Repeat steps 3–4 five times across two days; record failures
   (esp. after any WhatsApp Web update — if the WASM/flags moved, note the breakage
   instead of patching blindly).
6. **Inbound audio capture (the two-way gate).** Only if 3–5 pass: dump the caller's
   inbound audio to a file, transcribe it offline with Whisper, and confirm words are
   intelligible. If the stack cannot expose inbound audio, **stop — two-way AI is not
   possible on that stack**, report that plainly.
7. **One-turn AI loop.** STT text → existing `src/ai.js` reply → TTS (e.g. a cloud
   TTS) → play into the call. Pass = one full question→answer round-trip; measure
   latency (target < ~4 s) and that the caller can interrupt without the bot talking
   over them endlessly.
8. **Decision report.** Only after 1–7: written go/no-go for putting calling on any
   real number, with failure rates and the maintenance cost named. Default is no-go.

**Kill criteria (any one):** number restricted/banned, session logged out twice,
calls connect < 50% of attempts, or inbound audio unintelligible.

---

## Addendum 2026-12-07 — mechanism re-checked for Nouman's question

Nouman asked (2026-12-07, Termux side chat): the WhatsApp Web service already in
the app can reply to text and reject calls — so can it also answer a call and talk
through the AI? What is the mechanism?

**Short answer: yes in principle, no in our current build — and not as a
"missed-call handoff".** Text reply and call reject are both *signalling-only*:
Baileys upstream (`@whiskeysockets/baileys` 6.7.18, the version this repo and the
SaaS server pin) exposes the `call` event plus `rejectCall` and nothing else for
calls. Rejecting is one stanza back. Answering + talking needs a whole second
layer Baileys does not ship: the WhatsApp Web VoIP WASM engine (Opus/pjlib),
raw call-stanza handling (`CB:call`, decrypt the `enc` payload via the Signal
repo), UDP relay I/O to Meta relays on port 3478, and virtual 16 kHz mono audio
drivers — then, on top of that, the AI loop: inbound PCM → voice-activity
detection → Whisper STT → LLM (`src/ai.js`) → TTS → timed audio injection.
That is why `saas/server/src/agent.js` (lines ~889–901) and `src/index.js`
(~168–179) only log and reject calls today.

**No "few-seconds-then-agent" handoff exists for WhatsApp calls.** The Baileys
session *is* a linked device on the same number, so a call rings the phone and
the agent at the same time. The agent either auto-answers at once (the caller
then talks to the AI and the phone stops ringing) or it rejects / lets it ring.
There is no GSM-style conditional forwarding ("na uthao to AI ke paas") inside
WhatsApp. That forwarding idea only works for ordinary PSTN calls to a new
number — e.g. the Dial route Nouman asked about earlier the same morning — not
for WhatsApp calls to his existing number.

**New since 2026-12-02: a fork now *documents* the missing inbound-audio gate.**
`amiudmodz` (Baileys "UDMODZ Edition", docs at
https://baileys.udmodz.site/docs/socket/voip-calling/, read 2026-12-07) claims
`conn.call.accept()` for incoming calls and an `audio` event carrying inbound
Float32Array PCM chunks — "Can be piped to a recorder or speech-to-text
engine" — plus FFmpeg `AudioFeeder`/`VideoFeeder` modules. A sibling modded
build (`@kaze012/ichigo-baileys`, v1.0.5+) lists the same VoIP engine. This is
the first documented Baileys-family path that *names* inbound audio capture,
which was the explicit gate in Phase 3 step 6 above. **Caveat, unchanged:**
it is fork documentation only — no STT → LLM → TTS round-trip is shown, no
independent verification was found, and the fork must be code-reviewed and run
in an isolated sandbox, never mixed into the live SaaS server. The Phase 3
plan and kill criteria above still apply; if the sandbox test runs, try the
amiudmodz fork first *because* it documents the `audio` event, and stop at
step 6 if inbound audio is unintelligible or absent.

Risks unchanged: call automation is the highest-ban-risk pattern, the WASM
hash / AB-prop flags / stanza formats break on WhatsApp Web updates, and call
events often arrive with only an opaque `@lid`, so caller identity at answer
time is unreliable for the allowlist.
