// Shared mutable state for the agent + web dashboard.
// index.js updates this as events happen; dashboard.js reads/writes it.
// Runtime settings load at boot from settings.json (project root, git-ignored)
// which OVERRIDES .env; the dashboard saves changes back to settings.json and
// applies them live (process.env for the values ai.js reads per call).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SETTINGS_FILE = path.join(ROOT, 'settings.json');

export const parseNumberList = (v) =>
  (Array.isArray(v) ? v.join(',') : String(v ?? ''))
    .split(/[\s,]+/)
    .map((s) => s.replace(/\D/g, ''))
    .filter(Boolean);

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
  };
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
