// WhatsApp call answering for one user+slot — on the agent's SHARED
// zapo-js client (Option B, owner order 2026-12-07).
//
// Adapted from the wa-call-lab experiment (~/workspace/apps/wa-call-lab),
// which proved this stack live on 2026-12-07: pairing-code flow, answered
// a real call after a delay, played a Gemini-TTS greeting and the caller
// heard the voice.
//
// WHAT CHANGED IN OPTION B: this engine used to run its OWN zapo client
// with its OWN linked device and pairing. That is gone. The agent
// (src/agent.js) now runs ONE zapo client per user — one linked device,
// one pairing — and this engine ATTACHES to that shared client to consume
// its VoIP events. Chat and calls live on the same session; dashboard
// logout logs out that one session (the agent owns it), and there is no
// separate calls pairing, calls session store or calls logout anymore.
//
// SAFETY DESIGN (read before touching):
//  - This module never imports zapo-js: it only talks to the client
//    object the agent hands it via attach(), so importing this file is
//    free and the Node>=24 / better-sqlite3 guard lives in the agent's
//    client construction (src/zapoclient.js), before any store exists.
//  - This client is a LINKED DEVICE on the user's number. Rejecting a
//    call here would decline it on the user's phone too, so the policy
//    NEVER rejects a call it was not asked to reject: calls we do not
//    answer are ignored and keep ringing on the phone, exactly like the
//    lab. The ONE exception is the user's own chat setting "Reject
//    calls": while call answering is OFF and that setting is ON, calls
//    are declined — preserving the old Baileys rejectCall behaviour.
//  - Calls are NOT charged against the credit balance in v1 (product
//    decision).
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

// ---------- per-user call engine (attaches to the agent's client) ----------

export class CallEngine {
  /**
   * All host wiring arrives as callbacks so this module stays decoupled
   * from the runner's store:
   *   label        — console-log identity (see AgentInstance.clog rules)
   *   settings()   — live settings snapshot (calls* + numbers filter)
   *   aiCfg()      — live ai.js cfg for the user's agent
   *   ownerName()  — display name for the greeting (may be '')
   *   isConnected()— the agent's shared client is connected
   *   agentNumber()— the agent's own number (digits)
   *   rejectCalls()— the chat setting: decline calls while answering is off
   *   onRejected(callerDigits) — agent counters/activity for a decline
   *   log(line)    — owner-visible dashboard log line (agent's log())
   *   activity(t)  — push into the user's activity feed
   *   appendCallLog(entry), bumpCalls() — persistence + daily counters
   */
  constructor({ userId, slot = 1, label, settings, aiCfg, ownerName, isConnected, agentNumber, rejectCalls, onRejected, log, activity, appendCallLog, bumpCalls }) {
    this.userId = userId;
    this.slot = slot || 1;
    this.label = label || userId;
    this.settings = settings;
    this.aiCfg = aiCfg;
    this.ownerName = ownerName || (() => '');
    this.isConnected = isConnected || (() => false);
    this.agentNumber = agentNumber || (() => '');
    this.rejectCalls = rejectCalls || (() => false);
    this.onRejected = onRejected || (() => {});
    this.log = log || (() => {});
    this.activity = activity || (() => {});
    this.appendCallLog = appendCallLog || (() => {});
    this.bumpCalls = bumpCalls || (() => {});
    this.lastError = null;
    this.client = null; // the agent's shared zapo client, via attach()
    this.sessions = new Map(); // callId -> CallSession
    this.pendingAccepts = new Map(); // callId -> timeout handle
    this._bound = null; // bound voip handlers, for detach()
  }

  clog(event, extra = '') {
    console.log(`[calls] user=${this.label} slot=${this.slot} event=${event}${extra ? ` ${extra}` : ''}`);
  }

  serialize() {
    let status;
    if (nodeMajor() < MIN_NODE_MAJOR) status = 'unsupported';
    else if (!this.settings().callsEnabled) status = 'disabled';
    else if (this.isConnected()) status = 'connected';
    else if (this.client) status = 'connecting';
    else status = 'unpaired';
    return {
      status,
      // Calls share the agent's single pairing now — there is never a
      // separate calls pairing code.
      pairingCode: null,
      number: this.agentNumber() || '',
      lastError: this.lastError,
      nodeOk: nodeMajor() >= MIN_NODE_MAJOR,
    };
  }

  isAnswering() {
    return !!this.settings().callsEnabled && !!this.client && this.isConnected();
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

  /**
   * Attach to the agent's shared zapo client and consume its VoIP
   * events. Idempotent per client object — the agent calls this every
   * time it (re)builds its client, and on every reconnect the same
   * client is re-attached without double-wiring.
   */
  attach(client) {
    if (!client || this.client === client) return;
    this.detach();
    this.client = client;
    const onIncoming = (call) => this.onIncomingCall(call);
    const onAudio = ({ call, pcm }) => {
      const session = this.sessions.get(call.callId);
      if (session) session.handleInboundPcm(pcm);
    };
    const onEnded = (call) => this.onCallEnded(call);
    const onError = (err) => {
      this.lastError = clogReason(err);
      this.log(`[calls] voip error: ${clogReason(err)}`);
      this.clog('voip_error', `detail=${clogReason(err)}`);
    };
    this._bound = { onIncoming, onAudio, onEnded, onError };
    client.on('voip_call_incoming', onIncoming);
    client.on('voip_call_inbound_audio', onAudio);
    client.on('voip_call_ended', onEnded);
    client.on('voip_call_error', onError);
    this.clog('attached');
  }

  detach() {
    if (this.client && this._bound) {
      try {
        this.client.off('voip_call_incoming', this._bound.onIncoming);
        this.client.off('voip_call_inbound_audio', this._bound.onAudio);
        this.client.off('voip_call_ended', this._bound.onEnded);
        this.client.off('voip_call_error', this._bound.onError);
      } catch { /* ignore */ }
    }
    this._bound = null;
    this.client = null;
    for (const t of this.pendingAccepts.values()) clearTimeout(t);
    this.pendingAccepts.clear();
    for (const session of this.sessions.values()) {
      const entry = session.dispose('(engine detaching)');
      if (entry) this.appendCallLog(entry);
    }
    this.sessions.clear();
  }

  // Runner compat: stopping the engine = detach from the shared client.
  // The client itself belongs to the agent and is NOT touched here.
  async stop() {
    this.detach();
    this.clog('closed', 'action=stopped');
  }

  onIncomingCall(call) {
    const ids = callerIdentity(call);
    const caller = ids[0]?.value || '';
    this.log(`[calls] incoming call from=${caller || '?'} group=${!!call.isGroupCall} id=${call.callId}`);
    const s = this.settings();
    if (!s.callsEnabled) {
      // Answering OFF. The chat setting "Reject calls" still applies
      // (the old Baileys device declined the call in this case); with it
      // off, the call is simply left ringing on the user's phone.
      if (this.rejectCalls()) {
        try { void this.client?.voip.rejectCall(call.callId); } catch { /* best effort */ }
        this.onRejected(caller);
        this.log(`CALL REJECTED from=${caller || 'unknown'} id=${call.callId}`);
        this.clog('rejected', `from=${caller || 'unknown'}`);
      } else {
        this.log('[calls] call answering is OFF — leaving the call to ring');
      }
      return;
    }
    if (!this.client || !this.isConnected()) {
      this.log('[calls] call answering is ON but the agent is not connected — leaving the call to ring');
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
}
