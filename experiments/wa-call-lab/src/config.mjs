// Lab configuration — everything from environment, with safe defaults.
// Hard safety rules baked in:
//  - CALL_LAB_ENABLED must be exactly "1" or the program refuses to run.
//  - The caller ALLOWLIST defaults to EMPTY = answer nobody. Unknown
//    callers are IGNORED (never rejected by default — this client is a
//    linked device on the owner's main number, so rejecting here would
//    decline the call on his phone too).
//  - LAB_TEST_WINDOW=1 is the explicit exception that answers ANY caller.
//  - Calls are force-ended at MAX_CALL_SECONDS.
export function digits(s) {
  return String(s || '').replace(/\D/g, '');
}

function intEnv(name, fallback) {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export const OWNER_NUMBER = '923110907679'; // +92 311 0907679

export function loadConfig() {
  // Caller allowlist: EMPTY unless LAB_ALLOWLIST names the test caller(s).
  // (The owner's own number can never be the test caller — a number cannot
  // call itself — so there is deliberately no owner default here.)
  const allowlist = process.env.LAB_ALLOWLIST
    ? process.env.LAB_ALLOWLIST.split(',').map(digits).filter(Boolean)
    : [];
  return {
    enabled: process.env.CALL_LAB_ENABLED === '1',
    // Pairing target (digits, country code first). Owner's decision
    // (2026-12-07, informed, final): the lab pairs with his MAIN number
    // +92 311 0907679 as a linked device — he rejected the spare-number
    // advice knowing the ban risk now sits on his main number.
    // LAB_PAIR_NUMBER overrides the target; setting it EMPTY ("") disables
    // pairing for the run (used for safe local boot checks).
    pairNumber:
      process.env.LAB_PAIR_NUMBER !== undefined
        ? digits(process.env.LAB_PAIR_NUMBER)
        : OWNER_NUMBER,
    allowlist,
    // TEST WINDOW: when "1", ANY 1:1 caller is answered after the delay.
    // Explicit test-day switch only — leave off in normal runs.
    testWindow: process.env.LAB_TEST_WINDOW === '1',
    // MEDIA TEST MODE: when "1", no Gemini is used at all (the Gemini
    // bridge only exists on the local Muse VM, not on a host like
    // Railway). On answer, the pre-generated greeting from
    // samples/greeting-16k.wav is fed; inbound audio is only MEASURED
    // (tick count, total samples, peak amplitude) as proof the media
    // path works, then silence is fed until hangup / the duration cap.
    mediaTest: process.env.LAB_MEDIA_TEST === '1',
    // Opt-in: actively reject callers the lab will not answer. Default OFF:
    // as a linked device, rejecting would also decline the call on the
    // owner's phone. Off = unknown calls are simply ignored.
    rejectUnknown: process.env.LAB_REJECT_UNKNOWN === '1',
    answerDelayMs: intEnv('LAB_ANSWER_DELAY_SECONDS', 10) * 1000,
    maxCallMs: intEnv('LAB_MAX_CALL_SECONDS', 120) * 1000,
    greetingText:
      process.env.LAB_GREETING_TEXT ||
      "Hello, this is Nouman's AI assistant answering a test call. " +
        'The setup is working. Do you have any questions?',
    systemInstruction:
      "You are Nouman's AI assistant answering a TEST WhatsApp voice call " +
      'made to Nouman\'s number — Nouman did not pick up, so you answered. ' +
      'The caller is a tester helping Nouman run this experiment. Be warm and ' +
      'brief: every reply must be 1-2 short spoken sentences, plain words ' +
      'only — no lists, no markdown, no emojis. If asked who you are, say ' +
      'you are Nouman\'s AI assistant and this is a test call. Do not offer ' +
      'general help beyond representing Nouman on this test call.',
    replyModel: process.env.LAB_REPLY_MODEL || undefined,
    transcribeModel: process.env.LAB_TRANSCRIBE_MODEL || undefined,
    ttsModel: process.env.LAB_TTS_MODEL || undefined,
    ttsVoice: process.env.LAB_TTS_VOICE || 'Kore',
  };
}
