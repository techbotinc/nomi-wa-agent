# WA Call Lab — Railway media test

**Purpose:** prove ONE thing — the WhatsApp call **media path** — on a host
whose network allows outbound UDP. On the local Muse VM the lab already
proved call signalling + accept (a test call was answered after the 10 s
delay), but the voice media never flowed because that VM blocks outbound
UDP to WhatsApp's relays (ports 3478/3480). This deployment exists to find
out whether the media path works from Railway's network.

In media-test mode there is **no AI**: on answer, the lab plays the bundled
greeting (`samples/greeting-16k.wav` — committed as `greeting-16k.wav.b64`
because the repo push is text-only; the lab decodes it at runtime) and then
measures the caller's audio
(tick count, total samples, peak amplitude) as proof that inbound media
arrives. The final log line per call is:

```
[media] MEDIA TEST RESULT: inboundAudio=yes/no (ticks=N, samples=M, audioSeconds=X, peak=P), greetingFed=yes/no
```

## Railway service settings

- **Root directory:** `experiments/wa-call-lab`
- **Start command:** `npm start` (runs `node index.mjs`)
- **Environment variables (required):**
  - `CALL_LAB_ENABLED=1` — kill switch; the lab refuses to run without it
  - `LAB_TEST_WINDOW=1` — answer any 1:1 caller after the delay (test only)
  - `LAB_MEDIA_TEST=1` — media-test mode (bundled greeting + inbound proof, no Gemini)

Optional: `LAB_ANSWER_DELAY_SECONDS` (default 10), `LAB_MAX_CALL_SECONDS`
(default 120).

## Test flow

1. Deploy once. The service filesystem is **ephemeral** — auth state and
   logs are lost on every redeploy, so pair AFTER the final deploy and do
   not redeploy mid-test.
2. On boot the lab requests a pairing code for the owner's main number and
   prints it in the **service logs**:

   ```
   [pairing] PAIRING CODE: XXXX-XXXX — enter it in WhatsApp > Linked devices > Link with phone number
   ```

3. Enter the code on the phone (WhatsApp → Linked devices → Link a device →
   Link with phone number instead). The log then shows `PAIRED as …` and
   `WAITING FOR CALLS (TEST WINDOW ON …)`.
4. Place a WhatsApp call to the number from another phone and do not answer
   on the handset. After ~10 s the lab answers and plays the greeting; talk
   for a few seconds, then hang up and read the `MEDIA TEST RESULT` line.

**Pre-flight:** the production Baileys agent on this account rejects
incoming calls — it must be disconnected (or its rejectCalls off) during
the test, or it kills the call before the lab's answer delay elapses.

**After the test:** delete this Railway service (or set
`CALL_LAB_ENABLED=0`). The lab stays a linked device on the number until
removed from WhatsApp → Linked devices.
