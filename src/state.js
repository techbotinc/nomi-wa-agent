// Shared mutable state for the agent + web dashboard.
// index.js updates this as events happen; dashboard.js reads/writes it.
// Runtime settings load at boot from settings.json (project root, git-ignored)
// which OVERRIDES .env; the dashboard saves changes back to settings.json and
// applies them live (process.env for the values ai.js reads per call).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// Bhejane wale ka ASAL phone number (digits) nikalo — LID masle ka hal.
// Naye WhatsApp par kuch log @lid (gumnam 15-digit id) se aate hain; un ka
// asal number Baileys 6.7.24 me msg.key.senderPn (1:1) ya
// msg.key.participantPn (group) me aata hai. Wo bhi na mile to seekhi hui
// lidMap (contacts / phoneNumberShare events se) dekho.
export function senderDigits(msg, lidMap = new Map()) {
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

const SETTINGS_FILE = path.join(ROOT, 'settings.json');

// Ek number ko international format (sirf digits, country code ke sath)
// me normalize karo. Pakistani local formats jo aam tor par likhe jate hain:
//   "0300 1234567" / "0300-1234567" -> 923001234567  (0 ki jagah CC)
//   "3001234567"                     -> 923001234567  (CC prefix)
//   "+92 300 1234567"                -> 923001234567  (spaces/+ hata kar)
// Baghair is normalization ke dashboard me 03 wala number kabhi match nahi
// hota, kyunke WhatsApp se aane wala number hamesha 92 wale format me hota
// hai — yahi asal bug tha (pehla 92 wala number chalta tha, baqi nahi).
const DEFAULT_CC = () => (process.env.DEFAULT_COUNTRY_CODE || '92').replace(/\D/g, '');
export function normalizeNumber(v) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (!d) return '';
  const cc = DEFAULT_CC();
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = cc + d.slice(1);
  else if (!d.startsWith(cc) && d.length <= 10) d = cc + d;
  return d;
}

export const parseNumberList = (v) => {
  const raw = Array.isArray(v) ? v.join('\n') : String(v ?? '');
  // Sirf comma / semicolon / newline par todo — number ke ANDAR ke spaces
  // (masalan "92 300 1234567") ko token alag nahi karna, digits nikal kar
  // normalize karna hai.
  const out = raw
    .split(/[,;\n\r]+/)
    .map((s) => normalizeNumber(s))
    .filter((d) => d.length >= 7);
  return [...new Set(out)];
}

const envBool = (v, dflt) => (v == null || v === '' ? dflt : String(v).toLowerCase() !== 'false');

// Defaults from .env (dotenv is loaded by index.js before this module's
// loadSettings() is first called via the exported `state` initialisation —
// see note in index.js: imports are hoisted, so loadSettings reads
// process.env lazily on first access through init()).
function defaultsFromEnv() {
  return {
    allowlist: parseNumberList(process.env.ALLOWLIST || ''),
    agentInstructions: process.env.AGENT_INSTRUCTIONS || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    rejectCalls: envBool(process.env.REJECT_CALLS, true),
    replyGroups: envBool(process.env.REPLY_GROUPS, false),
    // Personal-agent mode: itne seconds intezar karo — agar Nouman khud is
    // doran jawab de de to agent chup rahe ga, warna us ki taraf se jawab
    // de ga. 0 = foran jawab (purana behaviour).
    autoReplyDelaySeconds: clampDelay(process.env.AUTO_REPLY_DELAY_SECONDS, 120),
  };
}

function clampDelay(v, dflt) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.min(3600, Math.max(0, n));
}

function loadSettings() {
  const s = defaultsFromEnv();
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (raw.allowlist !== undefined) s.allowlist = parseNumberList(raw.allowlist);
      if (typeof raw.agentInstructions === 'string') s.agentInstructions = raw.agentInstructions;
      if (typeof raw.geminiModel === 'string' && raw.geminiModel) s.geminiModel = raw.geminiModel;
      if (raw.rejectCalls !== undefined) s.rejectCalls = !!raw.rejectCalls;
      if (raw.replyGroups !== undefined) s.replyGroups = !!raw.replyGroups;
      if (raw.autoReplyDelaySeconds !== undefined) s.autoReplyDelaySeconds = clampDelay(raw.autoReplyDelaySeconds, s.autoReplyDelaySeconds);
    }
  } catch {
    // no settings.json yet (or unreadable) — .env defaults apply
  }
  return s;
}

// Push settings into process.env so ai.js (which reads AGENT_INSTRUCTIONS /
// GEMINI_MODEL from process.env on every call) picks changes up live.
export function applySettingsToEnv(s = state.settings) {
  if (s.agentInstructions) process.env.AGENT_INSTRUCTIONS = s.agentInstructions;
  if (s.geminiModel) process.env.GEMINI_MODEL = s.geminiModel;
}

export function saveSettings() {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(state.settings, null, 2) + '\n', 'utf8');
}

// Merge a partial update (from the dashboard), persist + apply live.
// Returns the full updated settings.
export function updateSettings(patch) {
  const s = state.settings;
  if (patch.allowlist !== undefined) s.allowlist = parseNumberList(patch.allowlist);
  if (patch.agentInstructions !== undefined) s.agentInstructions = String(patch.agentInstructions);
  if (patch.geminiModel !== undefined && String(patch.geminiModel).trim())
    s.geminiModel = String(patch.geminiModel).trim();
  if (patch.rejectCalls !== undefined) s.rejectCalls = !!patch.rejectCalls;
  if (patch.replyGroups !== undefined) s.replyGroups = !!patch.replyGroups;
  if (patch.autoReplyDelaySeconds !== undefined) s.autoReplyDelaySeconds = clampDelay(patch.autoReplyDelaySeconds, s.autoReplyDelaySeconds);
  saveSettings();
  applySettingsToEnv(s);
  return s;
}

const LOG_LIMIT = 200;
const logBuffer = [];

export function addLog(line) {
  logBuffer.push(line);
  if (logBuffer.length > LOG_LIMIT) logBuffer.splice(0, logBuffer.length - LOG_LIMIT);
}
export function getLogs(limit = LOG_LIMIT) {
  return logBuffer.slice(-Math.min(limit, LOG_LIMIT));
}

export const state = {
  status: 'disconnected', // disconnected | connecting | connected
  number: '', // linked WhatsApp number (digits) once connected
  paused: false,
  startedAt: Date.now(),
  counters: { messagesReceived: 0, repliesSent: 0, callsRejected: 0 },
  settings: null, // filled by initState()
};

// Called once from index.js AFTER dotenv has run (module imports are hoisted,
// so process.env is not populated yet at import time).
export function initState() {
  if (!state.settings) {
    state.settings = loadSettings();
    applySettingsToEnv(state.settings);
  }
  return state;
}
