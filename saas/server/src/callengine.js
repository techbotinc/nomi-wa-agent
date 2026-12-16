// WhatsApp call answering for one user+slot (zapo-js linked device).
//
// Adapted from the wa-call-lab experiment (~/workspace/apps/wa-call-lab),
// which proved this stack live on 2026-12-07: the lab paired to the
// owner's number on Railway, answered a real call after a delay, played a
// Gemini-TTS greeting and the caller heard the voice.
//
// SAFETY DESIGN (read before touching):
//  - zapo-js is loaded LAZILY via dynamic import() inside try/catch, only
//    when a user enables calls or asks to pair. Nothing at module scope
//    touches zapo or better-sqlite3, so importing this file is free.
//  - zapo's store is better-sqlite3 13.2.0, whose native layer SEGFAULTS
//    the whole process on Node < 24 the moment a Database is constructed
//    (reproduced locally: Node 20.20.2 -> exit 139; Node 24 -> fine).
//    A segfault cannot be caught, so start() refuses to run on Node < 24
//    BEFORE any zapo code is imported or any store is constructed. On an
//    old runtime the calls feature reports 'unsupported' and the
//    messaging server is completely unaffected.
//  - Every other failure (import error, connect error, voip error) is
//    caught and lands in this.lastError / status — start() never throws.
//  - This client is a LINKED DEVICE on the user's number. Rejecting a
//    call here would decline it on the user's phone too, so the policy
//    NEVER rejects: calls we do not answer are ignored and keep ringing
//    on the phone, exactly like the lab.
//  - Calls are NOT charged against the credit balance in v1 (product
//    decision — the dashboard copy says so too).
import fs from 'node:fs';
import path from 'node:path';
import {
  CALL_SAMPLE_RATE,
  TICK_SAMPLES,
  UtteranceChunker,
  floatToInt16,
  int16ToFloat,
  encodeWavPcm16,
  resampleFloat32,
} from './callaudio.js';
import { getVoiceReply, synthesizeSpeech, transcribeAudio } from './ai.js';

const digits = (v = '') => String(v).split('@')[0].split(':')[0].replace(/\D/g, '');
const clogReason = (e) => String((e && e.message) || e || 'unknown').replace(/[\r\n]+/g, ' ').slice(0, 120);
export const MIN_NODE_MAJOR = 24;
export const nodeMajor = () => parseInt(String(process.versions.node || '0').split('.')[0], 10) || 0;

// ---------- call policy (pure — unit-tested in test/call-policy.test.mjs) ----------

/** Identity candidates for a call, most trustworthy first. */
export function callerIdentity(call) {
  const candidates = [];
  if (call.callerPn) candidates.push({ via: 'callerPn', value: digits(call.callerPn) });
  if (call.peerJid) candidates.push({ via: 'peerJid', value: digits(call.peerJid) });
  if (call.callCreator) candidates.push({ via: 'callCreator', value: digits(call.callCreator) });
  return candidates;
}

export function matchNumberList(call, list) {
  for (const c of callerIdentity(call)) {
    if (c.value && list.includes(c.value)) return { matched: true, via: c.via, value: c.value };
  }
  return { matched: false };
}

/**
 * Decide what to do with an incoming call. The scope is the user's
 * EXISTING numbers filter (the same one the chat agent uses):
 *   numbersMode 'all'      -> any 1:1 caller is eligible
 *   numbersMode 'specific' -> only the user's allowlist numbers
 * Blocked numbers are never answered. Returns
 * { action: 'answer' | 'ignore', reason, via? } — never 'reject'.
 * policy = { numbersMode, allowlist, blockedNumbers }
 */
export function decideCallAction(call, policy, { busy = false, aiReady = true } = {}) {
  if (call.isGroupCall) {
    return { action: 'ignore', reason: 'group call — call answering is 1:1 only, leaving it to ring' };
  }
  const blocked = matchNumberList(call, policy.blockedNumbers || []);
  if (blocked.matched) {
    return { action: 'ignore', reason: `caller is on the blocked list (via ${blocked.via}) — leaving it to ring` };
  }
  const match = matchNumberList(call, policy.allowlist || []);
  const eligible = policy.numbersMode === 'all' || match.matched;
  if (!eligible) {
    return {
      action: 'ignore',
      reason: policy.numbersMode === 'all'
        ? 'caller not eligible — leaving it to ring'
        : 'caller not in the numbers list — leaving it to ring',
    };
  }
  if (!aiReady) {
    return { action: 'ignore', reason: 'no Gemini key saved — AI cannot talk, leaving it to ring' };
  }
  if (busy) {
    return { action: 'ignore', reason: 'already on a call — leaving this one to ring' };
  }
  return {
    action: 'answer',
    reason: policy.numbersMode === 'all' ? 'numbers mode is All' : `caller in the numbers list (via ${match.via})`,
    via: match.via,
    caller: match.value || callerIdentity(call)[0]?.value || '',
  };
}

// ---------- outbound audio feeder (from the lab, unchanged design) ----------

/**
 * Paced feeder for client.voip.feedLiveAudio. Holds a Float32 queue and
 * tops up the engine's jitter buffer in 60 ms ticks, respecting the
 * watermarks the library reports (pause at pauseMs, resume below it).
 */
export class AudioFeeder {
  constructor(voip, callId, onError) {
    this.voip = voip;
    this.callId = callId;
    this.onError = onError || (() => {});
    this.queue = new Float32Array(0);
    this.timer = null;
    this.firstFeedLogged = false;
    this.onFirstFeed = null;
  }

  enqueue(pcm) {
    const merged = new Float32Array(this.queue.length + pcm.length);
    merged.set(this.queue, 0);
    merged.set(pcm, this.queue.length);
    this.queue = merged;
  }

  start() {
    if (this.timer) return;
    const { pauseMs } = this.voip.getFeedWatermarksMs();
    this.timer = setInterval(() => {
      try {
        while (this.queue.length >= TICK_SAMPLES) {
          const buffered = this.voip.getLiveBufferMs(this.callId);
          if (buffered >= pauseMs) break;
          const tick = this.queue.slice(0, TICK_SAMPLES);
          this.queue = this.queue.slice(TICK_SAMPLES);
          const ahead = this.voip.feedLiveAudio(this.callId, tick);
          if (!this.firstFeedLogged && ahead > 0) {
            this.firstFeedLogged = true;
            if (this.onFirstFeed) this.onFirstFeed();
          }
          if (ahead === 0 && buffered === 0) break; // session not live yet
        }
      } catch (err) {
        this.onError(err);
      }
    }, 25);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue = new Float32Array(0);
  }
}

// ---------- one answered call: greeting + AI voice loop ----------

class CallSession {
  constructor({ engine, call }) {
    this.engine = engine;
    this.voip = engine.client.voip;
    this.call = call;
    this.callId = call.callId;
    this.caller = call._saasCaller || '';
    this.chunker = new UtteranceChunker();
    this.feeder = new AudioFeeder(this.voip, this.callId, (e) => engine.log(`feeder error: ${e.message}`));
    this.history = [];
    this.processing = Promise.resolve(); // serial utterance pipeline
    this.disposed = false;
    this.maxTimer = null;
    this.startedAt = Date.now();
    this.lastTranscript = '';
    this.turns = 0;
  }

  cfg() { return this.engine.aiCfg(); }
  settings() { return this.engine.settings(); }

  async start() {
    const maxMs = Math.max(30, this.settings().callMaxSeconds || 120) * 1000;
    await this.voip.acceptCall(this.callId);
    this.engine.log(`CALL ANSWERED from=${this.caller} id=${this.callId}`);
    this.voip.setExternalAudioMode(this.callId, true);
    this.feeder.start();
    this.maxTimer = setTimeout(() => {
      this.engine.log(`CALL max duration reached — ending id=${this.callId}`);
      this.voip.endCall(this.callId).catch((e) => this.engine.log(`endCall failed: ${e.message}`));
    }, maxMs);
    this.maxTimer.unref?.();
    try {
      const greeting = this.engine.greetingText();
      const pcm = await this.synthToCallRate(greeting);
      if (pcm && !this.disposed) {
        this.feeder.enqueue(pcm);
        this.engine.log(`CALL greeting queued (${(pcm.length / CALL_SAMPLE_RATE).toFixed(1)}s) id=${this.callId}`);
      }
    } catch (e) {
      this.engine.log(`CALL greeting failed: ${e.message} — continuing without it`);
    }
  }

  /** Gemini TTS -> Float32 at the call's 16 kHz (TTS is normally 24 kHz). */
  async synthToCallRate(text) {
    const out = await synthesizeSpeech(this.cfg(), text);
    if (!out) return null;
    const int16 = new Int16Array(out.pcmBytes.buffer, out.pcmBytes.byteOffset, Math.floor(out.pcmBytes.length / 2));
    const pcm = int16ToFloat(int16);
    return out.sampleRate === CALL_SAMPLE_RATE ? pcm : resampleFloat32(pcm, out.sampleRate, CALL_SAMPLE_RATE);
  }

  handleInboundPcm(pcm) {
    if (this.disposed) return;
    const utterance = this.chunker.push(pcm);
    if (utterance) {
      this.processing = this.processing
        .then(() => this.handleUtterance(utterance))
        .catch((e) => this.engine.log(`CALL loop error: ${e.message}`));
    }
  }

  async handleUtterance(utterance) {
    if (this.disposed) return;
    const wav = encodeWavPcm16(floatToInt16(utterance), CALL_SAMPLE_RATE);
    const transcript = await transcribeAudio(this.cfg(), wav, 'audio/wav');
    if (!transcript) return; // silence or unintelligible — skip quietly
    this.lastTranscript = transcript;
    this.engine.log(`CALL TRANSCRIPT from=${this.caller}: ${transcript.slice(0, 160)}`);
    const reply = await getVoiceReply(this.cfg(), this.history, transcript);
    if (!reply || this.disposed) return;
    this.history.push({ role: 'user', text: transcript }, { role: 'model', text: reply });
    if (this.history.length > 12) this.history = this.history.slice(-12);
    this.turns++;
    const pcm = await this.synthToCallRate(reply);
    if (pcm && !this.disposed) {
      this.feeder.enqueue(pcm);
      this.engine.log(`CALL reply queued (${(pcm.length / CALL_SAMPLE_RATE).toFixed(1)}s) id=${this.callId}`);
    }
  }

  dispose(reason = '') {
    if (this.disposed) return null;
    this.disposed = true;
    if (this.maxTimer) clearTimeout(this.maxTimer);
    this.feeder.stop();
    const durationSec = Math.round((Date.now() - this.startedAt) / 1000);
    this.engine.log(`CALL ENDED from=${this.caller} duration=${durationSec}s ${reason} id=${this.callId}`);
    return {
      at: this.startedAt,
      caller: this.caller,
      answered: true,
      durationSec,
      summary: this.lastTranscript
        ? `Caller said: ${this.lastTranscript.slice(0, 140)}`
        : 'Answered — no conversation captured',
    };
  }
}

// ---------- per-user call engine ----------

export class CallEngine {
  /**
   * All host wiring arrives as callbacks so this module stays decoupled
   * from the runner's store:
   *   dir          — <agentDir>/calls ; zapo sqlite auth lives here
   *   label        — console-log identity (see AgentInstance.clog rules)
   *   settings()   — live settings snapshot (calls* + numbers filter)
   *   aiCfg()      — live ai.js cfg for the user's agent
   *   ownerName()  — display name for the greeting (may be '')
   *   log(line)    — owner-visible dashboard log line (agent's log())
   *   activity(t)  — push into the user's activity feed
   *   appendCallLog(entry), bumpCalls() — persistence + daily counters
   */
  constructor({ userId, slot = 1, label, dir, settings, aiCfg, ownerName, log, activity, appendCallLog, bumpCalls }) {
    this.userId = userId;
    this.slot = slot || 1;
    this.label = label || userId;
    this.dir = dir;
    this.settings = settings;
    this.aiCfg = aiCfg;
    this.ownerName = ownerName || (() => '');
    this.log = log || (() => {});
    this.activity = activity || (() => {});
    this.appendCallLog = appendCallLog || (() => {});
    this.bumpCalls = bumpCalls || (() => {});
    // disabled|unsupported|load_error|unpaired|waiting_pairing|connecting|connected|error|stopped
    this.status = 'disabled';
    this.pairingCode = null;
    this.pairingAt = 0;
    this.number = '';
    this.lastError = null;
    this.client = null;
    this.zapo = null; // lazily imported modules { WaClient, createStore, createSqliteStore, voipPlugin, ConsoleLogger }
    this.sessions = new Map(); // callId -> CallSession
    this.pendingAccepts = new Map(); // callId -> timeout handle
    this.started = false;
    this.codeRequested = false;
  }

  clog(event, extra = '') {
    console.log(`[calls] user=${this.label} slot=${this.slot} event=${event}${extra ? ` ${extra}` : ''}`);
  }

  serialize() {
    return {
      status: this.status,
      pairingCode: this.status === 'waiting_pairing' ? this.pairingCode : null,
      number: this.number,
      lastError: this.lastError,
      nodeOk: nodeMajor() >= MIN_NODE_MAJOR,
    };
  }

  isAnswering() {
    return !!this.settings().callsEnabled && this.status === 'connected';
  }

  greetingText() {
    const name = String(this.ownerName() || '').trim();
    if (name) return `Hello, this is ${name}'s AI assistant. ${name} is not available right now, so I am answering on their behalf. How can I help you?`;
    return 'Hello, this is the AI assistant for this number. The owner is not available right now, so I am answering on their behalf. How can I help you?';
  }

  policySnapshot() {
    const s = this.settings();
    return {
      numbersMode: s.numbersMode === 'all' ? 'all' : 'specific',
      allowlist: Array.isArray(s.allowlist) ? s.allowlist : [],
      blockedNumbers: Array.isArray(s.blockedNumbers) ? s.blockedNumbers : [],
    };
  }

  async loadZapo() {
    if (this.zapo) return this.zapo;
    const [zapoJs, storeSqlite, voip] = await Promise.all([
      import('zapo-js'),
      import('@zapo-js/store-sqlite'),
      import('@zapo-js/voip'),
    ]);
    this.zapo = {
      WaClient: zapoJs.WaClient,
      ConsoleLogger: zapoJs.ConsoleLogger,
      createStore: zapoJs.createStore,
      createSqliteStore: storeSqlite.createSqliteStore,
      voipPlugin: voip.voipPlugin,
    };
    return this.zapo;
  }

  /**
   * Start the zapo client. NEVER throws — every failure is recorded in
   * status/lastError so the messaging server is unaffected.
   * { connect: false } loads modules + builds the client without opening
   * a WhatsApp connection (used by local verification only).
   */
  async start({ connect = true } = {}) {
    if (this.started) return this.serialize();
    // Node-version guard FIRST: on Node < 24 the sqlite store segfaults
    // the process at construction time and no try/catch can save us.
    if (nodeMajor() < MIN_NODE_MAJOR) {
      this.status = 'unsupported';
      this.lastError = `Call answering needs Node ${MIN_NODE_MAJOR}+ — this server is running Node ${process.versions.node}. Calls stay off; messaging is unaffected.`;
      this.clog('unsupported', `node=${process.versions.node}`);
      return this.serialize();
    }
    try {
      const z = await this.loadZapo();
      fs.mkdirSync(this.dir, { recursive: true });
      const store = z.createStore({
        backends: { sqlite: z.createSqliteStore({ path: path.join(this.dir, 'state.sqlite') }) },
        providers: {
          auth: 'sqlite', signal: 'sqlite', preKey: 'sqlite', session: 'sqlite',
          identity: 'sqlite', senderKey: 'sqlite', appState: 'sqlite',
          privacyToken: 'sqlite', messages: 'none', threads: 'none', contacts: 'none',
        },
      });
      const client = new z.WaClient(
        { store, sessionId: 'nomi-calls', plugins: [z.voipPlugin({ maxConcurrentCalls: 1, logLevel: 'warn' })] },
        new z.ConsoleLogger('warn'),
      );
      this.client = client;
      this.wireEvents(client);
      this.started = true;
      const registered = (() => { try { return !!client.auth.getState(false)?.registered; } catch { return false; } })();
      this.status = registered ? 'connecting' : 'unpaired';
      this.clog('starting', `registered=${registered} connect=${connect}`);
      if (connect) {
        // Not awaited: connect() settles via the connection events, and a
        // rejection must never surface as an unhandled rejection.
        client.connect().then(() => this.clog('connect_resolved')).catch((e) => {
          this.status = 'error';
          this.lastError = clogReason(e);
          this.clog('failed', `reason=connect_error detail=${clogReason(e)}`);
        });
      }
      return this.serialize();
    } catch (e) {
      this.status = 'load_error';
      this.lastError = clogReason(e);
      this.clog('failed', `reason=load_error detail=${clogReason(e)}`);
      return this.serialize();
    }
  }

  wireEvents(client) {
    client.on('connection', (event) => {
      this.log(`[calls] connection ${event.status}${event.reason ? ' (' + event.reason + ')' : ''}`);
      if (event.status === 'open') {
        this.status = 'connected';
        this.pairingCode = null;
        this.codeRequested = false;
        try { this.number = digits(client.auth.getCurrentCredentials()?.meJid || ''); } catch { /* keep old */ }
        this.clog('connected', `number=${this.number || '?'}`);
        this.log(`[calls] connected${this.number ? ' as ' + this.number : ''} — call answering ${this.settings().callsEnabled ? 'ON' : 'off (pairing only)'}`);
      } else if (event.status === 'close') {
        if (this.status === 'connected') this.status = 'connecting';
        this.clog('closed', `reason=${clogReason(event.reason || '')}`);
      }
    });
    client.on('auth_paired', ({ credentials }) => {
      this.number = digits(credentials?.meJid || '');
      this.pairingCode = null;
      this.clog('paired', `number=${this.number || '?'}`);
      this.log('[calls] paired — call answering device linked');
      this.activity('WhatsApp Calls paired');
    });
    client.on('auth_pairing_code', ({ code }) => {
      // The code VALUE goes only to the owner's dashboard (via serialize),
      // never to the server console — same rule as the Baileys agent.
      this.pairingCode = code;
      this.pairingAt = Date.now();
      this.status = 'waiting_pairing';
      this.clog('pairing_code', 'via=code');
      this.log('[calls] pairing code ready — shown on the dashboard');
    });
    client.on('voip_call_error', (err) => {
      this.log(`[calls] voip error: ${clogReason(err)}`);
      this.clog('voip_error', `detail=${clogReason(err)}`);
    });
    client.on('voip_call_incoming', (call) => this.onIncomingCall(call));
    client.on('voip_call_inbound_audio', ({ call, pcm }) => {
      const session = this.sessions.get(call.callId);
      if (session) session.handleInboundPcm(pcm);
    });
    client.on('voip_call_ended', (call) => this.onCallEnded(call));
  }

  /**
   * Dashboard "Pair calls": make sure the client is running, then ask
   * WhatsApp for a pairing code for the user's own number (same trigger
   * as the lab: request on the first auth_qr / auth_pairing_required).
   * The code itself arrives via the auth_pairing_code event and is read
   * back through serialize() / the status endpoint.
   */
  async requestPairing() {
    const s = this.settings();
    const number = digits(s.pairingNumber || '');
    if (!number) {
      this.lastError = 'No WhatsApp number is set on the agent yet — set up the agent first.';
      return this.serialize();
    }
    if (this.status === 'connected') return this.serialize();
    if (!this.started) await this.start();
    if (!this.client) return this.serialize(); // unsupported / load_error already recorded
    if (this.codeRequested) return this.serialize();
    this.codeRequested = true;
    const client = this.client;
    const requestOnce = async (via) => {
      try {
        this.log(`[calls] requesting pairing code (via ${via})`);
        await client.auth.requestPairingCode(number);
      } catch (e) {
        this.codeRequested = false;
        this.lastError = clogReason(e);
        this.clog('failed', `reason=pairing_code_error detail=${clogReason(e)}`);
      }
    };
    // auth_qr re-fires on every QR refresh (~20s) while unregistered, so
    // these once-handlers catch the next offer even when the client was
    // started (and connected) before the user pressed "Pair calls".
    client.once('auth_pairing_required', () => requestOnce('auth_pairing_required'));
    client.once('auth_qr', () => requestOnce('auth_qr'));
    if (this.status === 'unpaired' || this.status === 'connecting') this.status = 'waiting_pairing';
    return this.serialize();
  }

  onIncomingCall(call) {
    const ids = callerIdentity(call);
    const caller = ids[0]?.value || '';
    this.log(`[calls] incoming call from=${caller || '?'} group=${!!call.isGroupCall} id=${call.callId}`);
    const s = this.settings();
    if (!s.callsEnabled) {
      this.log('[calls] call answering is OFF — leaving the call to ring');
      return;
    }
    const busy = this.sessions.size > 0 || this.pendingAccepts.size > 0;
    const aiReady = !!this.aiCfg().geminiKey;
    const decision = decideCallAction(call, this.policySnapshot(), { busy, aiReady });
    if (decision.action !== 'answer') {
      this.log(`[calls] not answering — ${decision.reason}`);
      this.appendCallLog({ at: Date.now(), caller, answered: false, durationSec: 0, summary: `Not answered — ${decision.reason}` });
      return;
    }
    const delayMs = Math.max(0, Math.min(120, parseInt(s.callAnswerDelaySeconds, 10) || 0)) * 1000;
    this.log(`[calls] will answer in ${delayMs / 1000}s if still ringing — ${decision.reason}`);
    const timer = setTimeout(async () => {
      this.pendingAccepts.delete(call.callId);
      try {
        const current = this.client?.voip.getCall(call.callId);
        if (!current || current.isEnded) { this.log(`[calls] call ended before the answer delay — not answering id=${call.callId}`); return; }
        if (!current.canAccept) { this.log(`[calls] call no longer acceptable — not answering id=${call.callId}`); return; }
        current._saasCaller = decision.caller || caller;
        const session = new CallSession({ engine: this, call: current });
        this.sessions.set(call.callId, session);
        await session.start();
        this.bumpCalls();
      } catch (e) {
        this.sessions.delete(call.callId);
        this.log(`[calls] accept failed: ${e.message}`);
        this.clog('failed', `reason=accept_error detail=${clogReason(e)}`);
      }
    }, delayMs);
    timer.unref?.();
    this.pendingAccepts.set(call.callId, timer);
  }

  onCallEnded(call) {
    const timer = this.pendingAccepts.get(call.callId);
    if (timer) {
      clearTimeout(timer);
      this.pendingAccepts.delete(call.callId);
      this.log(`[calls] pending answer cancelled id=${call.callId}`);
    }
    const session = this.sessions.get(call.callId);
    if (session) {
      this.sessions.delete(call.callId);
      const entry = session.dispose('(peer ended)');
      if (entry) {
        this.appendCallLog(entry);
        this.activity(`Call answered from ${entry.caller || 'unknown'} (${entry.durationSec}s)`);
      }
    }
  }

  async stop() {
    for (const t of this.pendingAccepts.values()) clearTimeout(t);
    this.pendingAccepts.clear();
    for (const session of this.sessions.values()) {
      const entry = session.dispose('(engine stopping)');
      if (entry) this.appendCallLog(entry);
    }
    this.sessions.clear();
    if (this.client) {
      try { await this.client.disconnect(); } catch { /* best effort */ }
      this.client = null;
    }
    this.started = false;
    this.codeRequested = false;
    this.pairingCode = null;
    if (this.status !== 'unsupported' && this.status !== 'load_error') this.status = this.settings().callsEnabled ? 'unpaired' : 'disabled';
    this.clog('closed', 'action=stopped');
  }

  /**
   * Dashboard-logout path (owner's rule: logout ends every WhatsApp
   * session): best-effort server-side logout of the zapo linked device,
   * then disconnect and wipe the local call auth so it cannot resurrect.
   */
  async logoutAndWipe() {
    if (this.client) {
      try { await this.client.logout(); } catch { /* unreachable WhatsApp — local wipe below still ends it */ }
    }
    await this.stop();
    try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch { /* ignore */ }
    this.status = 'disabled';
    this.number = '';
    this.clog('logout', 'reason=dashboard_logout');
  }
}
