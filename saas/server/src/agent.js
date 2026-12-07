// Ek user ka WhatsApp agent instance (zapo-js linked-device).
// Single-tenant wale agent ka sara behaviour yahan per-instance hai:
// 2-minute rule, on-behalf jawab (sirf numaindagi), tasveer/voice samajhna,
// allowlist + LID pehchan, owner commands. Calls isi client par chalte
// hain (callengine.js attach hota hai) — EK linked device, EK pairing,
// chat + calls dono (Option B, owner order 2026-12-07; pehle chat Baileys
// par tha aur calls ke liye alag zapo pairing thi).
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { getReply, transcribeVoiceNote, describeImage, summarizeText, aiMode } from './ai.js';
import { loadZapo, buildWaClient, nodeOk, MIN_NODE_MAJOR } from './zapoclient.js';
const digits = (jid = '') => String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
// Short, single-line reason text for console lifecycle logs (see clog()).
const clogReason = (e) => String((e && e.message) || e || 'unknown').replace(/[\r\n]+/g, ' ').slice(0, 120);

// Pairing-code retry policy — shared by the agent flow (below) and the
// pending-login flow (runner.js imports these). A rejected code request
// must BACK OFF, not hammer: WhatsApp rate-limits the companion hello
// (429 rate-overlimit), and stacked attempts (auth_qr rotations + retry
// timer + reconnects all firing at once) keep that limit alive — on
// 2026-12-07 every request from the production server was rejected
// while three triggers raced each other. Ladder: 30s, 60s, 120s, 240s,
// then capped at 300s; after 6 consecutive failures, a 15-minute
// cooldown before the next attempt. PAIRING_CODE_RETRY_BASE_MS exists
// only so the test harness can shrink the whole ladder proportionally.
const CODE_RETRY_BASE_MS = Math.max(25, parseInt(process.env.PAIRING_CODE_RETRY_BASE_MS || '', 10) || 30000);
export const PAIRING_CODE_RETRY = {
  baseMs: CODE_RETRY_BASE_MS,
  capMs: CODE_RETRY_BASE_MS * 10, // 300s at the production base
  cooldownMs: CODE_RETRY_BASE_MS * 30, // 15 min at the production base
  maxFailures: 6,
};
export function pairingCodeBackoffMs(failures, baseMs = PAIRING_CODE_RETRY.baseMs) {
  const n = Math.max(1, failures | 0);
  return Math.min(baseMs * 2 ** (n - 1), baseMs * 10);
}
// Console-safe reason for a rejected pairing-code request: the error's
// numeric code/status when it carries one, else its name, else the
// first 80 chars of its message — whitespace and '=' collapsed so the
// greppable key=value log format survives. Never secret material: a
// rejection means no code was issued, and success paths never log one.
export function pairingFailReason(e) {
  if (!e) return 'unknown';
  let r = '';
  const code = e.code ?? e.status ?? e.statusCode;
  if (code !== undefined && code !== null && String(code).trim() !== '') r = String(code);
  else if (e.name && e.name !== 'Error') r = String(e.name);
  else r = String(e.message || e || 'unknown');
  return r.replace(/[\s=]+/g, '_').slice(0, 80) || 'unknown';
}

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

// Sender identity from a zapo message key. zapo keys carry the PN<->LID
// alternate JIDs built in (remoteJidAlt / participantAlt — the field is
// the OTHER form of the same identity), which replaces Baileys'
// senderPn / participantPn fields. The lidMap (learned from those same
// alternates) stays as a fallback for events where the alt is absent.
function senderDigitsFromKey(key, lidMap) {
  const jid = key?.remoteJid || '';
  const d = (v) => String(v ?? '').replace(/\D/g, '');
  if (key?.isGroup || jid.endsWith('@g.us')) {
    const p = key.participant || '';
    if (p.endsWith('@lid')) {
      if (key.participantAlt && key.participantAlt.endsWith('@s.whatsapp.net')) return d(key.participantAlt);
      return lidMap.get(d(p)) || d(p);
    }
    return d(p) || d(jid);
  }
  if (jid.endsWith('@lid')) {
    if (key.remoteJidAlt && key.remoteJidAlt.endsWith('@s.whatsapp.net')) return d(key.remoteJidAlt);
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
    this.authDir = path.join(dir, 'wa_auth'); // zapo sqlite store (state.sqlite) — purana Baileys auth_info abandoned by design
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
    this.qrDataUrl = null; // QR image (data URL) — code ke sath dashboard me dikhta hai
    this.paused = false;
    this.counters = { messagesReceived: 0, repliesSent: 0, callsRejected: 0 };
    this.startedAt = null;
    this.logs = [];
    this.client = null; // the single shared zapo client (chat + calls)
    this.clientGen = 0; // generation guard: events from a stale client are ignored
    this.clientStale = false; // true after logout-type events: next connect builds a fresh client
    this.wiredClient = null; // the client object the event handlers are wired on
    this.zapo = null; // loaded zapo modules, set on first connect
    this.waVersionCache = null;
    this.reconnectTimer = null;
    this.stopped = true;
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    this.codeRequested = false;
    this.codeRetryTimer = null; // pairing-code retry timer (see schedulePairingCodeRetry)
    this.codeInFlight = false; // a pairing-code request promise is pending (single-flight gate)
    this.codeAttemptSeq = 0; // bumped to invalidate a late-settling request's bookkeeping
    this.codeFailures = 0; // consecutive failed code requests (backoff ladder + cooldown)
    this.codeNextAttemptAt = 0; // backoff gate: no new code request before this timestamp
    this.codeCooldownUntil = 0; // cooldown gate after 6 straight failures (15 min)
    this.codeTargetLogged = false; // console line naming the request's target number, once per client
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
    // The call engine (callengine.js), set by the runner. It owns no
    // client of its own: it attaches to THIS instance's zapo client and
    // consumes its VoIP events, so chat and calls share one linked
    // device / one pairing. Call answering, the reject-calls setting and
    // the never-reject policy all live in the engine now.
    this.callEngine = null;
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

  // The WA protocol version zapo-js ships (admin overview's system
  // card). Available after the first connect() loaded the zapo modules;
  // null before that. (The old Baileys version-rotation candidates are
  // gone — zapo's recoverFromClientTooOld handles 405 rejections.)
  waVersion() {
    return this.waVersionCache || null;
  }

  // Reconnect scheduling, deduped: at most one pending reconnect, and a
  // stopped instance never reconnects. zapo has NO auto-reconnect — the
  // close handler owns reconnection by calling connect() again.
  scheduleReconnect(ms) {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.connect().catch((e) => {
        this.log('Reconnect error:', e.message);
        this.status = 'error';
        this.clog('failed', `reason=reconnect_error detail=${clogReason(e)}`);
      });
    }, ms);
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
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.resetPairingCodeState();
    this.callEngine?.detach();
    const client = this.client;
    this.client = null;
    this.wiredClient = null;
    this.clientGen++; // in-flight handlers of the old client stand down
    if (client) { try { await client.disconnect(); } catch { /* ignore */ } }
    this.status = 'stopped';
    this.pairingCode = null;
    this.log('Agent STOPPED');
    this.clog('closed', 'action=stopped');
  }

  async restart() {
    await this.stop();
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    this.startReason = 'restart';
    await this.start();
  }

  // Dashboard logout: the WhatsApp session ENDS with the web session
  // (owner's rule). A proper client.logout() removes the linked device on
  // the phone; the local auth is then wiped so the session cannot
  // silently resurrect — not on reconnect, not on a server restart (the
  // runner persists rec.loggedOut and keeps the instance in this state
  // until the user re-links: pairing login RELINK, repair or restart).
  // A failing sock.logout() (WhatsApp unreachable) must never trap the
  // user: the local wipe still ends the session and logout proceeds.
  async logoutWhatsApp() {
    this.stopped = true; // close handler + pending reconnect timers stand down
    for (const jid of [...this.pending.keys()]) this.cancelPending(jid, 'owner logged out', true);
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.callEngine?.detach();
    const client = this.client;
    this.client = null;
    this.wiredClient = null;
    this.clientGen++;
    if (client) {
      // Server-side unlink of the ONE shared session (chat + calls), then
      // disconnect. A zapo client is single-shot after logout — it is
      // dropped here and the store wiped below, so the session cannot
      // silently resurrect.
      try { await client.logout(); } catch { /* unreachable WhatsApp — local wipe below still ends it */ }
      try { await client.disconnect(); } catch { /* ignore */ }
    }
    try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
    this.status = 'logged_out';
    this.number = '';
    this.pairingCode = null;
    this.qrDataUrl = null;
    this.resetPairingCodeState();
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
    this.resetPairingCodeState();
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
      await this.sendComposing(jid);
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
      await this.sendText(jid, finalReply);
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

  // Attach the runner's call engine to the current client (idempotent —
  // the engine itself dedupes per client object). Called by the runner
  // when the engine is created, and by connect() for every fresh client.
  attachCallEngine(engine) {
    this.callEngine = engine || null;
    if (engine && this.client) engine.attach(this.client);
  }

  async sendText(jid, text) {
    if (!this.client) throw new Error('WhatsApp client is not running');
    await this.client.message.send(jid, String(text));
  }

  async sendComposing(jid) {
    try { await this.client?.presence.sendChatstate(jid, { state: 'composing' }); } catch { /* presence is best-effort */ }
  }

  // Ask zapo for a pairing code. The code arrives via the
  // 'auth_pairing_code' event (and as this promise's value as a
  // fallback). SINGLE-FLIGHT: at most one request is ever in flight,
  // however many triggers fire (auth_qr rotations, the retry timer,
  // auth_pairing_required) — and a failure arms an exponential backoff
  // gate (30s → 60s → 120s → 240s → 300s cap) that every trigger
  // respects, with a 15-minute cooldown after 6 consecutive failures.
  // Only ever requested in response to an auth_qr /
  // auth_pairing_required event or the retry timer: requesting at
  // client-build time made the server reject with 401 and churn the
  // code (Baileys-era lesson).
  requestPairingCodeOnce(client, gen) {
    if (!this.settings.pairingNumber) return;
    if (gen !== this.clientGen || this.stopped || this.client !== client) return;
    if (this.codeInFlight || this.pairingCode) return;
    if (Date.now() < this.codeCooldownUntil || Date.now() < this.codeNextAttemptAt) {
      // Backoff/cooldown gate: do not fire now — make sure the retry
      // timer is armed for the moment the gate lifts.
      this.schedulePairingCodeRetry(client, gen);
      return;
    }
    this.codeInFlight = true;
    this.codeRequested = true;
    const seq = ++this.codeAttemptSeq;
    if (!this.codeTargetLogged) {
      this.codeTargetLogged = true;
      // Status only: WHICH number the request targets (the number
      // already appears in the connected console lines — it is not a
      // secret; the code VALUE is, and is never logged).
      this.clog('pairing', `via=code_target number=${this.settings.pairingNumber}`);
    }
    client.auth.requestPairingCode(this.settings.pairingNumber)
      .then((code) => {
        if (seq !== this.codeAttemptSeq) return; // superseded while in flight
        this.codeInFlight = false;
        if (gen !== this.clientGen || this.stopped) return;
        if (code) {
          if (!this.pairingCode) {
            this.pairingCode = code;
            this.clog('pairing', 'via=code');
            this.log(`PAIRING CODE: ${code} — shown on the dashboard; enter it in WhatsApp > Linked Devices > Link with phone number`);
          }
          this.notePairingCodeSuccess();
        } else if (!this.pairingCode) {
          // Resolved without a code — a failed attempt like any other.
          this.clog('pairing', 'via=code_failed reason=no_code_returned');
          this.notePairingCodeFailure(client, gen);
        }
      })
      .catch((e) => {
        if (seq !== this.codeAttemptSeq) return; // superseded while in flight
        this.codeInFlight = false;
        if (gen !== this.clientGen) return;
        this.log('Pairing code request failed:', e && e.message);
        // Console-visible failure WITH its reason (status only — the
        // code value is never logged anywhere; a rejection means none
        // was issued). Without the reason, WhatsApp's 429
        // rate-overlimit is indistinguishable from a client-side bug
        // in the host logs (2026-12-07: every request rejected, reason
        // invisible outside the per-agent dashboard log).
        this.clog('pairing', `via=code_failed reason=${pairingFailReason(e)}`);
        this.notePairingCodeFailure(client, gen);
      });
  }

  // A code was obtained (promise or auth_pairing_code event): the
  // backoff ladder resets and no retry is needed while a code is held.
  notePairingCodeSuccess() {
    this.codeFailures = 0;
    this.codeNextAttemptAt = 0;
    this.codeCooldownUntil = 0;
    this.clearPairingCodeRetry();
  }

  // Bookkeeping for one failed attempt: advance the backoff ladder and
  // arm the retry timer. The 6th consecutive failure enters the
  // 15-minute cooldown instead (logged once, when entered).
  notePairingCodeFailure(client, gen) {
    this.codeRequested = false;
    this.codeFailures++;
    if (this.codeFailures >= PAIRING_CODE_RETRY.maxFailures) {
      this.codeFailures = 0;
      this.codeCooldownUntil = Date.now() + PAIRING_CODE_RETRY.cooldownMs;
      this.codeNextAttemptAt = this.codeCooldownUntil;
      this.clog('pairing', 'via=code_cooldown');
    } else {
      this.codeNextAttemptAt = Date.now() + pairingCodeBackoffMs(this.codeFailures);
    }
    this.schedulePairingCodeRetry(client, gen);
  }

  // A connection close invalidates any in-flight code request: its
  // promise may still settle, but its bookkeeping must not run — the
  // next connection cycle starts its own attempt, and may ask at once.
  // Backoff/cooldown state deliberately SURVIVES the close: the rate
  // limit is per number, not per socket.
  invalidatePairingCodeAttempt() {
    this.codeAttemptSeq++;
    this.codeInFlight = false;
    this.codeRequested = false;
    this.codeNextAttemptAt = 0;
  }

  // Full reset of the pairing-code retry state (stop, logout, repair,
  // connection open): the next auth_qr may ask immediately.
  resetPairingCodeState() {
    this.clearPairingCodeRetry();
    this.invalidatePairingCodeAttempt();
    this.codeFailures = 0;
    this.codeCooldownUntil = 0;
    this.codeTargetLogged = false;
  }

  // The ONE retry timer per agent — re-armed (never duplicated) for
  // the moment the current backoff/cooldown gate lifts. A failed
  // request must not depend on the next auth_qr for its retry: zapo
  // emits auth_qr only while QR refs rotate (6 refs ≈ 160s per
  // connection), so once the refs run out this timer is the only thing
  // that asks again — for exactly as long as the agent is unregistered,
  // in pairing state, and its number is known. The lab-proven triggers
  // (first auth_qr, auth_pairing_required forceManual) still fire
  // first; they just have to respect the same gate.
  schedulePairingCodeRetry(client, gen) {
    this.clearPairingCodeRetry();
    const gate = Math.max(this.codeCooldownUntil, this.codeNextAttemptAt);
    const delay = Math.max(0, gate - Date.now());
    this.codeRetryTimer = setTimeout(() => {
      this.codeRetryTimer = null;
      if (gen !== this.clientGen || this.stopped || this.client !== client) return;
      if (this.status !== 'awaiting_pairing' || this.pairingCode || this.codeInFlight) return;
      let reg = false;
      try { reg = !!client.auth.getState(false)?.registered; } catch { /* ignore */ }
      if (reg) return;
      this.requestPairingCodeOnce(client, gen);
    }, delay);
    if (this.codeRetryTimer.unref) this.codeRetryTimer.unref();
  }

  clearPairingCodeRetry() {
    if (this.codeRetryTimer) { clearTimeout(this.codeRetryTimer); this.codeRetryTimer = null; }
  }

  async connect() {
    if (this.stopped) return;
    // Node>=24 guard BEFORE any zapo/store code loads (better-sqlite3
    // segfaults on Node 20 — see zapoclient.js). Production is pinned to
    // Node 24; on an old runtime the agent lands in 'error' with a clear
    // trace instead of crashing the whole server process.
    if (!nodeOk()) {
      this.status = 'error';
      this.log(`Node ${process.versions.node} is too old for the WhatsApp engine (needs >= ${MIN_NODE_MAJOR}) — agent cannot start`);
      this.clog('failed', `reason=node_version node=${process.versions.node}`);
      return;
    }
    const z = await loadZapo();
    if (this.stopped) return;
    this.zapo = z;
    this.waVersionCache = z.WA_VERSION || null;

    // Rebuild when there is no client, or the previous one is spent: a
    // zapo client is single-shot after logout(), so logout-type events
    // mark it stale. Ordinary reconnects REUSE the same client (zapo
    // reinstalls its plugins on every connect()).
    if (this.client && this.clientStale) {
      const old = this.client;
      this.client = null;
      this.wiredClient = null;
      this.clientGen++;
      try { await old.disconnect(); } catch { /* ignore */ }
    }
    if (!this.client) {
      fs.mkdirSync(this.authDir, { recursive: true });
      this.client = buildWaClient(z, { dir: this.authDir, sessionId: 'nomi-agent' });
      this.clientStale = false;
      // Light reset for the fresh client: no request can be in flight
      // on it yet, and its first attempt gets its own target line. The
      // backoff/cooldown state is NOT reset here — it is per number,
      // not per client (see invalidatePairingCodeAttempt).
      this.codeRequested = false;
      this.codeInFlight = false;
      this.codeAttemptSeq++;
      this.codeTargetLogged = false;
    }
    const client = this.client;
    const gen = this.clientGen;
    const live = () => gen === this.clientGen && !this.stopped;

    let registered = false;
    try { registered = !!client.auth.getState(false)?.registered; } catch { /* store not loaded yet */ }
    this.log(`WA version: ${this.waVersionCache || '?'} | registered: ${registered}`);
    if (!registered) this.status = 'awaiting_pairing';
    if (this.callEngine) this.callEngine.attach(client);

    // Handlers are wired ONCE per client object — connect() runs again
    // for every reconnect, and wiring twice would process every message
    // twice.
    if (this.wiredClient !== client) {
      this.wiredClient = client;
      // One console 'pairing' line per client, not per QR refresh
      // (WhatsApp cycles QRs every ~20s — logging each would flood the
      // host logs).
      let pairingLogged = false;
      client.on('auth_qr', async ({ qr }) => {
        if (!live()) return;
        let reg = false;
        try { reg = !!client.auth.getState(false)?.registered; } catch { /* ignore */ }
        if (reg) return;
        if (!pairingLogged) { pairingLogged = true; this.clog('pairing', 'via=qr'); }
        // QR image hamesha taza rakho — dashboard code ke sath QR bhi
        // dikhata hai, user jo asan lage chun le.
        try { this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 264 }); } catch { /* ignore */ }
        this.requestPairingCodeOnce(client, gen);
      });
      client.on('auth_pairing_code', ({ code }) => {
        if (!live() || !code) return;
        const fresh = !this.pairingCode;
        this.pairingCode = code;
        // Console gets the EVENT only — never the code value itself.
        // (The request promise usually delivers the same code a moment
        // later; only the first delivery is logged.)
        if (fresh) this.clog('pairing', 'via=code');
        this.log(`PAIRING CODE: ${code} — shown on the dashboard; enter it in WhatsApp > Linked Devices > Link with phone number`);
        this.notePairingCodeSuccess();
      });
      client.on('auth_pairing_required', ({ forceManual }) => {
        if (!live() || !forceManual) return;
        // QR budget exhausted / the code could not re-register after a
        // reconnect: ask for a fresh code on this same client. Any
        // in-flight request is superseded — but the backoff/cooldown
        // gate still applies to the new ask.
        this.invalidatePairingCodeAttempt();
        this.pairingCode = null;
        this.requestPairingCodeOnce(client, gen);
      });
      client.on('auth_paired', () => {
        if (!live()) return;
        this.clog('paired');
        this.log('Paired — finishing the connection…');
      });

      client.on('connection', (ev) => {
        if (gen !== this.clientGen) return;
        if (ev.status === 'open') {
          if (this.stopped) return;
          this.status = 'connected';
          this.resetPairingCodeState();
          let meJid = '';
          try { meJid = client.auth.getCurrentCredentials()?.meJid || ''; } catch { /* ignore */ }
          if (meJid) this.number = digits(meJid);
          this.pairingCode = null;
          this.qrDataUrl = null;
          this.freshRetries = 0;
          this.reconnectAttempts = 0;
          this.v2.lastConnectedAt = Date.now();
          this.pushActivity('WhatsApp connected');
          this.log(`CONNECTED as ${this.number} | AI mode: ${aiMode(this.cfg)} | allowlist: ${this.settings.allowlist.join(',') || 'open'}`);
          this.clog('connected', `number=${this.number} wa=${this.waVersionCache || '?'}`);
          try { if (typeof this.onConnected === 'function') this.onConnected(this.number); } catch { /* migration hook must never break a connect */ }
          return;
        }
        // ---- close ----
        if (this.stopped) return;
        const code = typeof ev.code === 'number' ? ev.code : null;
        this.log(`Connection closed (code ${code ?? '?'}${ev.reason ? `, ${ev.reason}` : ''})`);
        // Live registered state dekho — pairing ke baad purana closure
        // value galat ho sakta hai; paired store ko galti se wipe karna
        // tabahi hai.
        let liveRegistered = false;
        try { liveRegistered = !!client.auth.getState(false)?.registered; } catch { /* keep false */ }
        if (ev.isLogout) {
          // WhatsApp side se logout — fresh pairing ki zaroorat hai. The
          // client is single-shot after a logout: mark stale + wipe.
          this.clientStale = true;
          try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
          this.invalidatePairingCodeAttempt();
          this.pairingCode = null;
          this.qrDataUrl = null;
          this.status = 'awaiting_pairing';
          this.clog('closed', `code=${code ?? '?'} action=pairing`);
          this.clog('logout', `reason=whatsapp_logout code=${code ?? '?'}`);
          this.scheduleReconnect(2000);
          return;
        }
        if (!liveRegistered) {
          // --- Asal kharab session (401/403/500): store saaf karke chand fresh koshishen ---
          if (code === 401 || code === 403 || code === 500) {
            if (this.freshRetries < 2) {
              this.freshRetries++;
              this.clientStale = true;
              this.invalidatePairingCodeAttempt();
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
          // --- Pairing ka intezar: QR-cycle closes nakami NAHI hoti ---
          // WhatsApp har ~2 min baad QR ka cycle band karke naya mangta
          // hai; pehle ye closes 'failure' gin kar agent ERROR ho jata
          // tha. 405 bhi yahin ata hai jab recoverFromClientTooOld ki
          // androoni retry bhi nakam ho — agla connect updated version
          // ke sath dobara koshish karega.
          this.invalidatePairingCodeAttempt(); // naye connect par fresh code ayega
          this.pairingCode = null;
          this.status = 'awaiting_pairing';
          this.clog('closed', `code=${code ?? '?'} action=pairing`);
          this.scheduleReconnect(1500);
          return;
        }
        // --- Paired hai: aam reconnect, capped backoff, indefinite ---
        this.status = 'starting';
        this.reconnectAttempts++;
        const wait = Math.min(2000 * this.reconnectAttempts, 12000);
        this.clog('closed', `code=${code ?? '?'} action=reconnecting`);
        this.scheduleReconnect(wait);
      });

      client.on('message', (ev) => { void this.handleMessage(ev); });
    }

    this.log(`Starting… AI mode: ${aiMode(this.cfg)} | pairing number: ${this.settings.pairingNumber || '—'}`);
    // connect() is fire-and-forget: zapo reports the outcome through the
    // 'connection' event. A rejected promise means the attempt died
    // before any close event — schedule a reconnect unless the close
    // handler already scheduled one (scheduleReconnect dedupes).
    client.connect().catch((e) => {
      if (!live()) return;
      this.log('Connect error:', e.message);
      this.scheduleReconnect(3000);
    });
  }

  // One incoming WhatsApp message (zapo 'message' event). The pipeline is
  // the old messages.upsert one, with two transport differences:
  //   - fromMe events arrive on this same event (owner-reply cancel);
  //   - offline catch-up arrives flagged ev.offline (the old 'append'
  //     type) and never starts a new auto-reply.
  async handleMessage(ev) {
    if (this.stopped) return;
    const key = ev?.key || {};
    const jid = key.remoteJid || '';
    if (key.fromMe) {
      // Owner ne khud jawab diya (phone ya kisi linked device se) — us
      // chat ka pending AI jawab cancel. Ek hi chat do addressing modes
      // me aa sakti hai: queue PN jid par bani ho aur owner ka jawab @lid
      // jid par aye (ya ulta) — is liye remoteJid ke sath remoteJidAlt
      // bhi check karo, warna LID chats me cancel miss ho jata tha.
      const candidates = [...new Set([key.remoteJid, key.remoteJidAlt].filter(Boolean))];
      for (const rj of candidates) {
        const q = this.pending.get(rj);
        if (!q) continue;
        const ts = (Number(ev.timestampSeconds) || 0) * 1000;
        // Live event (offline=false): owner abhi likh raha hai — hamesha
        // cancel. Offline catch-up par purani owner messages fresh queue
        // ko cancel na karein, is liye wahan timestamp window check hai.
        if (!ev.offline || ts >= q.createdAt - 5000) {
          this.cancelPending(rj, 'owner replied himself');
        }
      }
      return;
    }
    if (ev.offline) return; // catch-up batch — naye auto-replies nahi
    try {
      if (!jid || jid === 'status@broadcast') return;
      if (jid.endsWith('@g.us') && !this.settings.replyGroups) return;
      // LID <-> PN learning from the key's built-in alternate JIDs (the
      // old contacts.upsert / phoneNumberShare learning has no zapo
      // equivalent event — the message keys carry the mapping already).
      if (jid.endsWith('@lid') && key.remoteJidAlt) this.learnLid(digits(jid), digits(key.remoteJidAlt));
      if (jid.endsWith('@g.us') && key.participant?.endsWith('@lid') && key.participantAlt) {
        this.learnLid(digits(key.participant), digits(key.participantAlt));
      }
      const fromDigits = senderDigitsFromKey(key, this.lidMap);
      const list = this.settings.allowlist;
      const isOwner = this.settings.ownerNumber && fromDigits === this.settings.ownerNumber;
      if (this.settings.blockedNumbers.includes(fromDigits)) {
        this.log(`IGNORED (BLOCKED) from=${fromDigits}`);
        return;
      }
      const eligible = isOwner || this.settings.numbersMode === 'all' || list.includes(fromDigits);
      if (!eligible) {
        this.log(`IGNORED (not in ALLOWLIST) from=${fromDigits}${ev.pushName ? ` name=${ev.pushName}` : ''}`);
        return;
      }
      this.counters.messagesReceived++;
      const z = this.zapo;
      const rawMsg = ev.message || {};
      const msgContent = (z && typeof z.unwrapMessage === 'function' ? z.unwrapMessage(rawMsg) : null) || rawMsg;
      const kind = z && typeof z.getContentType === 'function' ? z.getContentType(msgContent) : undefined;
      const text = extractText({ message: msgContent });

      if (text && isOwner) {
        if (text === '!pause') { this.setPaused(true); await this.sendText(jid, 'Agent PAUSED. Send !resume to start again.'); return; }
        if (text === '!resume') { this.setPaused(false); await this.sendText(jid, 'Agent RESUMED.'); return; }
        if (text === '!status') {
          await this.sendText(jid, `Status: ${this.paused ? 'PAUSED' : 'ACTIVE'} | AI: ${aiMode(this.cfg)} | Allowlist: ${list.length || 'open'} | Delay: ${this.settings.autoReplyDelaySeconds}s`);
          return;
        }
      }
      if (!isOwner) {
        const label = text || (kind === 'audioMessage' ? '[Voice note]' : kind === 'imageMessage' ? '[Photo]' : `[${kind || 'message'}]`);
        const kindTag = kind === 'audioMessage' ? 'voice' : kind === 'imageMessage' ? 'photo' : 'text';
        this.recordIncoming(jid, fromDigits, ev.pushName || '', label, kindTag);
      }
      if (this.paused) { this.log('  (paused — not queued)'); return; }
      if (!isOwner && !this.withinWorkingHours()) {
        this.log('  (outside working hours — stayed silent)');
        this.pushActivity(`Message from ${ev.pushName || fromDigits} — outside working hours, agent stayed silent`);
        return;
      }

      if (kind === 'audioMessage') {
        const bytes = await this.client.message.downloadBytes(ev);
        const buf = Buffer.from(bytes);
        const dlDir = path.join(this.dir, 'downloads');
        fs.mkdirSync(dlDir, { recursive: true });
        const file = path.join(dlDir, `voice-${Date.now()}.ogg`);
        fs.writeFileSync(file, buf);
        this.log(`VOICE NOTE from=${fromDigits} saved bytes=${buf.length} — queued`);
        this.enqueue(jid, { type: 'voice', file });
        return;
      }
      if (kind === 'imageMessage') {
        const bytes = await this.client.message.downloadBytes(ev);
        const buf = Buffer.from(bytes);
        const dlDir = path.join(this.dir, 'downloads');
        fs.mkdirSync(dlDir, { recursive: true });
        const file = path.join(dlDir, `img-${Date.now()}.jpg`);
        fs.writeFileSync(file, buf);
        const mime = msgContent.imageMessage?.mimetype || 'image/jpeg';
        this.log(`IMAGE from=${fromDigits} saved bytes=${buf.length} — queued`);
        this.enqueue(jid, { type: 'image', file, mime, caption: text });
        return;
      }
      if (!text) { this.log(`UNSUPPORTED kind=${kind} from=${fromDigits}`); return; }
      this.log(`MSG from=${fromDigits}: ${text.slice(0, 120)}`);
      this.enqueue(jid, { type: 'text', text });
    } catch (e) {
      this.log('Message handling error:', e.message);
    }
  }
}
