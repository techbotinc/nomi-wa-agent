// Nomi WA Agent — SaaS server.
// One process: serves the website (landing/login/dashboard) and runs every
// user's WhatsApp agent instance. Data is simple JSON files under DATA_DIR —
// no database setup needed. Point DATA_DIR at a persistent disk in the cloud
// or every restart wipes users, settings and WhatsApp sessions.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setVapidDetails, sendNotification } from 'web-push';
import { AgentInstance, parseNumberList, normalizeNumber } from './agent.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, '..', '..', 'web');
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, '..', 'data');
const PORT = parseInt(process.env.PORT || '8080', 10) || 8080;
fs.mkdirSync(DATA_DIR, { recursive: true });
console.log(`DATA_DIR: ${DATA_DIR}`);

// ---------- tiny JSON store ----------
function loadJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8')); } catch { return dflt; }
}
function saveJson(file, obj) {
  fs.writeFileSync(path.join(DATA_DIR, file), JSON.stringify(obj, null, 1));
}
const users = loadJson('users.json', []); // {id,name,email,salt,hash,createdAt,...}
const agents = loadJson('agents.json', {}); // userId -> {primary: rec|null, second: rec|null}; rec = {settings, secrets, createdAt}
const announcements = loadJson('announcements.json', []); // {id,text,createdAt,active}
const saveUsers = () => saveJson('users.json', users);
const saveAgents = () => saveJson('agents.json', agents);
const saveAnnouncements = () => saveJson('announcements.json', announcements);

// Migration: the v1/v2 agents.json shape was userId -> single record.
// Wrap it into the v3 slots shape {primary, second}.
{
  let migrated = false;
  for (const [uid, entry] of Object.entries(agents)) {
    if (entry && entry.settings && !('primary' in entry)) {
      agents[uid] = { primary: entry, second: null };
      migrated = true;
    }
  }
  if (migrated) { saveAgents(); console.log('agents.json migrated to slots shape'); }
}

// ---------- admin ----------
const ADMIN_EMAILS = new Set(String(process.env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));
const isAdmin = (user) => !!user && ADMIN_EMAILS.has(String(user.email || '').toLowerCase());

// ---------- auth (HMAC token, scrypt passwords) ----------
let SECRET = process.env.JWT_SECRET || '';
if (!SECRET) {
  const sf = path.join(DATA_DIR, 'secret.txt');
  try { SECRET = fs.readFileSync(sf, 'utf8').trim(); } catch { /* create */ }
  if (!SECRET) {
    SECRET = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(sf, SECRET);
  }
}
const b64 = (buf) => Buffer.from(buf).toString('base64url');
function makeToken(user, sid) {
  const payload = b64(JSON.stringify({ uid: user.id, email: user.email, sid: sid || null, tv: user.tokenVersion || 0, exp: Date.now() + 30 * 864e5 }));
  const sig = b64(crypto.createHmac('sha256', SECRET).update(payload).digest());
  return `${payload}.${sig}`;
}
function parsePayload(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expect = b64(crypto.createHmac('sha256', SECRET).update(payload).digest());
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp < Date.now()) return null;
    return data;
  } catch { return null; }
}
function verifyToken(token) {
  const data = parsePayload(token);
  if (!data) return null;
  const user = users.find((u) => u.id === data.uid);
  if (!user) return null;
  if ((data.tv || 0) !== (user.tokenVersion || 0)) return null; // revoked everywhere
  if (data.sid && (user.deniedSids || []).includes(data.sid)) return null; // this session revoked
  return user;
}
function authOf(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const user = verifyToken(token);
  if (!user) return null;
  return { user, payload: parsePayload(token) };
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function checkPassword(user, password) {
  const { hash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.hash));
}
function createSession(user, req) {
  const sid = crypto.randomUUID();
  if (!Array.isArray(user.sessions)) user.sessions = [];
  user.sessions.push({ sid, createdAt: Date.now(), userAgent: String(req.headers['user-agent'] || '').slice(0, 200) });
  if (user.sessions.length > 20) user.sessions.splice(0, user.sessions.length - 20);
  return sid;
}
function referralCodeOf(user) {
  if (!user.referralCode) {
    user.referralCode = user.id.replace(/-/g, '').slice(0, 8).toUpperCase();
    saveUsers();
  }
  return user.referralCode;
}
function publicUser(user) {
  return { name: user.name, email: user.email, isAdmin: isAdmin(user), emailVerified: !!user.emailVerified, referralCode: referralCodeOf(user) };
}

// ---------- login rate limiting (per email, in memory) ----------
const loginFails = new Map(); // email -> {count, windowStart}
function loginLimited(email) {
  const e = loginFails.get(email);
  return !!e && e.count >= 10 && Date.now() - e.windowStart < 15 * 60 * 1000;
}
function noteLoginFail(email) {
  const now = Date.now();
  const e = loginFails.get(email);
  if (!e || now - e.windowStart >= 15 * 60 * 1000) loginFails.set(email, { count: 1, windowStart: now });
  else e.count++;
}

// ---------- mail (Resend if configured, else data/outbox.json) ----------
function baseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host || 'localhost'}`;
}
async function sendMail(req, to, subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (key) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          from: process.env.RESEND_FROM || 'Nomi WA Agent <onboarding@resend.dev>',
          to: [to], subject,
          text,
          html: `<p>${text.replace(/</g, '&lt;').replace(/(https?:\/\/[^\s]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>')}</p>`,
        }),
      });
      if (!res.ok) console.log(`Resend send failed (HTTP ${res.status}) — falling back to outbox`);
      else return true;
    } catch (e) {
      console.log('Resend send error:', e.message, '— falling back to outbox');
    }
  }
  const outbox = loadJson('outbox.json', []);
  outbox.push({ to, subject, body: text, at: Date.now() });
  saveJson('outbox.json', outbox);
  console.log(`[mail → outbox] to=${to} subject="${subject}"\n${text}`);
  return false;
}
// One-hour, single-purpose action tokens (email verify / password reset).
// Only the SHA-256 hash is stored on the user record.
function makeActionToken(user, kind) {
  const token = crypto.randomBytes(24).toString('hex');
  user[kind + 'TokenHash'] = crypto.createHash('sha256').update(token).digest('hex');
  user[kind + 'Expires'] = Date.now() + 3600 * 1000;
  saveUsers();
  return token;
}
function findByActionToken(token, kind) {
  if (!token) return null;
  const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
  const user = users.find((u) => u[kind + 'TokenHash'] === hash);
  if (!user || !user[kind + 'Expires'] || user[kind + 'Expires'] < Date.now()) return null;
  return user;
}
function clearActionToken(user, kind) {
  delete user[kind + 'TokenHash'];
  delete user[kind + 'Expires'];
}

// ---------- web push (config-gated: needs VAPID keys in env) ----------
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const PUSH_ENABLED = !!(VAPID_PUBLIC && VAPID_PRIVATE);
if (PUSH_ENABLED) {
  try { setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', VAPID_PUBLIC, VAPID_PRIVATE); }
  catch (e) { console.log('VAPID setup failed:', e.message); }
}
async function sendPush(user, title, body) {
  if (!PUSH_ENABLED || !user.pushSubscription) return;
  try {
    await sendNotification(user.pushSubscription, JSON.stringify({ title, body }));
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) { user.pushSubscription = null; saveUsers(); }
  }
}

// ---------- agent instances (two slots per user) ----------
const instances = new Map(); // `${userId}:${slot}` -> AgentInstance
const SLOT_KEYS = [1, 2];
function userAgentDir(userId, slot) {
  return path.join(DATA_DIR, 'users', userId, slot === 2 ? 'agent2' : 'agent');
}
function getRec(userId, slot) {
  const entry = agents[userId];
  if (!entry) return null;
  return (slot === 2 ? entry.second : entry.primary) || null;
}
function setRec(userId, slot, rec) {
  if (!agents[userId]) agents[userId] = { primary: null, second: null };
  if (slot === 2) agents[userId].second = rec; else agents[userId].primary = rec;
}
function startInstance(userId, slot = 1) {
  const rec = getRec(userId, slot);
  if (!rec) return null;
  const key = `${userId}:${slot}`;
  let inst = instances.get(key);
  if (inst) return inst;
  inst = new AgentInstance({
    userId,
    dir: userAgentDir(userId, slot),
    settings: rec.settings,
    secrets: rec.secrets,
  });
  inst.onImportant = () => {
    const u = users.find((x) => x.id === userId);
    if (u) sendPush(u, 'Nomi WA Agent', 'A conversation was marked important and needs your attention.');
  };
  instances.set(key, inst);
  inst.start().catch((e) => inst.log('Start error:', e.message));
  return inst;
}
function defaultSettingsSerialize(rec) {
  return {
    pairingNumber: rec.settings.pairingNumber, allowlist: rec.settings.allowlist,
    agentInstructions: rec.settings.agentInstructions, geminiModel: rec.settings.geminiModel,
    autoReplyDelaySeconds: rec.settings.autoReplyDelaySeconds, rejectCalls: rec.settings.rejectCalls,
    replyGroups: rec.settings.replyGroups, hasGeminiKey: !!rec.secrets.geminiApiKey,
    numbersMode: rec.settings.numbersMode || 'specific', blockedNumbers: rec.settings.blockedNumbers || [],
    workingHoursEnabled: !!rec.settings.workingHoursEnabled, workingHoursFrom: rec.settings.workingHoursFrom || '22:00',
    workingHoursTo: rec.settings.workingHoursTo || '08:00', replyLanguage: rec.settings.replyLanguage || 'english',
    profiles: rec.settings.profiles || { office: rec.settings.agentInstructions || '', personal: '', night: '' },
    activeProfile: rec.settings.activeProfile || 'office', keywordRules: rec.settings.keywordRules || [],
    firstGreetingEnabled: !!rec.settings.firstGreetingEnabled, firstGreetingText: rec.settings.firstGreetingText || '',
    faqs: rec.settings.faqs || [], lowConfidenceMode: !!rec.settings.lowConfidenceMode,
  };
}
function serializeAgent(userId, slot = 1) {
  const inst = instances.get(`${userId}:${slot}`);
  if (inst) return inst.serialize();
  const rec = getRec(userId, slot);
  if (!rec) return null;
  return {
    status: 'stopped', number: '', pairingCode: null, qr: null, aiMode: rec.secrets.geminiApiKey ? 'gemini' : 'local',
    paused: false, counters: { messagesReceived: 0, repliesSent: 0, callsRejected: 0 }, uptimeSeconds: 0,
    settings: defaultSettingsSerialize(rec),
    session: { connected: false, lastConnectedAt: 0 }, unreadTotal: 0,
    stats: { today: { received: 0, replies: 0, calls: 0, needsReply: 0 }, last7: [], busiest: null }, activity: [],
  };
}
function slotOf(req) {
  return req.headers['x-agent-slot'] === '2' ? 2 : 1;
}
function usageFromDisk(userId, slot) {
  try {
    const v2 = JSON.parse(fs.readFileSync(path.join(userAgentDir(userId, slot), 'v2.json'), 'utf8'));
    const prefix = new Date().toISOString().slice(0, 7);
    const out = { received: 0, replies: 0 };
    for (const [k, d] of Object.entries(v2.daily || {})) {
      if (!k.startsWith(prefix)) continue;
      out.received += d.received || 0; out.replies += d.replies || 0;
    }
    return out;
  } catch { return { received: 0, replies: 0 }; }
}

// ---------- http helpers ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1_000_000) reject(new Error('body too large')); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  let file = path.join(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(WEB_DIR, 'index.html'); // SPA fallback
  }
  const ext = path.extname(file);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    // ----- auth -----
    if (p === '/api/auth/signup' && req.method === 'POST') {
      const { name, email, password, ref } = await readBody(req);
      const em = String(email || '').trim().toLowerCase();
      if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em) || String(password || '').length < 6)
        return sendJson(res, 400, { error: 'Please enter your name, a valid email, and a password of at least 6 characters' });
      if (users.some((u) => u.email === em)) return sendJson(res, 400, { error: 'This email is already registered — please log in' });
      const { salt, hash } = hashPassword(String(password));
      const user = {
        id: crypto.randomUUID(), name: String(name).trim(), email: em, salt, hash, createdAt: Date.now(),
        emailVerified: false, tokenVersion: 0, sessions: [], deniedSids: [], pushSubscription: null,
      };
      user.referralCode = user.id.replace(/-/g, '').slice(0, 8).toUpperCase();
      if (ref && users.some((u) => u.referralCode === String(ref).trim().toUpperCase())) user.referredBy = String(ref).trim().toUpperCase();
      users.push(user);
      const vToken = makeActionToken(user, 'verify');
      const sid = createSession(user, req);
      saveUsers();
      sendMail(req, em, 'Verify your Nomi WA Agent account',
        `Welcome to Nomi WA Agent!\n\nPlease verify your email by opening this link (valid for 1 hour):\n${baseUrl(req)}/?verify=${vToken}\n\nIf you did not sign up, you can ignore this email.`).catch(() => {});
      return sendJson(res, 200, { token: makeToken(user, sid), user: publicUser(user) });
    }
    if (p === '/api/auth/login' && req.method === 'POST') {
      const { email, password } = await readBody(req);
      const em = String(email || '').trim().toLowerCase();
      if (loginLimited(em)) return sendJson(res, 429, { error: 'Too many failed login attempts — please try again in 15 minutes' });
      const user = users.find((u) => u.email === em);
      if (!user || !checkPassword(user, String(password || ''))) {
        noteLoginFail(em);
        return sendJson(res, 401, { error: 'Email or password is incorrect' });
      }
      loginFails.delete(em);
      const sid = createSession(user, req);
      saveUsers();
      return sendJson(res, 200, { token: makeToken(user, sid), user: publicUser(user) });
    }
    if (p === '/api/auth/forgot' && req.method === 'POST') {
      const { email } = await readBody(req);
      const em = String(email || '').trim().toLowerCase();
      const user = users.find((u) => u.email === em);
      if (user) {
        const rToken = makeActionToken(user, 'reset');
        sendMail(req, em, 'Reset your Nomi WA Agent password',
          `A password reset was requested for your Nomi WA Agent account.\n\nOpen this link within 1 hour to choose a new password:\n${baseUrl(req)}/?reset=${rToken}\n\nIf you did not request this, you can ignore this email.`).catch(() => {});
      }
      // Same response either way — do not reveal whether the email exists.
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/auth/reset' && req.method === 'POST') {
      const { token, password } = await readBody(req);
      if (String(password || '').length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters' });
      const user = findByActionToken(token, 'reset');
      if (!user) return sendJson(res, 400, { error: 'This reset link is invalid or has expired' });
      const { salt, hash } = hashPassword(String(password));
      user.salt = salt; user.hash = hash;
      clearActionToken(user, 'reset');
      user.tokenVersion = (user.tokenVersion || 0) + 1; // sign out everywhere
      user.sessions = []; user.deniedSids = [];
      saveUsers();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/auth/verify' && req.method === 'POST') {
      const { token } = await readBody(req);
      const user = findByActionToken(token, 'verify');
      if (!user) return sendJson(res, 400, { error: 'This verification link is invalid or has expired' });
      user.emailVerified = true;
      clearActionToken(user, 'verify');
      saveUsers();
      return sendJson(res, 200, { ok: true });
    }

    // ----- account (login required, not agent-specific) -----
    if (p === '/api/me' && req.method === 'GET') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      return sendJson(res, 200, { user: publicUser(auth.user) });
    }
    if (p === '/api/me/sessions' && req.method === 'GET') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      const list = (auth.user.sessions || []).map((s) => ({ id: s.sid, createdAt: s.createdAt, userAgent: s.userAgent || '', current: s.sid === auth.payload.sid }));
      return sendJson(res, 200, { sessions: list.reverse() });
    }
    const sessMatch = p.match(/^\/api\/me\/sessions\/(.+)$/);
    if (sessMatch && req.method === 'DELETE') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      const sid = decodeURIComponent(sessMatch[1]);
      auth.user.deniedSids = [...(auth.user.deniedSids || []), sid];
      auth.user.sessions = (auth.user.sessions || []).filter((s) => s.sid !== sid);
      saveUsers();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/me/sessions/revoke-all' && req.method === 'POST') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      auth.user.tokenVersion = (auth.user.tokenVersion || 0) + 1;
      auth.user.sessions = []; auth.user.deniedSids = [];
      saveUsers();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/me/plan' && req.method === 'GET') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      const u = auth.user;
      const usage = { received: 0, replies: 0 };
      for (const slot of SLOT_KEYS) {
        if (!getRec(u.id, slot)) continue;
        const inst = instances.get(`${u.id}:${slot}`);
        const part = inst ? inst.usageThisMonth() : usageFromDisk(u.id, slot);
        usage.received += part.received; usage.replies += part.replies;
      }
      return sendJson(res, 200, {
        plan: 'Free',
        trialEndsAt: (u.createdAt || Date.now()) + 30 * 864e5,
        usageThisMonth: usage,
        limits: { messages: 150 },
        referralCount: users.filter((x) => x.referredBy && x.referredBy === u.referralCode).length,
        referralCode: referralCodeOf(u),
      });
    }
    if (p === '/api/announcements' && req.method === 'GET') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      return sendJson(res, 200, { announcements: announcements.filter((a) => a.active !== false) });
    }

    // ----- admin -----
    if (p.startsWith('/api/admin/')) {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      if (!isAdmin(auth.user)) return sendJson(res, 403, { error: 'Admin access required' });
      if (p === '/api/admin/overview' && req.method === 'GET') {
        const list = users.map((u) => {
          let hasAgent = false, status = 'none', messages = 0;
          for (const slot of SLOT_KEYS) {
            const rec = getRec(u.id, slot);
            if (!rec) continue;
            hasAgent = true;
            const inst = instances.get(`${u.id}:${slot}`);
            if (inst) { messages += inst.counters.messagesReceived || 0; if (slot === 1) status = inst.status; }
            else if (slot === 1) status = 'stopped';
          }
          return { name: u.name, email: u.email, createdAt: u.createdAt, verified: !!u.emailVerified, hasAgent, agentStatus: status, messages };
        });
        const totalAgents = list.filter((x) => x.hasAgent).length;
        return sendJson(res, 200, { users: list, totals: { users: list.length, agents: totalAgents, messages: list.reduce((n, x) => n + x.messages, 0) }, announcements });
      }
      if (p === '/api/admin/announcements' && req.method === 'POST') {
        const { text } = await readBody(req);
        if (!String(text || '').trim()) return sendJson(res, 400, { error: 'Announcement text is required' });
        const a = { id: crypto.randomUUID(), text: String(text).trim().slice(0, 500), createdAt: Date.now(), active: true };
        announcements.unshift(a);
        saveAnnouncements();
        return sendJson(res, 200, { announcement: a, announcements });
      }
      const annMatch = p.match(/^\/api\/admin\/announcements\/(.+)$/);
      if (annMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(annMatch[1]);
        const before = announcements.length;
        for (let i = announcements.length - 1; i >= 0; i--) if (announcements[i].id === id) announcements.splice(i, 1);
        saveAnnouncements();
        return sendJson(res, 200, { ok: announcements.length !== before, announcements });
      }
      return sendJson(res, 404, { error: 'not found' });
    }

    // ----- web push -----
    if (p === '/api/push/key' && req.method === 'GET') {
      if (!PUSH_ENABLED) return sendJson(res, 501, { error: 'Push notifications are not configured on this server' });
      return sendJson(res, 200, { publicKey: VAPID_PUBLIC });
    }
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      if (!PUSH_ENABLED) return sendJson(res, 501, { error: 'Push notifications are not configured on this server' });
      const sub = await readBody(req);
      if (!sub || !sub.endpoint) return sendJson(res, 400, { error: 'Invalid subscription' });
      auth.user.pushSubscription = sub;
      saveUsers();
      return sendJson(res, 200, { ok: true });
    }

    // ----- agent API (login required; optional X-Agent-Slot: 2 header) -----
    if (p.startsWith('/api/me/agent')) {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      const user = auth.user;
      const uid = user.id;
      const slot = slotOf(req);
      const ikey = `${uid}:${slot}`;

      if (p === '/api/me/agent' && req.method === 'GET') {
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent' && req.method === 'POST') {
        if (getRec(uid, slot)) return sendJson(res, 400, { error: 'Your agent already exists' });
        const b = await readBody(req);
        const pairingNumber = normalizeNumber(b.pairingNumber);
        if (!pairingNumber) return sendJson(res, 400, { error: 'Please enter a valid WhatsApp number' });
        const settings = {
          pairingNumber,
          ownerNumber: pairingNumber,
          allowlist: parseNumberList(b.allowlist),
          agentInstructions: String(b.agentInstructions || ''),
          geminiModel: 'gemini-3.5-flash-lite',
          autoReplyDelaySeconds: Math.min(3600, Math.max(0, parseInt(b.autoReplyDelaySeconds, 10) || 120)),
          rejectCalls: b.rejectCalls !== false,
          replyGroups: !!b.replyGroups,
          numbersMode: b.numbersMode === 'all' ? 'all' : 'specific',
          replyLanguage: ['english', 'urdu', 'roman', 'same'].includes(b.replyLanguage) ? b.replyLanguage : 'english',
          blockedNumbers: [],
          workingHoursEnabled: false, workingHoursFrom: '22:00', workingHoursTo: '08:00',
          profiles: { office: String(b.agentInstructions || ''), personal: '', night: '' },
          activeProfile: 'office',
          keywordRules: [],
          firstGreetingEnabled: false, firstGreetingText: '',
          faqs: [], lowConfidenceMode: false,
        };
        setRec(uid, slot, {
          settings,
          secrets: { geminiApiKey: String(b.geminiApiKey || '').trim(), openaiApiKey: '' },
          createdAt: Date.now(),
        });
        saveAgents();
        startInstance(uid, slot);
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent' && req.method === 'DELETE') {
        const inst = instances.get(ikey);
        if (inst) { await inst.stop(); instances.delete(ikey); }
        setRec(uid, slot, null);
        saveAgents();
        try { fs.rmSync(userAgentDir(uid, slot), { recursive: true, force: true }); } catch { /* ignore */ }
        return sendJson(res, 200, { ok: true });
      }
      const inst = instances.get(ikey);
      const rec = getRec(uid, slot);
      if (!rec) return sendJson(res, 404, { error: 'Agent not created yet' });
      if (p === '/api/me/agent/settings' && req.method === 'PUT') {
        const b = await readBody(req);
        const patch = {};
        for (const k of ['allowlist', 'agentInstructions', 'geminiModel', 'autoReplyDelaySeconds', 'rejectCalls', 'replyGroups', 'numbersMode', 'blockedNumbers', 'workingHoursEnabled', 'workingHoursFrom', 'workingHoursTo', 'replyLanguage', 'profiles', 'activeProfile', 'keywordRules', 'firstGreetingEnabled', 'firstGreetingText', 'faqs', 'lowConfidenceMode'])
          if (b[k] !== undefined) patch[k] = b[k];
        const secretsPatch = {};
        if (b.geminiApiKey) secretsPatch.geminiApiKey = String(b.geminiApiKey).trim();
        if (inst) inst.updateSettings(patch, secretsPatch);
        // Apply the same patch to the stored record so it survives restarts
        const tmp = new AgentInstance({ userId: uid, dir: userAgentDir(uid, slot), settings: JSON.parse(JSON.stringify(rec.settings)), secrets: { ...rec.secrets } });
        tmp.updateSettings(patch, secretsPatch);
        rec.settings = tmp.settings;
        rec.secrets = { geminiApiKey: tmp.cfg.geminiKey, openaiApiKey: tmp.cfg.openaiKey };
        saveAgents();
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent/pause' && req.method === 'POST') { inst?.setPaused(true); return sendJson(res, 200, { agent: serializeAgent(uid, slot) }); }
      if (p === '/api/me/agent/resume' && req.method === 'POST') { inst?.setPaused(false); return sendJson(res, 200, { agent: serializeAgent(uid, slot) }); }
      if (p === '/api/me/agent/restart' && req.method === 'POST') {
        if (inst) await inst.restart(); else startInstance(uid, slot);
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent/repair' && req.method === 'POST') {
        if (inst) await inst.repair(); else startInstance(uid, slot);
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent/logs' && req.method === 'GET') {
        const n = parseInt(url.searchParams.get('limit') || '200', 10) || 200;
        return sendJson(res, 200, { logs: inst ? inst.logs.slice(-n) : [] });
      }
      if (p === '/api/me/agent/test' && req.method === 'POST') {
        const b = await readBody(req);
        const i2 = inst || startInstance(uid, slot);
        const reply = await i2.testReply(String(b.message || ''));
        return sendJson(res, 200, { reply });
      }
      if (p === '/api/me/agent/backup' && req.method === 'GET') {
        let v2 = { daily: {}, convos: {}, activity: [], lastConnectedAt: 0, greeted: [] };
        if (inst) v2 = inst.v2;
        else { try { v2 = JSON.parse(fs.readFileSync(path.join(userAgentDir(uid, slot), 'v2.json'), 'utf8')); } catch { /* none yet */ } }
        // Settings only — API keys (secrets) are never exported.
        return sendJson(res, 200, { backup: { exportedAt: Date.now(), slot, settings: rec.settings, v2 } });
      }
      if (p === '/api/me/agent/backup/import' && req.method === 'POST') {
        const b = await readBody(req);
        const data = b.backup || b;
        if (data.settings && typeof data.settings === 'object') {
          const tmp = new AgentInstance({ userId: uid, dir: userAgentDir(uid, slot), settings: JSON.parse(JSON.stringify(rec.settings)), secrets: { ...rec.secrets } });
          tmp.updateSettings(data.settings, {});
          rec.settings = tmp.settings;
          if (inst) inst.updateSettings(data.settings, {});
          saveAgents();
        }
        if (data.v2 && typeof data.v2 === 'object') {
          if (inst) { await inst.stop(); instances.delete(ikey); }
          fs.mkdirSync(userAgentDir(uid, slot), { recursive: true });
          fs.writeFileSync(path.join(userAgentDir(uid, slot), 'v2.json'), JSON.stringify(data.v2));
          startInstance(uid, slot);
        }
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent/report' && req.method === 'GET') {
        const i2 = inst || startInstance(uid, slot);
        const range = url.searchParams.get('range') === 'week' ? 'week' : 'today';
        return sendJson(res, 200, { report: i2 ? i2.report(range) : { range, received: 0, replies: 0, calls: 0, needsReply: 0, topContacts: [], pendingCount: 0 } });
      }
      if (p === '/api/me/agent/search' && req.method === 'GET') {
        const i2 = inst || startInstance(uid, slot);
        return sendJson(res, 200, { conversations: i2 ? i2.searchConversations(url.searchParams.get('q') || '') : [] });
      }
      if (p === '/api/me/agent/conversations' && req.method === 'GET') {
        return sendJson(res, 200, { conversations: inst ? inst.listConversations() : [] });
      }
      if (p === '/api/me/agent/block' && req.method === 'POST') {
        const b = await readBody(req);
        const num = normalizeNumber(b.number);
        if (!num) return sendJson(res, 400, { error: 'Valid number required' });
        const cur = new Set(rec.settings.blockedNumbers || []);
        if (b.block) cur.add(num); else cur.delete(num);
        if (inst) inst.updateSettings({ blockedNumbers: [...cur] });
        else rec.settings.blockedNumbers = [...cur];
        saveAgents();
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      const seenMatch = p.match(/^\/api\/me\/agent\/conversations\/(.+)\/seen$/);
      if (seenMatch && req.method === 'POST') {
        inst?.markSeen(decodeURIComponent(seenMatch[1]));
        return sendJson(res, 200, { ok: true });
      }
      const metaMatch = p.match(/^\/api\/me\/agent\/conversations\/(.+)\/meta$/);
      if (metaMatch && req.method === 'POST') {
        if (!inst) return sendJson(res, 404, { error: 'Conversation not found' });
        const b = await readBody(req);
        const patch = {};
        if (b.note !== undefined) patch.note = b.note;
        if (b.tags !== undefined) patch.tags = b.tags;
        if (b.pinned !== undefined) patch.pinned = b.pinned;
        const ok = inst.setConvoMeta(decodeURIComponent(metaMatch[1]), patch);
        if (!ok) return sendJson(res, 404, { error: 'Conversation not found' });
        return sendJson(res, 200, { ok: true, conversation: inst.conversationDetail(decodeURIComponent(metaMatch[1])) });
      }
      const reminderMatch = p.match(/^\/api\/me\/agent\/conversations\/(.+)\/reminder$/);
      if (reminderMatch && req.method === 'POST') {
        if (!inst) return sendJson(res, 404, { error: 'Conversation not found' });
        const b = await readBody(req);
        const ok = inst.setConvoMeta(decodeURIComponent(reminderMatch[1]), { reminderAt: b.at ? Number(b.at) : 0 });
        if (!ok) return sendJson(res, 404, { error: 'Conversation not found' });
        return sendJson(res, 200, { ok: true, conversation: inst.conversationDetail(decodeURIComponent(reminderMatch[1])) });
      }
      const convoMatch = p.match(/^\/api\/me\/agent\/conversations\/(.+)$/);
      if (convoMatch && req.method === 'GET') {
        const detail = inst ? inst.conversationDetail(decodeURIComponent(convoMatch[1])) : null;
        if (!detail) return sendJson(res, 404, { error: 'Conversation not found' });
        return sendJson(res, 200, { conversation: detail });
      }
      return sendJson(res, 404, { error: 'not found' });
    }

    if (p === '/api/health') {
      const agentCount = Object.values(agents).reduce((n, e) => n + (e && e.primary ? 1 : 0) + (e && e.second ? 1 : 0), 0);
      return sendJson(res, 200, { ok: true, users: users.length, agents: agentCount });
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
    if (req.method === 'GET') return serveStatic(req, res, p);
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Nomi SaaS server running: http://localhost:${PORT} (DATA_DIR: ${DATA_DIR})`);
  // Restart all previously created agents (both slots)
  let n = 0;
  for (const uid of Object.keys(agents)) {
    for (const slot of SLOT_KEYS) {
      if (getRec(uid, slot)) { const i = n++; setTimeout(() => startInstance(uid, slot), 1000 * (i + 1)); }
    }
  }
  if (n) console.log(`${n} saved agent(s) restarting…`);
});
