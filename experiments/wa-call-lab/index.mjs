// WA CALL LAB — Phase 3 experiment client (ISOLATED: not the production agent).
//
// Pairs the owner's MAIN WhatsApp number as a linked device via zapo-js
// (owner's informed decision, 2026-12-07 — see src/config.mjs). When a
// caller the policy selects rings and nobody answers within
// LAB_ANSWER_DELAY_SECONDS, the lab accepts the call and runs a Gemini
// voice loop (see src/call-session.mjs).
//
// Safety: refuses to run unless CALL_LAB_ENABLED=1. The caller allowlist
// defaults to EMPTY (answer nobody); LAB_TEST_WINDOW=1 answers any 1:1
// caller. Calls the lab does not answer are IGNORED, not rejected — as a
// linked device, rejecting would decline the call on the owner's phone
// too. Calls are force-ended at LAB_MAX_CALL_SECONDS. Auth state lives
// ONLY in ./auth (lab folder).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConsoleLogger, WaClient, createStore } from 'zapo-js';
import { createSqliteStore } from '@zapo-js/store-sqlite';
import { EndCallReason, voipPlugin } from '@zapo-js/voip';
import { loadConfig } from './src/config.mjs';
import { log, logError } from './src/log.mjs';
import { CallSession } from './src/call-session.mjs';
import { callerIdentity, decideCallAction } from './src/call-policy.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();

if (!config.enabled) {
  console.error('REFUSING TO RUN: CALL_LAB_ENABLED is not "1".');
  console.error('This lab pairs a real WhatsApp number and answers calls.');
  console.error('Run with:  CALL_LAB_ENABLED=1 node index.mjs   (see README for test-day settings)');
  process.exit(2);
}

fs.mkdirSync(path.join(root, 'auth'), { recursive: true });
const store = createStore({
  backends: { sqlite: createSqliteStore({ path: path.join(root, 'auth', 'state.sqlite') }) },
  providers: {
    auth: 'sqlite', signal: 'sqlite', preKey: 'sqlite', session: 'sqlite',
    identity: 'sqlite', senderKey: 'sqlite', appState: 'sqlite',
    privacyToken: 'sqlite', messages: 'none', threads: 'none', contacts: 'none',
  },
});

const client = new WaClient(
  { store, sessionId: 'call-lab', plugins: [voipPlugin({ maxConcurrentCalls: 1, logLevel: 'warn' })] },
  new ConsoleLogger('info'),
);

const sessions = new Map(); // callId -> CallSession
const pendingAccepts = new Map(); // callId -> timeout handle

function policySummary() {
  if (config.testWindow) return 'TEST WINDOW ON — answering ANY 1:1 caller';
  if (config.allowlist.length) return `answering allowlist only: ${config.allowlist.join(', ')}`;
  return 'allowlist EMPTY — answering NOBODY (set LAB_ALLOWLIST or LAB_TEST_WINDOW=1 on test day)';
}

client.on('connection', (event) => {
  log('connection', `status=${event.status}${event.reason ? ' reason=' + event.reason : ''}`);
  if (event.status === 'open') {
    const me = client.auth.getCurrentCredentials()?.meJid || 'unknown';
    log('ready', `connected as ${me} — WAITING FOR CALLS (${policySummary()})`);
  }
});

client.on('auth_paired', ({ credentials }) => {
  log('pairing', `PAIRED as ${credentials.meJid}`);
});

client.on('auth_pairing_code', ({ code }) => {
  log('pairing', `PAIRING CODE: ${code} — enter it in WhatsApp > Linked devices > Link with phone number`);
});

client.on('auth_qr', () => {
  log('pairing', 'QR pairing offered by server (this lab uses pairing-code flow; waiting)');
});

client.on('voip_call_error', (err) => logError('voip', err));

client.on('voip_call_incoming', (call) => {
  const ids = callerIdentity(call).map((c) => `${c.via}=${c.value || '?'}`).join(' ');
  log('call', `offered callId=${call.callId} ${ids} media=${call.mediaType} group=${call.isGroupCall}`);
  const busy = sessions.size > 0 || pendingAccepts.size > 0;
  const decision = decideCallAction(call, config, { busy });
  if (decision.action === 'ignore') {
    // Default for anything we don't answer: touch nothing. This client is a
    // linked device on the owner's main number — the call keeps ringing on
    // his phone and he (or the natural timeout) decides its fate.
    log('policy', `IGNORED callId=${call.callId} — ${decision.reason}`);
    return;
  }
  if (decision.action === 'reject') {
    log('policy', `REJECTING callId=${call.callId} — ${decision.reason}`);
    client.voip.rejectCall(call.callId, EndCallReason.Declined).catch((e) => logError('policy', e));
    return;
  }
  log('call', `${decision.reason} — will answer in ${config.answerDelayMs / 1000}s if still ringing`);
  const timer = setTimeout(async () => {
    pendingAccepts.delete(call.callId);
    const current = client.voip.getCall(call.callId);
    if (!current || current.isEnded) {
      log('call', `call ended before the answer delay elapsed — not answering callId=${call.callId}`);
      return;
    }
    if (!current.canAccept) {
      log('call', `call no longer acceptable (state=${current.stateData.state}) — not answering callId=${call.callId}`);
      return;
    }
    try {
      const session = new CallSession({ client, call: current, config });
      sessions.set(call.callId, session);
      await session.start();
    } catch (err) {
      logError('accept', err);
      sessions.delete(call.callId);
    }
  }, config.answerDelayMs);
  timer.unref?.();
  pendingAccepts.set(call.callId, timer);
});

client.on('voip_call_inbound_audio', ({ call, pcm }) => {
  const session = sessions.get(call.callId);
  if (session) session.handleInboundPcm(pcm);
});

client.on('voip_call_ended', (call) => {
  log('call', `ended callId=${call.callId} state=${call.stateData.state} reason=${call.stateData.endReason || '?'}`);
  const timer = pendingAccepts.get(call.callId);
  if (timer) {
    clearTimeout(timer);
    pendingAccepts.delete(call.callId);
    log('call', `pending answer cancelled callId=${call.callId}`);
  }
  const session = sessions.get(call.callId);
  if (session) {
    session.dispose('(peer ended)');
    sessions.delete(call.callId);
  }
});

async function main() {
  log('boot', 'WA CALL LAB starting');
  log('boot', `answer delay=${config.answerDelayMs / 1000}s max call=${config.maxCallMs / 1000}s policy: ${policySummary()}`);
  if (config.testWindow) {
    log('boot', 'WARNING: LAB_TEST_WINDOW is ON — any 1:1 caller will be answered. Turn it off after the test.');
  }
  if (config.mediaTest) {
    log('boot', 'MEDIA TEST MODE is ON — greeting from samples/greeting-16k.wav, inbound audio is measured as proof only, Gemini is NOT used.');
  }
  log('boot', 'REMINDER: before a live test, the production Baileys agent on this account must be disconnected or its rejectCalls off — it rejects incoming calls and would kill the call before the answer delay elapses (see README pre-flight).');
  const state = client.auth.getState(false);
  if (!state.registered) {
    log('pairing', 'WAITING FOR PAIRING — no credentials stored yet');
    if (!config.pairNumber) {
      log('pairing', 'pairing target is EMPTY for this run (LAB_PAIR_NUMBER="") — no pairing code will be requested');
    } else {
      log('pairing', `pairing target: ${config.pairNumber}`);
    }
  }
  // Pairing-code flow: register the pairing handler BEFORE connect() so the
  // server's "ready for pairing input" event can never be missed, and do not
  // await connect() before requesting the code.
  let pairingCodeRequested = false;
  const requestCodeOnce = async (via) => {
    if (!config.pairNumber || pairingCodeRequested) return;
    pairingCodeRequested = true;
    try {
      log('pairing', `requesting pairing code for pairing target ${config.pairNumber} (via ${via})`);
      await client.auth.requestPairingCode(config.pairNumber);
    } catch (err) {
      pairingCodeRequested = false;
      logError('pairing', err);
    }
  };
  client.once('auth_pairing_required', () => requestCodeOnce('auth_pairing_required'));
  // The library docs allow requesting as soon as any QR is offered; on this
  // account auth_pairing_required never fired, so auth_qr is the live trigger.
  client.once('auth_qr', () => requestCodeOnce('auth_qr'));
  const connectPromise = client.connect();
  connectPromise.then(() => log('connection', 'connect() resolved')).catch((e) => logError('connection', e));
}

process.on('SIGINT', () => {
  log('boot', 'SIGINT — shutting down');
  for (const s of sessions.values()) s.dispose('(shutdown)');
  process.exit(0);
});

main().catch((e) => {
  logError('boot', e);
  process.exit(1);
});
