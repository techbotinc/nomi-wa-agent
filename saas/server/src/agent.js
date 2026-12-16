// Ek user ka WhatsApp agent instance (Baileys linked-device).
// Single-tenant wale agent ka sara behaviour yahan per-instance hai:
// 2-minute rule, on-behalf jawab (sirf numaindagi), tasveer/voice samajhna,
// allowlist + LID pehchan, owner commands, call reject + log.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  getContentType,
  Browsers,
  bytesToCrockford,
  derivePairingCodeKey,
  aesEncryptCTR,
  getPlatformId,
  jidEncode,
  S_WHATSAPP_NET,
} from '@whiskeysockets/baileys';
import { getReply, transcribeVoiceNote, describeImage, summarizeText, aiMode } from './ai.js';

export const FALLBACK_VERSION = [2, 3000, 1056491763];
const digits = (jid = '') => String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
// Short, single-line reason text for console lifecycle logs (see clog()).
const clogReason = (e) => String((e && e.message) || e || 'unknown').replace(/[\r\n]+/g, ' ').slice(0, 120);

export function normalizeNumber(v) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (!d) return '';
  const cc = '92';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = cc + d.slice(1);
  else if (!d.startsWith(cc) && d.length <= 10) d = cc + d;
  return d;
}
export const parseNumberList = (v) => {
  const raw = Array.isArray(v) ? v.join('\n') : String(v ?? '');
  const out = raw.split(/[,;\n\r]+/).map((s) => normalizeNumber(s)).filter((d) => d.length >= 7);
  return [...new Set(out)];
};

function senderDigits(msg, lidMap) {
  const key = msg?.key || {};
  const jid = key.remoteJid || '';
  const d = (v) => String(v ?? '').replace(/\D/g, '');
  if (jid.endsWith('@g.us')) {
    if (key.participantPn) return d(key.participantPn);
    const p = key.participant || '';
    if (p.endsWith('@lid')) return lidMap.get(d(p)) || d(p);
    return d(p) || d(jid);
  }
  if (jid.endsWith('@lid')) {
    if (key.senderPn) return d(key.senderPn);
    return lidMap.get(d(jid)) || d(jid);
  }
  return d(jid);
}

function extractText(msg) {
  const m = msg.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

// ---------------------------------------------------------------------------
// Ack-gated pairing codes.
//
// Baileys 6.7.24's sock.requestPairingCode() generates the code locally and
// sends the link_code_companion_reg/companion_hello IQ with sendNode()
// (fire-and-forget): the IQ result is never awaited. When WhatsApp rejects
// companion_hello (e.g. 429 rate-overlimit after heavy pairing activity),
// Baileys still returns the code, the dashboard displays it, and the phone
// rejects it with "Couldn't link device" — nothing ever reaches the server.
//
// The socket DOES expose query(), which waits for the IQ response by id and
// throws (assertNodeErrorFree) on an <error> result. So we replicate
// Baileys' companion_hello node exactly (same fields, same wrapped
// ephemeral key derivation, using Baileys' own exported helpers) but send
// it through sock.query(): the code is returned ONLY after WhatsApp acks
// the IQ. A rejection throws here, before anything is displayed.
export async function requestAckedPairingCode(sock, authState, phoneNumber) {
  if (!sock || typeof sock.query !== 'function') throw new Error('socket query unavailable');
  const creds = authState?.creds;
  if (!creds?.noiseKey?.public || !creds?.pairingEphemeralKeyPair?.public) {
    throw new Error('pairing credentials unavailable');
  }
  const pairingCode = bytesToCrockford(randomBytes(5));
  creds.pairingCode = pairingCode;
  creds.me = { id: jidEncode(phoneNumber, 's.whatsapp.net'), name: '~' };
  sock.ev?.emit?.('creds.update', creds);
  const salt = randomBytes(32);
  const randomIv = randomBytes(16);
  const key = await derivePairingCodeKey(pairingCode, salt);
  const wrapped = Buffer.concat([
    salt,
    randomIv,
    aesEncryptCTR(creds.pairingEphemeralKeyPair.public, key, randomIv),
  ]);
  // Both call sites connect with Browsers.ubuntu('Chrome').
  const browser = Browsers.ubuntu('Chrome');
  await sock.query({
    tag: 'iq',
    attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'md' },
    content: [{
      tag: 'link_code_companion_reg',
      attrs: {
        jid: creds.me.id,
        stage: 'companion_hello',
        should_show_push_notification: 'true',
      },
      content: [
        { tag: 'link_code_pairing_wrapped_companion_ephemeral_pub', attrs: {}, content: wrapped },
        { tag: 'companion_server_auth_key_pub', attrs: {}, content: creds.noiseKey.public },
        { tag: 'companion_platform_id', attrs: {}, content: getPlatformId(browser[1]) },
        { tag: 'companion_platform_display', attrs: {}, content: `${browser[1]} (${browser[0]})` },
        { tag: 'link_code_pairing_nonce', attrs: {}, content: '0' },
      ],
    }],
  }, 20000);
  return pairingCode;
}

// Console-safe failure reason, e.g.
// companion_hello_iq_failed_(429:_rate-overlimit). Never contains the code.
export function pairingFailReason(e) {
  const code = Number(e?.data ?? e?.output?.statusCode ?? e?.statusCode) || null;
  const text = String(e?.message || e || 'unknown')
    .replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'unknown';
  return code ? `companion_hello_iq_failed_(${code}:_${text})` : `companion_hello_iq_failed_(${text})`;
}

export const PAIRING_CODE_ROTATE_MS = 90000;
// Backoff ladder after consecutive companion_hello failures; the 6th
// consecutive failure enters the long cooldown instead.
export const PAIRING_CODE_BACKOFF_MS = [30000, 60000, 120000, 240000, 300000];
export const PAIRING_CODE_COOLDOWN_MS = 15 * 60 * 1000;

// Single-flight + backoff state for pairing-code requests. Lives on the
// agent instance / wa-login session so it survives socket closes and
// pairing-cycle restarts (a fresh socket must not reset the rate-limit
// backoff — that is exactly how the limit was sustained before).
export class PairingCodeGate {
  constructor() {
    this.inFlight = false;
    this.failures = 0;
    this.nextAttemptAt = 0;
    this.timer = null;
  }
  blockedForMs(now = Date.now()) { return Math.max(0, this.nextAttemptAt - now); }
  succeed() { this.failures = 0; this.nextAttemptAt = 0; }
  // Returns { delayMs, cooldown } for the retry schedule.
  fail(now = Date.now()) {
    this.failures++;
    if (this.failures >= 6) {
      this.nextAttemptAt = now + PAIRING_CODE_COOLDOWN_MS;
      return { delayMs: PAIRING_CODE_COOLDOWN_MS, cooldown: true };
    }
    const delayMs = PAIRING_CODE_BACKOFF_MS[Math.min(this.failures - 1, PAIRING_CODE_BACKOFF_MS.length - 1)];
    this.nextAttemptAt = now + delayMs;
    return { delayMs, cooldown: false };
  }
  clearTimer() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
  reset() { this.clearTimer(); this.failures = 0; this.nextAttemptAt = 0; }
}

const LOG_LIMIT = 200;

export class AgentInstance {
  constructor({ userId, dir, settings, secrets, slot = 1, label = null }) {
    this.userId = userId;
    this.slot = slot || 1;
    // Console-log identity (email / waNumber / id) — set by the runner,
    // which owns the user records. Identifiers only, per clog() rules.
    this.label = label || userId;
    this.startReason = null; // runner / restart() / repair() set this before start()
    this.dir = dir; // data/users/<id>/agent/
    this.authDir = path.join(dir, 'auth_info');
    this.settings = settings; // {pairingNumber, allowlist, agentInstructions, geminiModel, autoReplyDelaySeconds, rejectCalls, replyGroups}
    // v2 defaults — purane records par bhi lagu ho jate hain
    const s = this.settings;
    if (s.numbersMode !== 'all') s.numbersMode = 'specific';
    if (!Array.isArray(s.blockedNumbers)) s.blockedNumbers = [];
    if (s.workingHoursEnabled === undefined) s.workingHoursEnabled = false;
    if (!s.workingHoursFrom) s.workingHoursFrom = '22:00';
    if (!s.workingHoursTo) s.workingHoursTo = '08:00';
    if (!s.replyLanguage) s.replyLanguage = 'english';
    if (!s.profiles || typeof s.profiles !== 'object') s.profiles = { office: s.agentInstructions || '', personal: '', night: '' };
    if (!s.activeProfile || s.profiles[s.activeProfile] === undefined) s.activeProfile = 'office';
    if (!Array.isArray(s.keywordRules)) s.keywordRules = [];
    // v3 defaults
    if (s.firstGreetingEnabled === undefined) s.firstGreetingEnabled = false;
    if (typeof s.firstGreetingText !== 'string') s.firstGreetingText = '';
    if (!Array.isArray(s.faqs)) s.faqs = [];
    if (s.lowConfidenceMode === undefined) s.lowConfidenceMode = false;
    // WhatsApp Calls (experimental, callengine.js) — default OFF. Delay is
    // how long the phone rings before the AI answers; max is the hard cap
    // on one answered call. Clamped here so stored records are always sane.
    if (s.callsEnabled === undefined) s.callsEnabled = false;
    { const n = parseInt(s.callAnswerDelaySeconds, 10); s.callAnswerDelaySeconds = Number.isNaN(n) ? 10 : Math.min(120, Math.max(0, n)); }
    { const n = parseInt(s.callMaxSeconds, 10); s.callMaxSeconds = Number.isNaN(n) ? 120 : Math.min(600, Math.max(30, n)); }
    this.cfg = {
      geminiKey: secrets.geminiApiKey || '',
      openaiKey: secrets.openaiApiKey || '',
      model: settings.geminiModel || 'gemini-3.5-flash-lite',
      instructions: s.profiles[s.activeProfile] || s.agentInstructions || '',
      language: s.replyLanguage,
      lowConfidence: !!s.lowConfidenceMode,
    };
    this.status = 'stopped'; // stopped|starting|awaiting_pairing|connected|error|logged_out
    this.number = '';
    this.pairingCode = null;
    this.pairingCodeAt = 0; // jab maujooda code issue hua — rotation ke liye
    this.qrDataUrl = null; // QR image (data URL) — code ke sath dashboard me dikhta hai
    this.paused = false;
    this.counters = { messagesReceived: 0, repliesSent: 0, callsRejected: 0 };
    this.startedAt = null;
    this.logs = [];
    this.sock = null;
    this.stopped = true;
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    this.codeRequested = false; // mirror of pairingGate.inFlight (harness/legacy reads)
    this.pairingGate = new PairingCodeGate();
    this.pairingAuthState = null; // authState of the current socket
    this.pairingSocketReady = false; // QR seen on current socket, not yet closed
    // WA version rotation (see connect() + the close handler): candidates
    // are [FALLBACK_VERSION, fetched latest]. versionIndex picks the
    // candidate for the next connect(); versionTried holds the versions
    // already tried since the last successful open.
    this.fetchedVersion = null; // null = not fetched successfully yet
    this.versionIndex = 0;
    this.versionTried = new Set();
    this.pending = new Map();
    this.greeted = new Set();
    this.lidMap = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'lidmap.json'), 'utf8'));
      for (const [k, v] of Object.entries(raw)) this.lidMap.set(k, v);
    } catch { /* naya user */ }
    // v2 data: daily stats, conversations (inbox), activity feed
    this.v2 = { daily: {}, convos: {}, activity: [], lastConnectedAt: 0, greeted: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'v2.json'), 'utf8'));
      if (raw && typeof raw === 'object') this.v2 = { daily: raw.daily || {}, convos: raw.convos || {}, activity: raw.activity || [], lastConnectedAt: raw.lastConnectedAt || 0, greeted: raw.greeted || [] };
    } catch { /* naya user */ }
    // Greeted JIDs persist in v2 so the first-time greeting fires only once
    // per contact, even across restarts. (Declared earlier as an empty Set.)
    this.greeted = new Set(this.v2.greeted || []);
    // Optional callback set by the runner: fired when a conversation is
    // marked important (keyword flag or low-confidence hold) — used for push.
    this.onImportant = null;
    // Optional callback set by the runner: fired with the connected number
    // every time the connection opens — used to backfill user.waNumber.
    this.onConnected = null;
    // Optional callbacks set by the runner (SaaS credit system):
    // creditGate() returns true when the owner may send another automated
    // reply; creditCharge() is called after each successful automated reply.
    // Both stay null outside the SaaS runner (no gating, no charging).
    this.creditGate = null;
    this.creditCharge = null;
    // Optional callback set by the runner: returns true while the user's
    // call engine (callengine.js) is enabled AND connected. While it is,
    // this Baileys device must NOT reject incoming calls — rejecting here
    // would kill the call before the call engine's answer delay elapses
    // (the exact failure the call lab's pre-flight warned about).
    this.callEngineActive = null;
    this.logger = pino({ level: 'silent' });
  }

  log(...a) {
    const line = `${new Date().toISOString()} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
    this.logs.push(line);
    if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT);
    // Deliberately NOT mirrored to the server console: these lines contain
    // customer message text, voice transcripts and pairing codes, which must
    // never land in hosting-platform logs. The owner sees them in his own
    // dashboard log view (this.logs) only.
  }

  // Operator lifecycle logging to the SERVER console (hosting-platform
  // logs). STRICTLY identifiers, statuses and numeric codes — never
  // message content, pairing-code values, login codes, API keys or
  // credential material (the exact things log() above keeps off the
  // console). One greppable line per lifecycle event:
  //   [agent] user=<email|waNumber|id> slot=<n> event=<name> [fields]
  // Without these lines the server booted, printed the aggregate
  // "N saved agent(s) restarting…" and went silent — an agent stuck in
  // "starting" for hours left no trace to diagnose from.
  clog(event, extra = '') {
    console.log(`[agent] user=${this.label} slot=${this.slot} event=${event}${extra ? ` ${extra}` : ''}`);
  }

  // WA client version candidates, best first: the known-good fallback,
  // then the latest version Baileys fetches (future-proofing). WhatsApp
  // has started rejecting some fetched versions with a 405 close BEFORE
  // the socket opens, so the fetched version must never be the only
  // option — the close handler rotates between candidates on a 405.
  versionCandidates() {
    const list = [FALLBACK_VERSION];
    const f = this.fetchedVersion;
    if (Array.isArray(f) && f.join('.') !== FALLBACK_VERSION.join('.')) list.push(f);
    return list;
  }

  // The WA client version this instance is currently connecting with
  // (the candidate versionIndex points at — after a successful open
  // that is the version that worked, since it stays pinned). Used by
  // the admin overview's system card.
  waVersion() {
    const c = this.versionCandidates();
    return c[Math.min(this.versionIndex, c.length - 1)].join('.');
  }

  // Reconnect scheduling with the rejection handled — a floating connect()
  // promise rejection must not surface as an unhandled rejection.
  scheduleReconnect(ms) {
    setTimeout(() => {
      this.connect().catch((e) => {
        this.log('Reconnect error:', e.message);
        this.status = 'error';
        this.clog('failed', `reason=reconnect_error detail=${clogReason(e)}`);
      });
    }, ms);
  }


  // Retry timer for pairing-code backoff. Fires when the gate opens; if
  // the pairing cycle died meanwhile (pairing_failed -> status error),
  // reconnect so a fresh QR cycle can request the code. Never resurrects
  // a stopped/logged-out/connected agent.
  schedulePairingCodeRetry(delayMs) {
    this.pairingGate.clearTimer();
    this.pairingGate.timer = setTimeout(() => {
      this.pairingGate.timer = null;
      if (this.stopped || this.status === 'connected' || this.status === 'logged_out' || this.status === 'stopped') return;
      if (this.status === 'error') {
        this.freshRetries = 0;
        this.reconnectAttempts = 0;
        this.status = 'awaiting_pairing';
        this.scheduleReconnect(0);
        return;
      }
      if (this.sock && this.pairingSocketReady && this.pairingAuthState) {
        this.maybeRequestPairingCode(this.sock, this.pairingAuthState).catch(() => {});
      }
      // Socket mid-cycle-restart: the next QR event re-checks the gate.
    }, Math.max(0, delayMs));
    if (this.pairingGate.timer.unref) this.pairingGate.timer.unref();
  }

  // Request a pairing code ONLY if one is needed (none displayed, or the
  // displayed acked code is near expiry), the gate is open, and no other
  // request is in flight. The code reaches the dashboard payload only
  // after WhatsApp acks companion_hello (requestAckedPairingCode). On
  // rejection the displayed code is cleared and the gate backs off.
  async maybeRequestPairingCode(sock, authState) {
    if (this.stopped || this.sock !== sock || authState.creds.registered) return;
    if (!this.settings.pairingNumber) return;
    const gate = this.pairingGate;
    if (gate.inFlight) return;
    const blocked = gate.blockedForMs();
    if (blocked > 0) { this.schedulePairingCodeRetry(blocked); return; }
    const codeStale = !this.pairingCode || (Date.now() - this.pairingCodeAt >= PAIRING_CODE_ROTATE_MS);
    if (!codeStale) return;
    gate.inFlight = true;
    this.codeRequested = true;
    try {
      const code = await requestAckedPairingCode(sock, authState, this.settings.pairingNumber);
      // Socket died / pairing completed while awaiting the ack: the code
      // belongs to a dead cycle — never display it.
      if (this.sock === sock && !authState.creds.registered && !this.stopped) {
        gate.succeed();
        this.pairingCode = code;
        this.pairingCodeAt = Date.now();
        // Console + dashboard log get the EVENT only — never the value.
        this.clog('pairing', 'via=code');
        this.log('Pairing code ready — shown on the dashboard; enter it in WhatsApp > Linked Devices > Link with phone number');
      }
    } catch (e) {
      // Rejected (429 etc.) or socket died mid-request: clear any
      // displayed code (a new request supersedes it anyway) and back
      // off instead of hammering companion_hello every QR rotation.
      this.pairingCode = null;
      this.pairingCodeAt = 0;
      const { delayMs, cooldown } = gate.fail();
      this.clog('pairing', `via=code_failed reason=${pairingFailReason(e)}`);
      if (cooldown) this.clog('pairing', 'via=code_cooldown');
      this.log('Pairing code request failed — will retry after a pause (WhatsApp may be rate-limiting pairing)');
      if (!this.stopped) this.schedulePairingCodeRetry(delayMs);
    } finally {
      gate.inFlight = false;
      this.codeRequested = false;
    }
  }

  learnLid(lidDigits, pnDigits) {
    if (!lidDigits || !pnDigits || lidDigits === pnDigits) return;
    if (this.lidMap.get(lidDigits) === pnDigits) return;
    this.lidMap.set(lidDigits, pnDigits);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, 'lidmap.json'), JSON.stringify(Object.fromEntries(this.lidMap), null, 1));
    } catch { /* ignore */ }
  }

  serialize() {
    return {
      status: this.status,
      number: this.number,
      pairingCode: this.pairingCode,
      qr: this.qrDataUrl,
      aiMode: aiMode(this.cfg),
      paused: this.paused,
      counters: this.counters,
      uptimeSeconds: this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0,
      settings: {
        pairingNumber: this.settings.pairingNumber,
        allowlist: this.settings.allowlist,
        agentInstructions: this.settings.agentInstructions,
        geminiModel: this.settings.geminiModel,
        autoReplyDelaySeconds: this.settings.autoReplyDelaySeconds,
        rejectCalls: this.settings.rejectCalls,
        replyGroups: this.settings.replyGroups,
        hasGeminiKey: !!this.cfg.geminiKey,
        numbersMode: this.settings.numbersMode,
        blockedNumbers: this.settings.blockedNumbers,
        workingHoursEnabled: this.settings.workingHoursEnabled,
        workingHoursFrom: this.settings.workingHoursFrom,
        workingHoursTo: this.settings.workingHoursTo,
        replyLanguage: this.settings.replyLanguage,
        profiles: this.settings.profiles,
        activeProfile: this.settings.activeProfile,
        keywordRules: this.settings.keywordRules,
        firstGreetingEnabled: this.settings.firstGreetingEnabled,
        firstGreetingText: this.settings.firstGreetingText,
        faqs: this.settings.faqs,
        lowConfidenceMode: this.settings.lowConfidenceMode,
        callsEnabled: this.settings.callsEnabled,
        callAnswerDelaySeconds: this.settings.callAnswerDelaySeconds,
        callMaxSeconds: this.settings.callMaxSeconds,
      },
      session: { connected: this.status === 'connected', lastConnectedAt: this.v2.lastConnectedAt || 0 },
      unreadTotal: Object.values(this.v2.convos).reduce((n, c) => n + (c.unread || 0), 0),
      stats: this.statsSummary(),
      activity: this.v2.activity.slice(0, 15),
    };
  }

  statsSummary() {
    const last7 = [...Array(7)].map((_, i) => {
      const d = new Date(Date.now() - (6 - i) * 86400000);
      const k = this.dayKey(d);
      const v = this.v2.daily[k] || { received: 0, replies: 0 };
      return { date: k, received: v.received || 0, replies: v.replies || 0 };
    });
    const todayV = this.v2.daily[this.dayKey()] || { received: 0, replies: 0, calls: 0, needsReply: 0 };
    const hourAgg = {};
    for (const v of Object.values(this.v2.daily)) for (const [h, c] of Object.entries(v.hours || {})) hourAgg[h] = (hourAgg[h] || 0) + c;
    let bh = null, best = -1;
    for (const [h, c] of Object.entries(hourAgg)) if (c > best) { best = c; bh = parseInt(h, 10); }
    const fmtH = (h) => { const hh = ((h + 11) % 12) + 1; return `${hh} ${h < 12 || h === 24 ? 'AM' : 'PM'}`; };
    return {
      today: { received: todayV.received || 0, replies: todayV.replies || 0, calls: todayV.calls || 0, needsReply: todayV.needsReply || 0 },
      last7,
      busiest: bh === null ? null : `${fmtH(bh)}–${fmtH((bh + 2) % 24)}`,
    };
  }

  // ---------- v2 helpers ----------
  saveV2() {
    try { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(path.join(this.dir, 'v2.json'), JSON.stringify(this.v2)); } catch { /* ignore */ }
  }
  dayKey(d = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  }
  hourNow() {
    return parseInt(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', hour12: false }).format(new Date()), 10) % 24;
  }
  bumpDaily(kind) {
    const k = this.dayKey();
    const d = this.v2.daily[k] || (this.v2.daily[k] = { received: 0, replies: 0, calls: 0, needsReply: 0, hours: {} });
    if (kind === 'received') { d.received++; const h = this.hourNow(); d.hours[h] = (d.hours[h] || 0) + 1; }
    if (kind === 'replies') d.replies++;
    if (kind === 'calls') d.calls++;
    if (kind === 'needsReply') d.needsReply = (d.needsReply || 0) + 1;
    this.saveV2();
  }
  pushActivity(text) {
    this.v2.activity.unshift({ at: Date.now(), text });
    if (this.v2.activity.length > 60) this.v2.activity.length = 60;
    this.saveV2();
  }
  convoOf(jid, number, name) {
    let c = this.v2.convos[jid];
    if (!c) c = this.v2.convos[jid] = { jid, number, name: name || '', lastText: '', lastAt: 0, unread: 0, important: false, messages: [], lastKind: 'text', note: '', tags: [], pinned: false, reminderAt: 0, needsReply: false };
    if (name) c.name = name;
    return c;
  }
  recordIncoming(jid, number, name, label, kind = 'text') {
    const c = this.convoOf(jid, number, name);
    c.lastText = label; c.lastAt = Date.now(); c.unread++;
    c.lastKind = kind;
    c.messages.push({ dir: 'in', text: label, at: Date.now(), kind });
    if (c.messages.length > 30) c.messages.splice(0, c.messages.length - 30);
    this.bumpDaily('received');
    this.pushActivity(`Message from ${name || number}`);
    this.saveV2();
  }
  recordOutgoing(jid, text) {
    const c = this.v2.convos[jid];
    if (c) { c.messages.push({ dir: 'out', text, at: Date.now(), kind: 'text' }); if (c.messages.length > 30) c.messages.splice(0, c.messages.length - 30); c.lastText = text; c.lastAt = Date.now(); c.needsReply = false; }
    this.bumpDaily('replies');
    this.pushActivity(`Agent replied to ${c?.name || digits(jid)}`);
    this.saveV2();
  }
  // After a voice note is transcribed, replace the "[Voice note]" placeholder
  // in the thread with the transcript (+ 1-line summary for long notes).
  attachVoiceResult(jid, transcript, summary) {
    const c = this.v2.convos[jid];
    if (!c) return;
    for (let i = c.messages.length - 1; i >= 0; i--) {
      if (c.messages[i].dir === 'in' && c.messages[i].kind === 'voice') {
        c.messages[i].text = String(transcript).slice(0, 2000);
        if (summary) c.messages[i].summary = summary;
        break;
      }
    }
    c.lastText = String(transcript).slice(0, 120);
    this.saveV2();
  }
  listConversations() {
    return Object.values(this.v2.convos)
      .sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || (b.lastAt - a.lastAt))
      .map((c) => {
        const last = c.messages[c.messages.length - 1];
        return {
          jid: c.jid, number: c.number, name: c.name, lastText: c.lastText, lastAt: c.lastAt,
          unread: c.unread, important: !!c.important, chats: c.messages.length,
          lastDir: last ? last.dir : null, lastKind: c.lastKind || (last ? last.kind : null) || 'text',
          note: c.note || '', tags: c.tags || [], pinned: !!c.pinned,
          reminderAt: c.reminderAt || 0, needsReply: !!c.needsReply,
        };
      });
  }
  conversationDetail(jid) {
    const c = this.v2.convos[jid];
    if (!c) return null;
    return { jid: c.jid, number: c.number, name: c.name, messages: c.messages, note: c.note || '', tags: c.tags || [], pinned: !!c.pinned, reminderAt: c.reminderAt || 0, important: !!c.important, needsReply: !!c.needsReply };
  }
  markSeen(jid) { const c = this.v2.convos[jid]; if (c) { c.unread = 0; c.needsReply = false; this.saveV2(); } }
  setConvoMeta(jid, patch) {
    const c = this.v2.convos[jid];
    if (!c) return false;
    if (patch.note !== undefined) c.note = String(patch.note).slice(0, 2000);
    if (patch.tags !== undefined && Array.isArray(patch.tags)) c.tags = patch.tags.map((t) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 10);
    if (patch.pinned !== undefined) c.pinned = !!patch.pinned;
    if (patch.reminderAt !== undefined) {
      c.reminderAt = patch.reminderAt ? Number(patch.reminderAt) || 0 : 0;
      if (c.reminderAt) this.pushActivity(`Reminder set for ${c.name || c.number}`);
    }
    this.saveV2();
    return true;
  }
  searchConversations(q) {
    const needle = String(q || '').trim().toLowerCase();
    if (!needle) return [];
    const out = [];
    for (const c of Object.values(this.v2.convos)) {
      const meta = [c.name, c.number, c.note || '', ...(c.tags || [])].join(' ').toLowerCase();
      let snippet = '';
      if (!meta.includes(needle)) {
        const hit = [...c.messages].reverse().find((m) => String(m.text || '').toLowerCase().includes(needle));
        if (!hit) continue;
        const t = String(hit.text);
        const i = t.toLowerCase().indexOf(needle);
        snippet = (i > 30 ? '…' : '') + t.slice(Math.max(0, i - 30), i + needle.length + 50);
      }
      out.push({ ...this.listConversations().find((x) => x.jid === c.jid), snippet });
    }
    return out.sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || (b.lastAt - a.lastAt));
  }
  report(range = 'today') {
    const keys = range === 'week'
      ? [...Array(7)].map((_, i) => this.dayKey(new Date(Date.now() - (6 - i) * 86400000)))
      : [this.dayKey()];
    const sum = { received: 0, replies: 0, calls: 0, needsReply: 0 };
    for (const k of keys) {
      const d = this.v2.daily[k];
      if (!d) continue;
      sum.received += d.received || 0; sum.replies += d.replies || 0; sum.calls += d.calls || 0; sum.needsReply += d.needsReply || 0;
    }
    const topContacts = Object.values(this.v2.convos)
      .map((c) => ({ name: c.name || '', number: c.number, count: c.messages.filter((m) => m.dir === 'in').length }))
      .filter((c) => c.count > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
    const pendingCount = Object.values(this.v2.convos)
      .filter((c) => { const last = c.messages[c.messages.length - 1]; return last && last.dir === 'in'; }).length;
    return { range, ...sum, topContacts, pendingCount };
  }
  usageThisMonth() {
    const prefix = this.dayKey().slice(0, 7); // YYYY-MM
    const out = { received: 0, replies: 0 };
    for (const [k, d] of Object.entries(this.v2.daily)) {
      if (!k.startsWith(prefix)) continue;
      out.received += d.received || 0; out.replies += d.replies || 0;
    }
    return out;
  }
  // FAQ matching: keyword hit (case-insensitive) or a close match on the
  // question text (substring, or >=60% shared words for longer questions).
  matchFaq(text) {
    const t = String(text || '').toLowerCase();
    if (!t) return null;
    for (const f of this.settings.faqs || []) {
      const kws = Array.isArray(f.keywords) ? f.keywords : [];
      if (kws.some((k) => k && t.includes(String(k).toLowerCase()))) return f;
      const q = String(f.q || '').toLowerCase().trim();
      if (q && (t.includes(q) || (t.length >= 8 && q.includes(t)))) return f;
      if (q) {
        const qw = q.split(/\W+/).filter((w) => w.length > 2);
        if (qw.length >= 3) {
          const hit = qw.filter((w) => t.includes(w)).length;
          if (hit / qw.length >= 0.6) return f;
        }
      }
    }
    return null;
  }
  notifyImportant(jid) {
    try { if (typeof this.onImportant === 'function') this.onImportant(jid, this.v2.convos[jid]); } catch { /* push is best-effort */ }
  }
  withinWorkingHours() {
    if (!this.settings.workingHoursEnabled) return true;
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
    const now = parseInt(parts.find((x) => x.type === 'hour').value, 10) % 24 * 60 + parseInt(parts.find((x) => x.type === 'minute').value, 10);
    const [fh, fm] = String(this.settings.workingHoursFrom).split(':').map(Number);
    const [th, tm] = String(this.settings.workingHoursTo).split(':').map(Number);
    const from = fh * 60 + (fm || 0), to = th * 60 + (tm || 0);
    return from <= to ? (now >= from && now < to) : (now >= from || now < to);
  }
  async testReply(message) {
    const msg = String(message || '');
    const faq = this.matchFaq(msg);
    if (faq && faq.a) return faq.a;
    return getReply(this.cfg, msg, { onBehalf: true, firstContact: true });
  }

  updateSettings(patch, secretsPatch = {}) {
    const s = this.settings;
    if (patch.allowlist !== undefined) s.allowlist = parseNumberList(patch.allowlist);
    if (patch.agentInstructions !== undefined) {
      s.agentInstructions = String(patch.agentInstructions);
      this.cfg.instructions = s.agentInstructions;
    }
    if (patch.geminiModel) {
      s.geminiModel = String(patch.geminiModel).trim();
      this.cfg.model = s.geminiModel;
    }
    if (patch.autoReplyDelaySeconds !== undefined) {
      const n = parseInt(patch.autoReplyDelaySeconds, 10);
      // Minimum 0 (0 = foran jawab), upper limit koi nahi — owner jitna
      // chahe rakh sakta hai. Garbage value par purani value barqarar.
      if (!Number.isNaN(n)) s.autoReplyDelaySeconds = Math.max(0, n);
    }
    if (patch.rejectCalls !== undefined) s.rejectCalls = !!patch.rejectCalls;
    if (patch.replyGroups !== undefined) s.replyGroups = !!patch.replyGroups;
    if (secretsPatch.geminiApiKey) this.cfg.geminiKey = secretsPatch.geminiApiKey;
    if (secretsPatch.openaiApiKey !== undefined) this.cfg.openaiKey = secretsPatch.openaiApiKey;
    if (patch.numbersMode !== undefined) s.numbersMode = patch.numbersMode === 'all' ? 'all' : 'specific';
    if (patch.blockedNumbers !== undefined) s.blockedNumbers = parseNumberList(patch.blockedNumbers);
    if (patch.workingHoursEnabled !== undefined) s.workingHoursEnabled = !!patch.workingHoursEnabled;
    if (patch.workingHoursFrom) s.workingHoursFrom = String(patch.workingHoursFrom);
    if (patch.workingHoursTo) s.workingHoursTo = String(patch.workingHoursTo);
    if (patch.replyLanguage) { s.replyLanguage = String(patch.replyLanguage); this.cfg.language = s.replyLanguage; }
    if (patch.profiles && typeof patch.profiles === 'object') s.profiles = { office: String(patch.profiles.office || ''), personal: String(patch.profiles.personal || ''), night: String(patch.profiles.night || '') };
    if (patch.activeProfile && s.profiles[patch.activeProfile] !== undefined) s.activeProfile = patch.activeProfile;
    if (patch.keywordRules !== undefined && Array.isArray(patch.keywordRules)) s.keywordRules = patch.keywordRules.filter((r) => r && r.keyword).map((r) => ({ keyword: String(r.keyword).slice(0, 60), action: r.action === 'flag' ? 'flag' : 'reply', reply: String(r.reply || '').slice(0, 500) }));
    if (patch.firstGreetingEnabled !== undefined) s.firstGreetingEnabled = !!patch.firstGreetingEnabled;
    if (patch.firstGreetingText !== undefined) s.firstGreetingText = String(patch.firstGreetingText).slice(0, 500);
    if (patch.lowConfidenceMode !== undefined) { s.lowConfidenceMode = !!patch.lowConfidenceMode; this.cfg.lowConfidence = s.lowConfidenceMode; }
    if (patch.faqs !== undefined && Array.isArray(patch.faqs)) s.faqs = patch.faqs.filter((f) => f && (f.q || f.a)).map((f) => ({
      q: String(f.q || '').slice(0, 200),
      a: String(f.a || '').slice(0, 1000),
      keywords: (Array.isArray(f.keywords) ? f.keywords : String(f.keywords || '').split(',')).map((k) => String(k).trim().slice(0, 40)).filter(Boolean).slice(0, 8),
    })).slice(0, 50);
    if (patch.callsEnabled !== undefined) s.callsEnabled = !!patch.callsEnabled;
    if (patch.callAnswerDelaySeconds !== undefined) {
      const n = parseInt(patch.callAnswerDelaySeconds, 10);
      if (!Number.isNaN(n)) s.callAnswerDelaySeconds = Math.min(120, Math.max(0, n));
    }
    if (patch.callMaxSeconds !== undefined) {
      const n = parseInt(patch.callMaxSeconds, 10);
      if (!Number.isNaN(n)) s.callMaxSeconds = Math.min(600, Math.max(30, n));
    }
    if (patch.agentInstructions !== undefined) s.profiles[s.activeProfile] = s.agentInstructions;
    this.cfg.instructions = s.profiles[s.activeProfile] || s.agentInstructions || '';
    this.log('Settings updated (applied live)');
  }

  setPaused(v) {
    this.paused = !!v;
    this.log(v ? 'Agent PAUSED' : 'Agent RESUMED');
  }

  async start() {
    this.stopped = false;
    this.status = 'starting';
    this.startedAt = Date.now();
    const reason = this.startReason || 'start';
    this.startReason = null;
    this.clog('starting', `reason=${reason}`);
    try {
      await this.connect();
    } catch (e) {
      // A connect() that throws leaves nothing scheduled to retry — the
      // instance would sit in 'starting' forever. Land it in 'error' and
      // leave a console trace (this exact silence hid a stuck agent).
      this.status = 'error';
      this.clog('failed', `reason=start_error detail=${clogReason(e)}`);
      throw e;
    }
  }

  async stop() {
    this.stopped = true;
    for (const jid of [...this.pending.keys()]) this.cancelPending(jid, 'agent is stopping', true);
    try { this.sock?.ev?.removeAllListeners?.(); this.sock?.end?.(undefined); } catch { /* ignore */ }
    this.sock = null;
    this.pairingSocketReady = false;
    this.pairingGate.clearTimer();
    this.status = 'stopped';
    this.pairingCode = null;
    this.pairingCodeAt = 0;
    this.qrDataUrl = null;
    this.log('Agent STOPPED');
    this.clog('closed', 'action=stopped');
  }

  async restart() {
    await this.stop();
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    this.versionTried.clear(); // fresh version-rotation cycle, like the budgets
    this.startReason = 'restart';
    await this.start();
  }

  // Dashboard logout: the WhatsApp session ENDS with the web session
  // (owner's rule). A proper sock.logout() removes the linked device on
  // the phone; the local auth is then wiped so the session cannot
  // silently resurrect — not on reconnect, not on a server restart (the
  // runner persists rec.loggedOut and keeps the instance in this state
  // until the user re-links: pairing login RELINK, repair or restart).
  // A failing sock.logout() (WhatsApp unreachable) must never trap the
  // user: the local wipe still ends the session and logout proceeds.
  async logoutWhatsApp() {
    this.stopped = true; // close handler + pending reconnect timers stand down
    for (const jid of [...this.pending.keys()]) this.cancelPending(jid, 'owner logged out', true);
    const sock = this.sock;
    if (sock) {
      try { if (typeof sock.logout === 'function') await sock.logout(); } catch { /* unreachable WhatsApp — local wipe below still ends it */ }
      try { sock.ev?.removeAllListeners?.(); sock.end?.(undefined); } catch { /* ignore */ }
      this.sock = null;
    }
    try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
    this.status = 'logged_out';
    this.number = '';
    this.pairingCode = null;
    this.pairingCodeAt = 0;
    this.qrDataUrl = null;
    this.pairingSocketReady = false;
    this.pairingGate.clearTimer();
    this.log('Agent disconnected (logout)');
    this.pushActivity('Agent disconnected (logout)');
    this.clog('logout', 'reason=manual');
  }

  // Pairing dobara chahiye ho to auth saaf karke fresh start (dashboard button)
  async repair() {
    await this.stop();
    try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    this.versionTried.clear(); // fresh version-rotation cycle, like the budgets
    this.log('Auth cleared — restarting for fresh pairing');
    this.clog('logout', 'reason=relink_wipe');
    this.startReason = 'relink';
    await this.start();
  }

  cancelPending(jid, reason, silent = false) {
    const q = this.pending.get(jid);
    if (!q) return;
    clearTimeout(q.timer);
    this.pending.delete(jid);
    if (!silent) this.log(`AUTO-REPLY CANCELLED for ${digits(jid)} — ${reason}`);
  }

  enqueue(jid, item) {
    const delay = this.settings.autoReplyDelaySeconds ?? 120;
    let q = this.pending.get(jid);
    if (!q) {
      q = { items: [], createdAt: Date.now(), timer: null };
      q.timer = setTimeout(() => { this.firePending(jid); }, delay * 1000);
      this.pending.set(jid, q);
      this.log(`AUTO-REPLY scheduled for ${digits(jid)} in ${delay}s`);
    }
    q.items.push(item);
  }

  async firePending(jid) {
    const q = this.pending.get(jid);
    if (!q) return;
    this.pending.delete(jid);
    if (this.paused) { this.log(`AUTO-REPLY DROPPED for ${digits(jid)} — agent is paused`); return; }
    try {
      const segments = [];
      for (const item of q.items) {
        if (item.type === 'text') {
          segments.push(item.text);
        } else if (item.type === 'voice') {
          const buf = fs.readFileSync(item.file);
          const transcript = await transcribeVoiceNote(this.cfg, buf);
          // The downloaded voice note is deleted as soon as it has been
          // processed — customers' media must not pile up on the server.
          try { fs.unlinkSync(item.file); } catch { /* ignore */ }
          if (transcript) {
            this.log(`VOICE TRANSCRIPT: ${transcript}`);
            segments.push(`[Voice note] ${transcript}`);
            // Long notes also get a 1-line summary in the inbox thread.
            let summary = null;
            if (transcript.length > 280) {
              summary = await summarizeText(this.cfg, transcript);
              this.log(`VOICE SUMMARY: ${summary}`);
            }
            this.attachVoiceResult(jid, transcript, summary);
          }
          else segments.push('[A voice note was sent but the agent could not transcribe it — the owner will listen to it himself]');
        } else if (item.type === 'image') {
          const buf = fs.readFileSync(item.file);
          const desc = await describeImage(this.cfg, buf, item.mime, item.caption || '');
          // Same retention rule as voice notes: delete right after use.
          try { fs.unlinkSync(item.file); } catch { /* ignore */ }
          if (desc) { this.log(`IMAGE DESC: ${desc.slice(0, 160)}`); segments.push(`[Image description] ${desc}${item.caption ? ` (caption: ${item.caption})` : ''}`); }
          else segments.push('[A photo was sent but the agent could not view it — the owner will see it himself]');
        }
      }
      const combined = segments.join('\n');
      if (!combined.trim()) return;
      // Reply source order (v3): 1) FAQ match, 2) keyword reply rule, 3) AI.
      // Keyword "flag" rules always run, whichever source answers.
      const faq = this.matchFaq(combined);
      const lower = combined.toLowerCase();
      let ruleReply = null;
      for (const r of this.settings.keywordRules || []) {
        if (!lower.includes(String(r.keyword).toLowerCase())) continue;
        if (r.action === 'flag') {
          const c = this.v2.convos[jid];
          if (c) c.important = true;
          this.pushActivity(`Important keyword "${r.keyword}" in a message from ${digits(jid)}`);
          this.notifyImportant(jid);
        } else if (!ruleReply && r.reply) ruleReply = r.reply;
      }
      this.saveV2();
      const firstContact = !this.greeted.has(jid);
      await this.sock.sendPresenceUpdate('composing', jid).catch(() => {});
      let reply = null;
      let source = 'ai';
      if (faq && faq.a) { reply = faq.a; source = 'faq'; }
      else if (ruleReply) { reply = ruleReply; source = 'rule'; }
      else reply = await getReply(this.cfg, `The sender sent these messages:\n${combined}`, { onBehalf: true, firstContact });

      // Low-confidence hold: an AI reply starting with "UNSURE:" is NOT sent.
      // The conversation is marked important + needs-reply so the owner sees
      // it in the inbox; the sender simply gets no reply this time.
      if (source === 'ai' && this.settings.lowConfidenceMode && String(reply).trimStart().startsWith('UNSURE:')) {
        const c = this.v2.convos[jid];
        if (c) { c.important = true; c.needsReply = true; }
        this.bumpDaily('needsReply');
        this.pushActivity(`Needs your reply (agent was unsure) — ${c?.name || digits(jid)}`);
        this.notifyImportant(jid);
        this.log(`LOW-CONFIDENCE HOLD for ${digits(jid)}: ${String(reply).slice(0, 140)}`);
        return;
      }

      // First-time greeting: prepended once per contact (persisted in v2).
      let finalReply = reply;
      if (firstContact && this.settings.firstGreetingEnabled && this.settings.firstGreetingText) {
        finalReply = this.settings.firstGreetingText + '\n\n' + reply;
      }
      // Credit gate: one credit per automated reply (AI / FAQ / keyword
      // rule — this send is the single choke point for all three). With no
      // credits left the reply is held: nothing is sent, and the
      // conversation is flagged so the owner answers it himself.
      if (typeof this.creditGate === 'function' && !this.creditGate()) {
        const c = this.v2.convos[jid];
        if (c) c.needsReply = true;
        this.bumpDaily('needsReply');
        this.pushActivity('Reply held — no credits left');
        this.log(`CREDIT HOLD for ${digits(jid)} — the owner has no credits left`);
        this.saveV2();
        return;
      }
      await this.sock.sendMessage(jid, { text: finalReply });
      if (typeof this.creditCharge === 'function') { try { this.creditCharge(); } catch { /* charging must never break a sent reply */ } }
      this.counters.repliesSent++;
      this.greeted.add(jid);
      this.v2.greeted = [...this.greeted].slice(-500);
      this.recordOutgoing(jid, finalReply);
      this.log(`BEHALF REPLY (${source}) to=${digits(jid)}: ${finalReply.slice(0, 120)}`);
    } catch (e) {
      this.log('Auto-reply error:', e.message);
    }
  }

  async connect() {
    if (this.stopped) return;
    fs.mkdirSync(this.authDir, { recursive: true });
    const { state: authState, saveCreds } = await useMultiFileAuthState(this.authDir);
    // Version candidates: fallback FIRST, fetched latest second (see
    // versionCandidates()). The fetch is retried on later connects until
    // it succeeds once, then cached for the instance's lifetime.
    if (!this.fetchedVersion) {
      try {
        const v = await fetchLatestBaileysVersion();
        if (Array.isArray(v?.version) && v.version.length === 3) this.fetchedVersion = v.version;
      } catch { /* fallback only this time */ }
    }
    const candidates = this.versionCandidates();
    if (this.versionIndex >= candidates.length) this.versionIndex = 0;
    const version = candidates[this.versionIndex];
    this.versionTried.add(version.join('.'));
    let opened = false; // THIS socket only — 405 rotation counts pre-open closes only
    const registered = !!authState.creds.registered;
    this.log(`WA version: ${version.join('.')} | registered: ${registered}`);
    if (!registered) this.status = 'awaiting_pairing';

    const sock = makeWASocket({
      version,
      auth: authState,
      logger: this.logger,
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      syncFullHistory: false,
    });
    this.sock = sock;
    this.pairingAuthState = authState;
    this.pairingSocketReady = false;
    sock.ev.on('creds.update', saveCreds);

    // One console 'pairing' line per socket, not per QR refresh (WhatsApp
    // cycles QRs every ~20s — logging each would flood the host logs).
    let pairingLogged = false;
    sock.ev.on('connection.update', async (u) => {
      const { connection, lastDisconnect, qr } = u;
      if (qr && !authState.creds.registered) {
        if (!pairingLogged) { pairingLogged = true; this.clog('pairing', 'via=qr'); }
        // QR image hamesha taza rakho (har ~20s naya QR ata hai) — dashboard
        // code ke sath QR bhi dikhata hai, user jo asan lage chun le.
        try { this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 264 }); } catch { /* ignore */ }
        // Pairing code SIRF QR event par mango — socket bante hi mangne se
        // server 401 deta tha (seekha hua sabak). Code ACK-GATED hai:
        // WhatsApp companion_hello ka jawab de tab hi dashboard par
        // dikhta hai (pehle Baileys fire-and-forget tha — 429 par mara
        // code dikhta tha aur phone "Couldn't link device" kehta tha).
        // Rotation sirf expiry ke qareeb (90s), rejection par backoff.
        this.pairingSocketReady = true;
        await this.maybeRequestPairingCode(sock, authState);
      }
      if (connection === 'open') {
        opened = true;
        // The version that just worked stays pinned: versionIndex already
        // points at it, and the tried-cycle resets — rotation resumes
        // only if THIS version starts returning 405 before open.
        this.versionTried.clear();
        this.status = 'connected';
        this.number = digits(sock.user?.id || '');
        this.pairingSocketReady = false;
        this.pairingGate.reset();
        this.pairingCode = null;
        this.pairingCodeAt = 0;
        this.qrDataUrl = null;
        this.freshRetries = 0;
        this.reconnectAttempts = 0;
        this.v2.lastConnectedAt = Date.now();
        this.pushActivity('WhatsApp connected');
        this.log(`CONNECTED as ${this.number} | AI mode: ${aiMode(this.cfg)} | allowlist: ${this.settings.allowlist.join(',') || 'open'}`);
        this.clog('connected', `number=${this.number} wa=${version.join('.')}`);
        try { if (typeof this.onConnected === 'function') this.onConnected(this.number); } catch { /* migration hook must never break a connect */ }
      }
      if (connection === 'close') {
        if (this.stopped) return;
        const code = lastDisconnect?.error?.output?.statusCode;
        this.log(`Connection closed (code ${code ?? '?'})`);
        // Live registered state dekho — closure wala 'registered' pairing ke
        // baad purana ho sakta hai; paired auth ko galti se wipe karna tabahi hai.
        const liveRegistered = !!authState.creds.registered;
        // Cycle khatm = code + QR dono mar gaye. Har unregistered close
        // par foran saaf karo (pehle kuch branches — unknown code, terminal
        // pairing_failed — purana code dashboard par chor dete thay, aur
        // QR to kabhi saaf hota hi nahi tha).
        this.pairingSocketReady = false;
        if (!liveRegistered) {
          this.pairingCode = null;
          this.pairingCodeAt = 0;
          this.qrDataUrl = null;
          // pairingGate (backoff/in-flight) jaan-bujh kar reset NAHI
          // hota — naya socket rate-limit backoff ko bypass na kare.
        }
        const waField = code === 405 ? ` wa=${version.join('.')}` : '';
        // --- WA version rotation: 405 before open ---
        // WhatsApp rejects some WA client versions with a 405 close
        // before the socket ever opens (the fetched "latest" version can
        // be the rejected one while the fallback still works). Rotate to
        // the next candidate so the following attempt tries the other
        // version. While an untried candidate remains in this cycle the
        // close is FREE — it must not eat the pairing/reconnect budget,
        // because that version never got a fair chance. Once every
        // candidate has been tried since the last successful open, the
        // normal budget rules below apply unchanged.
        if (code === 405 && !opened) {
          const cands = this.versionCandidates();
          const cycleExhausted = this.versionTried.size >= cands.length;
          if (cands.length > 1) this.versionIndex = (this.versionIndex + 1) % cands.length;
          if (!cycleExhausted) {
            this.pairingCode = null;
            this.status = liveRegistered ? 'starting' : 'awaiting_pairing';
            this.clog('closed', `code=405${waField} action=${liveRegistered ? 'reconnecting' : 'pairing'}`);
            this.scheduleReconnect(liveRegistered ? 2000 : 1500);
            return;
          }
        }
        if (!liveRegistered) {
          // --- Pairing ka intezar: QR expire (408) nakami NAHI hoti ---
          // WhatsApp har ~2 min baad QR ka cycle band karke naya mangta hai;
          // pehle ye close 'failure' gin kar agent 40s me ERROR ho jata tha.
          if (code === 408 || code === 428 || code === 515 || code === DisconnectReason.connectionLost || code === DisconnectReason.timedOut || code === DisconnectReason.connectionClosed || code === DisconnectReason.restartRequired) {
            this.pairingCode = null;
            this.status = 'awaiting_pairing';
            this.clog('closed', `code=${code ?? '?'} action=pairing`);
            this.scheduleReconnect(1500);
            return;
          }
          // --- Asal kharab session (401/403/500): auth saaf karke chand fresh koshishen ---
          if (code === 401 || code === 403 || code === 500 || code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden || code === DisconnectReason.badSession) {
            if (this.freshRetries < 2) {
              this.freshRetries++;
              this.pairingCode = null;
              try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
              this.log('Session was invalid — auth cleared, fresh pairing starting (new code will appear on the dashboard)');
              this.status = 'awaiting_pairing';
              this.clog('closed', `code=${code} action=pairing`);
              this.clog('logout', `reason=session_invalid code=${code}`);
              this.scheduleReconnect(2000);
            } else {
              this.status = 'error';
              this.log('Pairing failed repeatedly — use Restart on the dashboard or set up again. Check the number and code are correct.');
              this.clog('closed', `code=${code} action=failed`);
              this.clog('failed', `reason=pairing_failed code=${code}`);
            }
            return;
          }
          // --- Unknown code: waqti samajh kar kuch dafa reconnect, phir error ---
          this.reconnectAttempts++;
          if (this.reconnectAttempts <= 5) {
            this.status = 'awaiting_pairing';
            this.clog('closed', `code=${code ?? '?'}${waField} action=pairing`);
            this.scheduleReconnect(Math.min(2000 * this.reconnectAttempts, 10000));
          } else {
            this.status = 'error';
            this.log(`Pairing stuck (last close code ${code ?? '?'}) — use Restart on the dashboard.`);
            this.clog('closed', `code=${code ?? '?'}${waField} action=failed`);
            this.clog('failed', `reason=pairing_stuck code=${code ?? '?'}`);
          }
          return;
        }
        // --- Paired hai: aam reconnect (515 restartRequired bhi yahi ata hai) ---
        if (code === DisconnectReason.loggedOut || code === 401) {
          // WhatsApp se logout ho gaya — fresh pairing ki zaroorat hai
          try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
          this.pairingCode = null;
          this.status = 'awaiting_pairing';
          this.clog('closed', `code=${code} action=pairing`);
          this.clog('logout', `reason=whatsapp_logout code=${code}`);
          this.scheduleReconnect(2000);
          return;
        }
        this.status = 'starting';
        this.reconnectAttempts++;
        const wait = Math.min(2000 * this.reconnectAttempts, 12000);
        this.clog('closed', `code=${code ?? '?'}${waField} action=reconnecting`);
        this.scheduleReconnect(wait);
      }
    });

    sock.ev.on('call', async (calls) => {
      for (const c of calls) {
        if (c.status !== 'offer') continue;
        this.log(`CALL EVENT from=${digits(c.from)} id=${c.id} — calls are only logged/rejected, the AI does not answer calls`);
        if (typeof this.callEngineActive === 'function' && this.callEngineActive()) {
          this.log(`CALL LEFT FOR CALL ENGINE id=${c.id} — AI call answering is on, not rejecting here`);
          continue;
        }
        if (this.settings.rejectCalls) {
          try {
            await sock.rejectCall(c.id, c.from);
            this.counters.callsRejected++;
            this.bumpDaily('calls');
            this.pushActivity(`Call rejected from ${digits(c.from)}`);
            this.log(`CALL REJECTED id=${c.id}`);
          } catch (e) {
            this.log('rejectCall failed:', e.message);
          }
        }
      }
    });

    const learnFromContacts = (contacts) => {
      for (const c of contacts || []) {
        if (c.lid && c.jid) this.learnLid(digits(c.lid), digits(c.jid));
        else if (c.id?.endsWith('@lid') && c.jid) this.learnLid(digits(c.id), digits(c.jid));
      }
    };
    sock.ev.on('contacts.upsert', learnFromContacts);
    sock.ev.on('contacts.update', learnFromContacts);
    sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => this.learnLid(digits(lid), digits(jid)));

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const m of messages) {
        if (!m.key?.fromMe) continue;
        // Owner ne khud jawab diya (phone ya kisi linked device se) — us chat
        // ka pending AI jawab cancel. Ek hi chat do addressing modes me aa
        // sakti hai: queue PN jid par bani ho aur owner ka jawab @lid jid par
        // aye (ya ulta) — is liye remoteJid ke sath remoteJidAlt bhi check
        // karo, warna LID chats me cancel miss ho jata tha aur AI phir bhi
        // jawab de deta tha.
        const candidates = [...new Set([m.key.remoteJid, m.key.remoteJidAlt].filter(Boolean))];
        for (const rj of candidates) {
          const q = this.pending.get(rj);
          if (!q) continue;
          const ts = Number(m.messageTimestamp || 0) * 1000;
          // 'notify' = live event (owner abhi likh raha hai) — timestamp
          // missing/odd ho tab bhi cancel. 'append' (history sync) par
          // purani owner messages fresh queue ko cancel na karein, is liye
          // wahan timestamp ka window check rehta hai.
          if (type === 'notify' || ts >= q.createdAt - 5000) {
            this.cancelPending(rj, 'owner replied himself');
          }
        }
      }
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          const jid = msg.key.remoteJid || '';
          if (msg.key.fromMe) continue;
          if (jid === 'status@broadcast') continue;
          if (jid.endsWith('@g.us') && !this.settings.replyGroups) continue;
          if (jid.endsWith('@lid') && msg.key.senderPn) this.learnLid(digits(jid), digits(msg.key.senderPn));
          if (jid.endsWith('@g.us') && msg.key.participant?.endsWith('@lid') && msg.key.participantPn) {
            this.learnLid(digits(msg.key.participant), digits(msg.key.participantPn));
          }
          const fromDigits = senderDigits(msg, this.lidMap);
          const list = this.settings.allowlist;
          const isOwner = this.settings.ownerNumber && fromDigits === this.settings.ownerNumber;
          if (this.settings.blockedNumbers.includes(fromDigits)) {
            this.log(`IGNORED (BLOCKED) from=${fromDigits}`);
            continue;
          }
          const eligible = isOwner || this.settings.numbersMode === 'all' || list.includes(fromDigits);
          if (!eligible) {
            this.log(`IGNORED (not in ALLOWLIST) from=${fromDigits}${msg.pushName ? ` name=${msg.pushName}` : ''}`);
            continue;
          }
          this.counters.messagesReceived++;
          const kind = getContentType(msg.message || {});
          const text = extractText(msg);

          if (text && isOwner) {
            if (text === '!pause') { this.setPaused(true); await sock.sendMessage(jid, { text: 'Agent PAUSED. Send !resume to start again.' }); continue; }
            if (text === '!resume') { this.setPaused(false); await sock.sendMessage(jid, { text: 'Agent RESUMED.' }); continue; }
            if (text === '!status') {
              await sock.sendMessage(jid, { text: `Status: ${this.paused ? 'PAUSED' : 'ACTIVE'} | AI: ${aiMode(this.cfg)} | Allowlist: ${list.length || 'open'} | Delay: ${this.settings.autoReplyDelaySeconds}s` });
              continue;
            }
          }
          if (!isOwner) {
            const label = text || (kind === 'audioMessage' ? '[Voice note]' : kind === 'imageMessage' ? '[Photo]' : `[${kind || 'message'}]`);
            const kindTag = kind === 'audioMessage' ? 'voice' : kind === 'imageMessage' ? 'photo' : 'text';
            this.recordIncoming(jid, fromDigits, msg.pushName || '', label, kindTag);
          }
          if (this.paused) { this.log('  (paused — not queued)'); continue; }
          if (!isOwner && !this.withinWorkingHours()) {
            this.log('  (outside working hours — stayed silent)');
            this.pushActivity(`Message from ${msg.pushName || fromDigits} — outside working hours, agent stayed silent`);
            continue;
          }

          if (kind === 'audioMessage') {
            const buf = await downloadMediaMessage(msg, 'buffer', {});
            const dlDir = path.join(this.dir, 'downloads');
            fs.mkdirSync(dlDir, { recursive: true });
            const file = path.join(dlDir, `voice-${Date.now()}.ogg`);
            fs.writeFileSync(file, buf);
            this.log(`VOICE NOTE from=${fromDigits} saved bytes=${buf.length} — queued`);
            this.enqueue(jid, { type: 'voice', file });
            continue;
          }
          if (kind === 'imageMessage') {
            const buf = await downloadMediaMessage(msg, 'buffer', {});
            const dlDir = path.join(this.dir, 'downloads');
            fs.mkdirSync(dlDir, { recursive: true });
            const file = path.join(dlDir, `img-${Date.now()}.jpg`);
            fs.writeFileSync(file, buf);
            const mime = msg.message.imageMessage?.mimetype || 'image/jpeg';
            this.log(`IMAGE from=${fromDigits} saved bytes=${buf.length} — queued`);
            this.enqueue(jid, { type: 'image', file, mime, caption: text });
            continue;
          }
          if (!text) { this.log(`UNSUPPORTED kind=${kind} from=${fromDigits}`); continue; }
          this.log(`MSG from=${fromDigits}: ${text.slice(0, 120)}`);
          this.enqueue(jid, { type: 'text', text });
        } catch (e) {
          this.log('Message handling error:', e.message);
        }
      }
    });

    this.log(`Starting… AI mode: ${aiMode(this.cfg)} | pairing number: ${this.settings.pairingNumber || '—'}`);
  }
}
