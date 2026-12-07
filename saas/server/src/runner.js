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
import QRCode from 'qrcode';
import { AgentInstance, parseNumberList, normalizeNumber, pairingFailReason, pairingCodeBackoffMs, PAIRING_CODE_RETRY } from './agent.js';
import { CallEngine } from './callengine.js';
import { loadZapo, buildWaClient, nodeOk, MIN_NODE_MAJOR } from './zapoclient.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, '..', '..', 'web');
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, '..', 'data');
const PORT = parseInt(process.env.PORT || '8080', 10) || 8080;
fs.mkdirSync(DATA_DIR, { recursive: true });
console.log(`DATA_DIR: ${DATA_DIR}`);

// ---------- crash safety ----------
// This is a multi-tenant server: one tenant's async error must not take the
// whole process (and every other tenant's agent) down. Tradeoff: we log and
// keep running instead of crash-restarting, which can mask a genuinely broken
// state — but a full outage for all tenants is worse, and hard crashes still
// exit normally for the supervisor to restart.
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', (e && e.message) || e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', (e && e.message) || e));

// ---------- tiny JSON store ----------
// Writes are atomic: write to <file>.tmp, fsync, keep the previous good
// contents as <file>.bak, then rename over the target — a crash mid-write
// can no longer truncate the live file. On load, a corrupt main file falls
// back to the .bak instead of silently starting from empty data.
function loadJson(file, dflt) {
  const target = path.join(DATA_DIR, file);
  try { return JSON.parse(fs.readFileSync(target, 'utf8')); } catch (e) {
    try {
      const bak = JSON.parse(fs.readFileSync(target + '.bak', 'utf8'));
      console.error(`*** WARNING: ${file} was corrupt/unreadable (${e.message}); recovered from ${file}.bak ***`);
      return bak;
    } catch {
      if (fs.existsSync(target)) console.error(`*** ERROR: ${file} is corrupt and no valid .bak exists — starting with default data. DATA MAY BE LOST. ***`);
      return dflt;
    }
  }
}
function saveJson(file, obj) {
  const target = path.join(DATA_DIR, file);
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  const fd = fs.openSync(tmp, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { if (fs.existsSync(target)) fs.copyFileSync(target, target + '.bak'); } catch { /* backup is best-effort */ }
  fs.renameSync(tmp, target);
}
const users = loadJson('users.json', []); // {id,name,email,salt,hash,createdAt,...}
const agents = loadJson('agents.json', {}); // userId -> {primary: rec|null, second: rec|null}; rec = {settings, secrets, createdAt}
const announcements = loadJson('announcements.json', []); // {id,text,createdAt,active}
const meta = loadJson('meta.json', {}); // one-time migration flags etc.
const saveUsers = () => saveJson('users.json', users);
const saveAgents = () => saveJson('agents.json', agents);
const saveAnnouncements = () => saveJson('announcements.json', announcements);
const saveMeta = () => saveJson('meta.json', meta);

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

// One-time cutover to pairing-only "Login with WhatsApp" (the self-chat
// login-code flow was removed in favour of pairing for everyone). Every
// existing dashboard session is revoked ONCE — except the product
// owner's — so all other users sign in again through the new pairing
// flow and get set up on it. Only login sessions are cleared, using the
// same revocation as "sign out everywhere" (tokenVersion bump + session
// wipe, so old tokens stop validating immediately). Agents, auth,
// plans, credits and all other user data are NOT touched. The meta flag
// makes this run exactly once: sessions created after the cutover
// survive later restarts.
{
  const CUTOVER_OWNER_WA = '923110907679';
  const CUTOVER_OWNER_EMAIL = 'inoxentnomi62@gmail.com';
  if (!meta.pairingLoginCutoverV1) {
    let revoked = 0;
    for (const u of users) {
      const isOwner = u.waNumber === CUTOVER_OWNER_WA || String(u.email || '').toLowerCase() === CUTOVER_OWNER_EMAIL;
      if (isOwner) continue;
      u.tokenVersion = (u.tokenVersion || 0) + 1;
      u.sessions = [];
      u.deniedSids = [];
      revoked++;
    }
    if (revoked) saveUsers();
    meta.pairingLoginCutoverV1 = Date.now();
    saveMeta();
    console.log(`Pairing-login cutover: revoked dashboard sessions for ${revoked} user(s); the owner's sessions were preserved`);
  }
}

// ---------- admin ----------
// Being on the ADMIN_EMAILS list only makes a user ELIGIBLE for admin. The
// admin API additionally requires the ADMIN_PIN: POST /api/admin/unlock with
// the correct PIN marks the caller's current session adminUnlocked. This
// stops "whoever registers the owner's email first becomes admin" — a
// squatter still lacks the PIN, which lives only in the server env.
const ADMIN_EMAILS = new Set(String(process.env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));
const isAdmin = (user) => !!user && ADMIN_EMAILS.has(String(user.email || '').toLowerCase());
const ADMIN_PIN = process.env.ADMIN_PIN || '';
function pinMatches(pin) {
  if (!ADMIN_PIN) return false; // fail closed when no PIN is configured
  // Compare SHA-256 digests so timingSafeEqual always sees equal lengths.
  const a = crypto.createHash('sha256').update(String(pin || '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}
function sessionOf(auth) {
  if (!auth || !auth.payload || !auth.payload.sid) return null;
  return (auth.user.sessions || []).find((s) => s.sid === auth.payload.sid) || null;
}
const adminUnlocked = (auth) => { const s = sessionOf(auth); return !!(s && s.adminUnlocked); };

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
  return { name: user.name, email: user.email || null, waNumber: user.waNumber || null, isAdmin: isAdmin(user), emailVerified: !!user.emailVerified, referralCode: referralCodeOf(user) };
}
function findUserByWa(number) {
  const n = normalizeNumber(number);
  if (!n) return null;
  return users.find((u) => u.waNumber && u.waNumber === n) || null;
}
// Referral: when `ref` names an existing user's referral code, record it on
// the new user and pay the referrer +50 credits — once, at signup. Used by
// both the email signup and the WhatsApp pairing signup so the rules can
// never drift apart. referredBy can only name an already-existing user, so
// self-referral cannot occur; the id check is belt-and-braces.
function applyReferral(user, ref) {
  const code = String(ref || '').trim().toUpperCase();
  if (!code) return;
  const referrer = users.find((u) => u.referralCode === code);
  if (!referrer || referrer.id === user.id) return;
  user.referredBy = code;
  const rp = ensurePlan(referrer);
  rp.credits += REFERRAL_BONUS;
  rp.referralCreditsEarned = (rp.referralCreditsEarned || 0) + REFERRAL_BONUS;
}

// ---------- plans & credits ----------
// One credit = one automated reply sent by a user's agent (AI, FAQ or
// keyword-rule reply), shared across both of the user's agent slots.
// New users get a free subscription: 150 credits for 30 days. While the
// launch promo runs, (re)subscribing costs nothing. A referral pays the
// referrer +50 credits when the referred account signs up. At a zero
// balance the owner can watch a (test) ad for +5 credits, at most 3 times
// in any rolling 7-day window.
const PLAN_ALLOTMENT = 150;
const SUB_MS = 30 * 864e5;
const REFERRAL_BONUS = 50;
const AD_GRANT_CREDITS = 5;
const AD_MAX_PER_WEEK = 3;
const WEEK_MS = 7 * 864e5;
function ensurePlan(user) {
  if (!user.plan || typeof user.plan !== 'object' || typeof user.plan.credits !== 'number') {
    const now = Date.now();
    user.plan = { credits: PLAN_ALLOTMENT, subStartedAt: now, subExpiresAt: now + SUB_MS, adGrants: [], referralCreditsEarned: 0 };
    saveUsers();
  }
  if (!Array.isArray(user.plan.adGrants)) user.plan.adGrants = [];
  return user.plan;
}
// Read-only plan snapshot for the admin overview: reports the stored
// balance (or the new-user defaults when no plan exists yet) WITHOUT
// initialising or persisting anything — an admin merely VIEWING the
// panel must never mutate a user's plan.
function peekPlan(user) {
  const p = user && user.plan && typeof user.plan === 'object' && typeof user.plan.credits === 'number' ? user.plan : null;
  if (!p) return { credits: PLAN_ALLOTMENT, subActive: false, subExpiresAt: 0 };
  return { credits: p.credits, subActive: (p.subExpiresAt || 0) > Date.now(), subExpiresAt: p.subExpiresAt || 0 };
}
function adsUsedThisWeek(plan) {
  const cutoff = Date.now() - WEEK_MS;
  plan.adGrants = plan.adGrants.filter((t) => typeof t === 'number' && t > cutoff);
  return plan.adGrants.length;
}
function planResponse(user) {
  const plan = ensurePlan(user);
  return {
    plan: 'Free',
    credits: plan.credits,
    subActive: plan.subExpiresAt > Date.now(),
    subStartedAt: plan.subStartedAt,
    subExpiresAt: plan.subExpiresAt,
    monthlyAllotment: PLAN_ALLOTMENT,
    adsUsedThisWeek: adsUsedThisWeek(plan),
    adsMaxPerWeek: AD_MAX_PER_WEEK,
    referralCount: users.filter((x) => x.referredBy && x.referredBy === user.referralCode).length,
    referralCode: referralCodeOf(user),
    referralLink: `${baseUrl()}/?ref=${referralCodeOf(user)}`,
    referralCreditsEarned: plan.referralCreditsEarned || 0,
  };
}

// ---------- rate limiting (in memory) ----------
// Login failures are keyed by email+IP: keying by email alone let anyone
// lock a victim out of their own account by failing logins as them.
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || (req.socket && req.socket.remoteAddress) || 'unknown';
}
const loginFails = new Map(); // `${email}|${ip}` -> {count, windowStart}
const loginKey = (email, ip) => `${email}|${ip}`;
function loginLimited(email, ip) {
  const e = loginFails.get(loginKey(email, ip));
  return !!e && e.count >= 10 && Date.now() - e.windowStart < 15 * 60 * 1000;
}
function noteLoginFail(email, ip) {
  const key = loginKey(email, ip);
  const now = Date.now();
  const e = loginFails.get(key);
  if (!e || now - e.windowStart >= 15 * 60 * 1000) loginFails.set(key, { count: 1, windowStart: now });
  else e.count++;
}
// Generic fixed-window counter; returns true when this hit exceeds the max.
function hitLimit(map, key, max, windowMs) {
  const now = Date.now();
  const e = map.get(key);
  if (!e || now - e.windowStart >= windowMs) { map.set(key, { count: 1, windowStart: now }); return false; }
  e.count++;
  return e.count > max;
}
const forgotByEmail = new Map(); // email -> {count, windowStart} (max 3/hour)
const forgotByIp = new Map(); // ip -> {count, windowStart} (max 10/hour)

// ---------- mail (Resend if configured, else data/outbox.json) ----------
// Links in emails are built ONLY from APP_BASE_URL — never from request
// headers. Host / x-forwarded-proto are attacker-controlled, and building a
// reset link from them lets anyone poison a victim's reset email so the
// link (and its live token) lands on the attacker's domain.
const APP_BASE_URL = String(process.env.APP_BASE_URL || '').replace(/\/+$/, '');
if (!APP_BASE_URL) console.log('WARNING: APP_BASE_URL is not set — email verify/reset links will be path-only (/?reset=...). Set APP_BASE_URL to the public site URL.');
function baseUrl() {
  return APP_BASE_URL; // '' when unset → path-only links like "/?reset=TOKEN"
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
  // Log only recipient + subject — mail bodies contain live verify/reset
  // links and must never land in server console logs.
  console.log(`[mail → outbox] to=${to} subject="${subject}"`);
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
// Console-log identity for an agent instance: the account email if it
// has one, else its WhatsApp number, else the raw id — enough for the
// operator to tell the agents apart in the host logs. Identifiers only,
// per the redaction policy (see AgentInstance.clog).
function agentLabel(userId) {
  const u = users.find((x) => x.id === userId);
  return (u && (u.email || u.waNumber)) || userId;
}
function startInstance(userId, slot = 1, reason = 'start') {
  const rec = getRec(userId, slot);
  if (!rec) return null;
  // The agent asks for its pairing code with settings.pairingNumber; a
  // record missing that field (legacy / partially-written settings)
  // would sit in pairing state forever without ever requesting a code —
  // silently, since requestPairingCodeOnce just returns. The account's
  // proven WhatsApp number is the same value every creation path writes
  // there (and what promotePending syncs on re-link): backfill from it.
  if (!rec.settings.pairingNumber) {
    const u = users.find((x) => x.id === userId);
    if (u && u.waNumber) {
      rec.settings.pairingNumber = u.waNumber;
      if (!rec.settings.ownerNumber) rec.settings.ownerNumber = u.waNumber;
      saveAgents();
    }
  }
  const key = `${userId}:${slot}`;
  let inst = instances.get(key);
  if (inst) return inst;
  inst = new AgentInstance({
    userId,
    dir: userAgentDir(userId, slot),
    settings: rec.settings,
    secrets: rec.secrets,
    slot,
    label: agentLabel(userId),
  });
  inst.startReason = reason;
  inst.onImportant = () => {
    const u = users.find((x) => x.id === userId);
    if (u) sendPush(u, 'Nomi WA Agent', 'A conversation was marked important and needs your attention.');
  };
  // waNumber backfill: the connected number IS the account identity for
  // "Login with WhatsApp". Filled in on every connect (which also covers
  // the boot-time reconnects) whenever it is still empty.
  inst.onConnected = (num) => {
    const u = users.find((x) => x.id === userId);
    if (u && !u.waNumber && num) { u.waNumber = num; saveUsers(); }
  };
  // Credit system: the gate is consulted before every automated reply and
  // the charge lands right after a successful send. The balance lives on
  // the user record, so both agent slots share one wallet.
  inst.creditGate = () => {
    const u = users.find((x) => x.id === userId);
    return !!u && ensurePlan(u).credits > 0;
  };
  inst.creditCharge = () => {
    const u = users.find((x) => x.id === userId);
    if (!u) return;
    const plan = ensurePlan(u);
    plan.credits = Math.max(0, plan.credits - 1);
    saveUsers();
  };
  // Call engine (callengine.js): attaches to THIS instance's zapo client
  // — chat and calls share the one linked device / one pairing. Created
  // eagerly (not only when call answering is on) so the "Reject calls"
  // chat setting also works while answering is off. The instance
  // attaches it to every fresh client it builds (see agent.js connect()).
  const eng = ensureCallEngine(userId, slot);
  inst.attachCallEngine(eng);
  instances.set(key, inst);
  if (rec.loggedOut) {
    // Dashboard logout ended this WhatsApp session (auth wiped). Keep
    // the instance parked in 'logged_out' — above all at boot, where a
    // plain start() would recreate the auth dir and go hunting for a
    // pairing the user never asked for. The session only comes back
    // when the user re-links (pairing login RELINK, repair, restart).
    inst.status = 'logged_out';
    inst.log('Agent is logged out — log in and re-link WhatsApp to resume');
    return inst;
  }
  inst.start().catch((e) => inst.log('Start error:', e.message));
  return inst;
}

// ---------- WhatsApp call engines (callengine.js, one per user+slot) ----------
// The engine owns NO session: it attaches to the agent instance's single
// zapo client (one linked device for chat + calls). The call log is
// <agentDir>/calls-log.json, newest first, capped at 100 entries.
const callEngines = new Map(); // `${userId}:${slot}` -> CallEngine
function callLogPath(userId, slot) {
  return path.join(userAgentDir(userId, slot), 'calls-log.json');
}
function readCallLog(userId, slot) {
  try {
    const raw = JSON.parse(fs.readFileSync(callLogPath(userId, slot), 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}
function appendCallLog(userId, slot, entry) {
  try {
    const log = readCallLog(userId, slot);
    log.unshift(entry);
    if (log.length > 100) log.length = 100;
    fs.mkdirSync(userAgentDir(userId, slot), { recursive: true });
    fs.writeFileSync(callLogPath(userId, slot), JSON.stringify(log));
  } catch { /* call log is best-effort */ }
}
function ensureCallEngine(userId, slot = 1) {
  const key = `${userId}:${slot}`;
  let eng = callEngines.get(key);
  if (eng) return eng;
  const liveSettings = () => {
    const inst = instances.get(key);
    if (inst) return inst.settings;
    const rec = getRec(userId, slot);
    return rec ? rec.settings : {};
  };
  const liveCfg = () => {
    const inst = instances.get(key);
    if (inst) return inst.cfg;
    const rec = getRec(userId, slot);
    const s = rec ? rec.settings : {};
    return {
      geminiKey: rec ? (rec.secrets.geminiApiKey || '') : '',
      openaiKey: rec ? (rec.secrets.openaiApiKey || '') : '',
      model: s.geminiModel || 'gemini-3.5-flash-lite',
      instructions: (s.profiles && s.profiles[s.activeProfile]) || s.agentInstructions || '',
      language: s.replyLanguage || 'english',
      lowConfidence: !!s.lowConfidenceMode,
    };
  };
  eng = new CallEngine({
    userId,
    slot,
    label: agentLabel(userId),
    settings: liveSettings,
    aiCfg: liveCfg,
    ownerName: () => {
      const u = users.find((x) => x.id === userId);
      return (u && u.name) || '';
    },
    isConnected: () => {
      const inst = instances.get(key);
      return !!inst && inst.status === 'connected';
    },
    agentNumber: () => {
      const inst = instances.get(key);
      return inst ? inst.number : '';
    },
    rejectCalls: () => {
      const inst = instances.get(key);
      if (inst) return !!inst.settings.rejectCalls;
      const rec = getRec(userId, slot);
      return !!(rec && rec.settings.rejectCalls);
    },
    onRejected: (callerDigits) => {
      const inst = instances.get(key);
      if (!inst) return;
      inst.counters.callsRejected++;
      inst.bumpDaily('calls');
      inst.pushActivity(`Call rejected from ${callerDigits || 'unknown'}`);
    },
    log: (line) => {
      const inst = instances.get(key);
      if (inst) inst.log(line);
      else console.log(`[calls] user=${agentLabel(userId)} slot=${slot} ${line}`);
    },
    activity: (text) => { const inst = instances.get(key); if (inst) inst.pushActivity(text); },
    appendCallLog: (entry) => appendCallLog(userId, slot, entry),
    bumpCalls: () => { const inst = instances.get(key); if (inst) inst.bumpDaily('calls'); },
  });
  callEngines.set(key, eng);
  return eng;
}
// Status payload for the dashboard card + GET /api/me/agent/calls.
function callsStatus(userId, slot = 1) {
  const rec = getRec(userId, slot);
  const s = rec ? rec.settings : {};
  const eng = callEngines.get(`${userId}:${slot}`);
  const base = eng ? eng.serialize() : {
    status: s.callsEnabled ? 'unpaired' : 'disabled',
    pairingCode: null,
    number: '',
    lastError: null,
    nodeOk: nodeOk(),
  };
  return {
    ...base,
    enabled: !!s.callsEnabled,
    answerDelaySeconds: s.callAnswerDelaySeconds ?? 10,
    maxCallSeconds: s.callMaxSeconds ?? 120,
    recentCalls: readCallLog(userId, slot).slice(0, 10),
  };
}
// The engine has no client of its own: it attaches to the agent
// instance's shared zapo client. "Sync" after a settings/restart/repair
// change = make sure the engine exists and is attached to the instance's
// current client (attach is idempotent; the agent also attaches the
// engine itself whenever it builds a fresh client).
function syncCallEngine(userId, slot = 1) {
  const key = `${userId}:${slot}`;
  const eng = ensureCallEngine(userId, slot);
  const inst = instances.get(key);
  if (inst) inst.attachCallEngine(eng);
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
    callsEnabled: !!rec.settings.callsEnabled,
    callAnswerDelaySeconds: rec.settings.callAnswerDelaySeconds ?? 10,
    callMaxSeconds: rec.settings.callMaxSeconds ?? 120,
  };
}
function serializeAgent(userId, slot = 1) {
  const inst = instances.get(`${userId}:${slot}`);
  if (inst) {
    const out = inst.serialize();
    out.calls = callsStatus(userId, slot);
    return out;
  }
  const rec = getRec(userId, slot);
  if (!rec) return null;
  return {
    status: 'stopped', number: '', pairingCode: null, qr: null, aiMode: rec.secrets.geminiApiKey ? 'gemini' : 'local',
    paused: false, counters: { messagesReceived: 0, repliesSent: 0, callsRejected: 0 }, uptimeSeconds: 0,
    settings: defaultSettingsSerialize(rec),
    session: { connected: false, lastConnectedAt: 0 }, unreadTotal: 0,
    stats: { today: { received: 0, replies: 0, calls: 0, needsReply: 0 }, last7: [], busiest: null }, activity: [],
    calls: callsStatus(userId, slot),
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

// ---------- Login with WhatsApp (pairing = identity) ----------
// Linking a WhatsApp number IS the signup/login: completing a pairing
// requires the physical phone, so the connected number is a proven
// identity and becomes the account identity (user.waNumber).
//   POST /api/auth/wa/start ALWAYS creates a temporary pairing session
//   in data/pending/<id>/ — there is no code/OTP path. What happens on
//   a verified connect depends on the account's agent state (see
//   promotePending): PROOF (agent already connected — token issued, the
//   temporary link logs itself out, the running agent untouched),
//   RELINK (agent offline — the paired auth becomes the agent's auth),
//   or NEW (no account — one is created with the paired auth).
//   Email/password auth remains fully available as the fallback.
const WA_PAIR_TTL_MS = 10 * 60 * 1000;
// Known-good WA client version — first candidate for pending pairing
// connections; the fetched latest is only the second candidate (see
// (zapo's recoverFromClientTooOld handles WA version rejections inside
// the client — there is no version rotation here anymore.)
const PENDING_DIR = path.join(DATA_DIR, 'pending');
const waPending = new Map(); // id -> pairing session
const digitsOf = (jid = '') => String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');
const waStartByNumber = new Map();
const waStartByIp = new Map();

async function closePendingClient(sess) {
  const client = sess.client;
  sess.client = null;
  sess.wiredClient = null;
  if (client) { try { await client.disconnect(); } catch { /* ignore */ } }
}
function failPending(sess, msg) {
  if (sess.state !== 'waiting') return;
  sess.state = 'error';
  sess.error = msg;
  if (sess.timer) { clearTimeout(sess.timer); sess.timer = null; }
  if (sess.codeRetryTimer) { clearTimeout(sess.codeRetryTimer); sess.codeRetryTimer = null; }
  void closePendingClient(sess);
  try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}
function expirePending(sess) {
  if (sess.state !== 'waiting') return;
  sess.state = 'expired';
  if (sess.timer) { clearTimeout(sess.timer); sess.timer = null; }
  if (sess.codeRetryTimer) { clearTimeout(sess.codeRetryTimer); sess.codeRetryTimer = null; }
  void closePendingClient(sess);
  try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}
function defaultAgentSettings(number) {
  // Same defaults as POST /api/me/agent, with the owner's own number as
  // the pairing number and the (single-entry) allowlist.
  return {
    pairingNumber: number,
    ownerNumber: number,
    allowlist: [number],
    agentInstructions: '',
    geminiModel: 'gemini-3.5-flash-lite',
    autoReplyDelaySeconds: 120,
    rejectCalls: true,
    replyGroups: false,
    numbersMode: 'specific',
    replyLanguage: 'english',
    blockedNumbers: [],
    workingHoursEnabled: false, workingHoursFrom: '22:00', workingHoursTo: '08:00',
    profiles: { office: '', personal: '', night: '' },
    activeProfile: 'office',
    keywordRules: [],
    firstGreetingEnabled: false, firstGreetingText: '',
    faqs: [], lowConfidenceMode: false,
    callsEnabled: false, callAnswerDelaySeconds: 10, callMaxSeconds: 120,
  };
}
// Runs when a pending pairing connection opens with a VERIFIED number.
// Three cases, decided by the resolved user's agent state right now:
//   PROOF  — the user exists and their slot-1 agent is connected: the
//            pairing was only proof of number ownership. Mint a token,
//            then (in the background) log the TEMPORARY socket out and
//            delete its auth dir, so no stray linked device remains on
//            the user's phone. The running agent instance and its auth
//            dir are not stopped, restarted or touched in any way.
//   RELINK — the user exists but the agent is not connected: promote
//            the pending auth over the agent's auth dir, restart the
//            instance, mint a token.
//   NEW    — no account yet: create it (waNumber identity, referral,
//            free plan), create the agent with the paired auth, mint a
//            token.
async function promotePending(sess) {
  sess.state = 'connecting'; // status endpoint reports this as 'waiting'
  if (sess.codeRetryTimer) { clearTimeout(sess.codeRetryTimer); sess.codeRetryTimer = null; }
  const number = sess.number;
  try {
    let user = findUserByWa(number);
    if (user) {
      const inst = instances.get(`${user.id}:1`);
      if (inst && inst.status === 'connected') {
        // ----- PROOF: hands off the running agent -----
        sess.isNew = false;
        sess.userId = user.id;
        const sid = createSession(user, { headers: {} });
        saveUsers();
        sess.token = makeToken(user, sid);
        sess.userPublic = publicUser(user);
        sess.state = 'connected';
        // Background cleanup of the temporary link: logout removes the
        // linked device from the phone; then the temp auth dir goes.
        // The session is already 'connected', so the pairing client's
        // own close handler ignores anything the logout triggers.
        const tmpClient = sess.client;
        sess.client = null;
        sess.wiredClient = null;
        (async () => {
          try { if (tmpClient) await tmpClient.logout(); } catch { /* ignore */ }
          try { if (tmpClient) await tmpClient.disconnect(); } catch { /* ignore */ }
          try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch { /* ignore */ }
        })();
        return;
      }
    }
    sess.isNew = !user;
    if (!user) {
      user = {
        id: crypto.randomUUID(),
        name: sess.pushName || number,
        email: null, salt: null, hash: null,
        waNumber: number,
        createdAt: Date.now(),
        emailVerified: false, tokenVersion: 0, sessions: [], deniedSids: [], pushSubscription: null,
      };
      user.referralCode = user.id.replace(/-/g, '').slice(0, 8).toUpperCase();
      users.push(user);
      ensurePlan(user); // free subscription: 150 credits for 30 days
      applyReferral(user, sess.ref);
    }
    if (!user.waNumber) user.waNumber = number;
    sess.userId = user.id;

    // Never two running instances for the same user+slot: stop the
    // current one before swapping its auth underneath it.
    const ikey = `${user.id}:1`;
    const existing = instances.get(ikey);
    if (existing) { await existing.stop(); instances.delete(ikey); }

    // Promote the pending zapo store over the user's agent auth dir.
    // The pending client is disconnected FIRST so its sqlite store is
    // fully flushed before the directory moves.
    const userDir = userAgentDir(user.id, 1);
    const targetAuth = path.join(userDir, 'wa_auth');
    fs.mkdirSync(userDir, { recursive: true });
    await closePendingClient(sess);
    try { fs.rmSync(targetAuth, { recursive: true, force: true }); } catch { /* ignore */ }
    if (fs.existsSync(sess.authDir)) {
      try { fs.renameSync(sess.authDir, targetAuth); }
      catch {
        try { fs.cpSync(sess.authDir, targetAuth, { recursive: true }); fs.rmSync(sess.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch { /* ignore */ }

    const rec = getRec(user.id, 1);
    if (!rec) {
      setRec(user.id, 1, { settings: defaultAgentSettings(number), secrets: { geminiApiKey: '', openaiApiKey: '' }, createdAt: Date.now() });
      saveAgents();
    } else {
      // A completed pairing IS the re-link: if a dashboard logout ended
      // this agent's session, that state ends here — the promoted auth
      // below is the agent's live session again.
      if (rec.loggedOut) { delete rec.loggedOut; saveAgents(); }
      if (rec.settings.pairingNumber !== number) {
        // The account re-linked with a (new) number — the agent follows it.
        rec.settings.pairingNumber = number;
        rec.settings.ownerNumber = number;
        saveAgents();
      }
    }
    const sid = createSession(user, { headers: {} });
    saveUsers();
    startInstance(user.id, 1, sess.isNew ? 'new' : 'relink');
    sess.token = makeToken(user, sid);
    sess.userPublic = publicUser(user);
    sess.state = 'connected';
  } catch (e) {
    sess.state = 'error';
    sess.error = 'Something went wrong while finishing your login. Please try again.';
    void closePendingClient(sess);
    try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
// One pending pairing connection (zapo-js — the same client stack as the
// agent). Same discipline as AgentInstance: the pairing code is requested
// only on the auth_qr event, and transient closes never kill the session
// — WhatsApp cycles QRs every couple of minutes while the user reads the
// steps. zapo has no auto-reconnect, so the close handler re-calls
// connectPending (which re-invokes client.connect() on the same client,
// or builds a fresh one after a store wipe).
// Same discipline as the agent flow (see AgentInstance
// .requestPairingCodeOnce): SINGLE-FLIGHT requests, an exponential
// backoff gate every trigger respects (30s → 60s → 120s → 240s → 300s
// cap), and a 15-minute cooldown after 6 consecutive failures — a
// rejected request (e.g. WhatsApp's 429 rate-overlimit on the companion
// hello) must never be re-asked by the next auth_qr rotation a second
// later, which is exactly how stacked attempts kept the production
// rate limit alive on 2026-12-07. Failures are logged to the console
// WITH their reason: a pending login has no dashboard log of its own,
// so a silent catch left the operator blind. (The session's 10-minute
// TTL usually expires before the ladder runs out — the ladder's job
// here is to stop the hammering, not to outlive the session.)
function notePendingCodeSuccess(sess) {
  sess.codeFailures = 0;
  sess.codeNextAttemptAt = 0;
  sess.codeCooldownUntil = 0;
  if (sess.codeRetryTimer) { clearTimeout(sess.codeRetryTimer); sess.codeRetryTimer = null; }
}
function notePendingCodeFailure(sess, client) {
  sess.codeRequested = false;
  sess.codeFailures++;
  if (sess.codeFailures >= PAIRING_CODE_RETRY.maxFailures) {
    sess.codeFailures = 0;
    sess.codeCooldownUntil = Date.now() + PAIRING_CODE_RETRY.cooldownMs;
    sess.codeNextAttemptAt = sess.codeCooldownUntil;
    console.log(`[wa-login] number=${sess.number} event=pairing via=code_cooldown`);
  } else {
    sess.codeNextAttemptAt = Date.now() + pairingCodeBackoffMs(sess.codeFailures);
  }
  schedulePendingCodeRetry(sess, client);
}
// A close invalidates any in-flight request (its late settlement must
// not run the bookkeeping); backoff/cooldown survive — the rate limit
// is per number, not per socket.
function invalidatePendingCodeAttempt(sess) {
  sess.codeAttemptSeq++;
  sess.codeInFlight = false;
  sess.codeRequested = false;
  sess.codeNextAttemptAt = 0;
}
function schedulePendingCodeRetry(sess, client) {
  if (sess.codeRetryTimer) { clearTimeout(sess.codeRetryTimer); sess.codeRetryTimer = null; }
  const gate = Math.max(sess.codeCooldownUntil || 0, sess.codeNextAttemptAt || 0);
  const delay = Math.max(0, gate - Date.now());
  sess.codeRetryTimer = setTimeout(() => {
    sess.codeRetryTimer = null;
    if (sess.state !== 'waiting' || sess.client !== client || sess.clientStale) return;
    requestPendingCode(sess, client);
  }, delay);
  if (sess.codeRetryTimer.unref) sess.codeRetryTimer.unref();
}
function requestPendingCode(sess, client) {
  if (sess.codeRequested || sess.codeInFlight || sess.pairingCode) return;
  if (sess.state !== 'waiting' || sess.client !== client) return;
  if (Date.now() < (sess.codeCooldownUntil || 0) || Date.now() < (sess.codeNextAttemptAt || 0)) {
    schedulePendingCodeRetry(sess, client);
    return;
  }
  sess.codeRequested = true;
  sess.codeInFlight = true;
  const seq = ++sess.codeAttemptSeq;
  if (!sess.codeTargetLogged) {
    sess.codeTargetLogged = true;
    console.log(`[wa-login] number=${sess.number} event=pairing via=code_target number=${sess.number}`);
  }
  client.auth.requestPairingCode(sess.number)
    .then((code) => {
      if (seq !== sess.codeAttemptSeq) return; // superseded while in flight
      sess.codeInFlight = false;
      if (sess.state !== 'waiting') return;
      if (code) {
        if (!sess.pairingCode) {
          sess.pairingCode = code;
          if (sess.onFirstCode) { const f = sess.onFirstCode; sess.onFirstCode = null; f(); }
        }
        notePendingCodeSuccess(sess);
      } else if (!sess.pairingCode) {
        console.log(`[wa-login] number=${sess.number} event=pairing via=code_failed reason=no_code_returned`);
        notePendingCodeFailure(sess, client);
      }
    })
    .catch((e) => {
      if (seq !== sess.codeAttemptSeq) return; // superseded while in flight
      sess.codeInFlight = false;
      sess.codeRequested = false;
      // Reason on the console (status only — a rejection means no code
      // was issued, and code values are never logged).
      console.log(`[wa-login] number=${sess.number} event=pairing via=code_failed reason=${pairingFailReason(e)}`);
      if (sess.state === 'waiting') notePendingCodeFailure(sess, client);
    });
}
async function connectPending(sess) {
  if (sess.state !== 'waiting' || sess.connecting) return;
  sess.connecting = true;
  try {
    // Node>=24 guard BEFORE any zapo/store code loads (better-sqlite3
    // segfaults on Node 20 — see zapoclient.js).
    if (!nodeOk()) {
      failPending(sess, `The server runtime cannot start WhatsApp pairing right now. Please try again later.`);
      return;
    }
    const z = await loadZapo();
    if (sess.state !== 'waiting') return;
    // A store wipe (invalid session) or a logout makes the old client
    // unusable — build a fresh one on the (new) store dir.
    if (sess.client && sess.clientStale) {
      const old = sess.client;
      sess.client = null;
      sess.wiredClient = null;
      try { await old.disconnect(); } catch { /* ignore */ }
    }
    if (!sess.client) {
      fs.mkdirSync(sess.authDir, { recursive: true });
      sess.client = buildWaClient(z, { dir: sess.authDir, sessionId: 'nomi-login' });
      sess.clientStale = false;
      // Light reset for the fresh client (backoff/cooldown survive —
      // they are per number, not per client).
      sess.codeRequested = false;
      sess.codeInFlight = false;
      sess.codeAttemptSeq++;
      sess.codeTargetLogged = false;
    }
    const client = sess.client;
    // Handlers are wired ONCE per client object — connectPending runs
    // again for every reconnect, and wiring twice would double-fire.
    if (sess.wiredClient !== client) {
      sess.wiredClient = client;
      client.on('auth_qr', async ({ qr }) => {
        if (sess.state !== 'waiting') return;
        try { sess.qr = await QRCode.toDataURL(qr, { margin: 1, width: 264 }); } catch { /* ignore */ }
        requestPendingCode(sess, client);
      });
      client.on('auth_pairing_code', ({ code }) => {
        if (sess.state !== 'waiting' || !code) return;
        sess.pairingCode = code;
        if (sess.onFirstCode) { const f = sess.onFirstCode; sess.onFirstCode = null; f(); }
        notePendingCodeSuccess(sess);
      });
      client.on('auth_pairing_required', ({ forceManual }) => {
        if (sess.state !== 'waiting' || !forceManual) return;
        invalidatePendingCodeAttempt(sess);
        sess.pairingCode = null;
        requestPendingCode(sess, client);
      });
      client.on('connection', async (ev) => {
        if (ev.status === 'open') {
          if (sess.state !== 'waiting') return;
          let creds = null;
          try { creds = client.auth.getCurrentCredentials(); } catch { /* ignore */ }
          const connected = digitsOf(creds?.meJid || '');
          // The linked number MUST be the number the user asked for —
          // anything else means the code was used on a different account.
          if (connected !== sess.number && normalizeNumber(connected) !== sess.number) {
            failPending(sess, 'The WhatsApp number that connected does not match the number you entered. Please start again and link the same number.');
            return;
          }
          sess.pushName = creds?.pushName || creds?.meDisplayName || '';
          await promotePending(sess);
          return;
        }
        // ---- close ----
        if (sess.state !== 'waiting') return;
        const code = typeof ev.code === 'number' ? ev.code : null;
        if (ev.isLogout) {
          failPending(sess, 'This WhatsApp session was logged out. Please try again.');
          return;
        }
        let registered = false;
        try { registered = !!client.auth.getState(false)?.registered; } catch { /* ignore */ }
        if (!registered) {
          // --- Asal kharab session (401/403/500): store saaf karke chand fresh koshishen ---
          if (code === 401 || code === 403 || code === 500) {
            if (sess.freshRetries < 2) {
              sess.freshRetries++;
              sess.clientStale = true;
              invalidatePendingCodeAttempt(sess);
              sess.pairingCode = null;
              try { fs.rmSync(sess.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
              setTimeout(() => connectPending(sess).catch(() => {}), 2000);
            } else {
              failPending(sess, 'Pairing failed repeatedly. Please check the number and try again.');
            }
            return;
          }
          // --- Pairing ka intezar: QR-cycle closes nakami NAHI hoti ---
          invalidatePendingCodeAttempt(sess); // naye connect par fresh code ayega
          sess.pairingCode = null;
          setTimeout(() => connectPending(sess).catch(() => {}), 1500);
          return;
        }
        // Registered but closed before open completed: right after a
        // successful pairing WhatsApp closes once (restart) — reconnect
        // and let the open event complete the login, within a budget.
        sess.reconnectAttempts++;
        if (sess.reconnectAttempts <= 5) setTimeout(() => connectPending(sess).catch(() => {}), 1500);
        else failPending(sess, 'Pairing got stuck. Please try again.');
      });
    }
    // Fire-and-forget: the outcome arrives via the 'connection' event. A
    // rejected promise means the attempt died before any close event —
    // spend it against the same retry budget.
    client.connect().catch(() => {
      if (sess.state !== 'waiting') return;
      sess.reconnectAttempts++;
      if (sess.reconnectAttempts <= 5) setTimeout(() => connectPending(sess).catch(() => {}), 2000);
      else failPending(sess, 'Could not start the WhatsApp connection. Please try again.');
    });
  } catch (e) {
    sess.reconnectAttempts++;
    if (sess.state === 'waiting' && sess.reconnectAttempts <= 5) setTimeout(() => connectPending(sess).catch(() => {}), 2000);
    else if (sess.state === 'waiting') failPending(sess, 'Could not start the WhatsApp connection. Please try again.');
  } finally {
    sess.connecting = false;
  }
}

function createPending(number, ref) {
  // One live pairing session per number — a fresh start supersedes it.
  for (const s of waPending.values()) if (s.number === number && s.state === 'waiting') expirePending(s);
  const id = crypto.randomBytes(16).toString('hex'); // 128-bit session id
  const dir = path.join(PENDING_DIR, id);
  const sess = {
    id, number, ref: ref || null,
    createdAt: Date.now(), expiresAt: Date.now() + WA_PAIR_TTL_MS,
    state: 'waiting', pairingCode: null, qr: null,
    dir, authDir: path.join(dir, 'wa_auth'),
    client: null, wiredClient: null, clientStale: false, codeRequested: false, codeRetryTimer: null,
    codeInFlight: false, codeAttemptSeq: 0, codeFailures: 0, codeNextAttemptAt: 0, codeCooldownUntil: 0, codeTargetLogged: false,
    freshRetries: 0, reconnectAttempts: 0, connecting: false,
    pushName: '', userId: null, token: null, userPublic: null, error: null,
    timer: null, onFirstCode: null,
  };
  sess.timer = setTimeout(() => expirePending(sess), WA_PAIR_TTL_MS);
  if (sess.timer.unref) sess.timer.unref();
  waPending.set(id, sess);
  connectPending(sess).catch(() => {});
  return sess;
}
// Sweeper: expire stale waiting sessions (backup to the per-session
// timer) and forget finished ones after an hour.
const waSweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of waPending) {
    if (s.state === 'waiting' && now > s.expiresAt) expirePending(s);
    else if (s.state !== 'waiting' && now - s.createdAt > 3600 * 1000) {
      if (s.timer) clearTimeout(s.timer);
      waPending.delete(id);
    }
  }
}, 5 * 60 * 1000);
if (waSweepTimer.unref) waSweepTimer.unref();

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
  // Never serve dotfiles or dot-directories (/.vercel/project.json, /.git/…):
  // they leak infrastructure details. They get the SPA fallback instead.
  const hasDotSegment = rel.split('/').some((s) => s.length > 1 && s.startsWith('.'));
  if (hasDotSegment || !file.startsWith(WEB_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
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
      users.push(user);
      // Free subscription starts at signup: 150 credits for 30 days.
      ensurePlan(user);
      // Referral bonus: the referrer earns +50 credits, once, at the moment
      // the referred account is created (shared with WhatsApp signup).
      applyReferral(user, ref);
      const vToken = makeActionToken(user, 'verify');
      const sid = createSession(user, req);
      saveUsers();
      sendMail(req, em, 'Verify your Nomi WA Agent account',
        `Welcome to Nomi WA Agent!\n\nPlease verify your email by opening this link (valid for 1 hour):\n${baseUrl()}/?verify=${vToken}\n\nIf you did not sign up, you can ignore this email.`).catch(() => {});
      return sendJson(res, 200, { token: makeToken(user, sid), user: publicUser(user) });
    }
    if (p === '/api/auth/login' && req.method === 'POST') {
      const { email, password } = await readBody(req);
      const em = String(email || '').trim().toLowerCase();
      const ip = clientIp(req);
      if (loginLimited(em, ip)) return sendJson(res, 429, { error: 'Too many failed login attempts — please try again in 15 minutes' });
      const user = users.find((u) => u.email === em);
      // Accounts created via WhatsApp pairing have no password at all —
      // never run them through scrypt (it would throw on the missing salt);
      // point the user at the right door instead.
      if (user && !user.hash) return sendJson(res, 401, { error: 'This account uses WhatsApp login — please use "Login with WhatsApp" to log in' });
      if (!user || !checkPassword(user, String(password || ''))) {
        noteLoginFail(em, ip);
        return sendJson(res, 401, { error: 'Email or password is incorrect' });
      }
      loginFails.delete(loginKey(em, ip));
      const sid = createSession(user, req);
      saveUsers();
      return sendJson(res, 200, { token: makeToken(user, sid), user: publicUser(user) });
    }
    if (p === '/api/auth/forgot' && req.method === 'POST') {
      const { email } = await readBody(req);
      const em = String(email || '').trim().toLowerCase();
      // Reset requests are cheap to abuse (mail spam, token churn) — cap
      // them per email and per IP. A 429 here is fine: the response already
      // reveals nothing about whether the email exists.
      if (hitLimit(forgotByEmail, em, 3, 3600 * 1000) || hitLimit(forgotByIp, clientIp(req), 10, 3600 * 1000))
        return sendJson(res, 429, { error: 'Too many password reset requests — please try again later' });
      const user = users.find((u) => u.email === em);
      if (user) {
        const rToken = makeActionToken(user, 'reset');
        sendMail(req, em, 'Reset your Nomi WA Agent password',
          `A password reset was requested for your Nomi WA Agent account.\n\nOpen this link within 1 hour to choose a new password:\n${baseUrl()}/?reset=${rToken}\n\nIf you did not request this, you can ignore this email.`).catch(() => {});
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
    if (p === '/api/auth/logout' && req.method === 'POST') {
      // Logging out revokes THIS web session — and, by the owner's rule,
      // also ends the WhatsApp session of every agent slot the user has:
      // the agent is logged out of WhatsApp and its auth is wiped, so it
      // stops replying until the user logs in again and re-links. The
      // account, settings, credits and history are NOT touched. Always
      // 200 (idempotent): with an already-dead token there is nothing to
      // revoke, and the client still clears its local session.
      const auth = authOf(req);
      if (auth) {
        const { user, payload } = auth;
        if (payload.sid) {
          user.deniedSids = [...(user.deniedSids || []), payload.sid];
          user.sessions = (user.sessions || []).filter((s) => s.sid !== payload.sid);
        }
        for (const slot of SLOT_KEYS) {
          const rec = getRec(user.id, slot);
          if (!rec) continue;
          const inst = instances.get(`${user.id}:${slot}`);
          if (inst) await inst.logoutWhatsApp();
          else { try { fs.rmSync(path.join(userAgentDir(user.id, slot), 'wa_auth'), { recursive: true, force: true }); } catch { /* ignore */ } }
          // Chat and calls share the agent's ONE zapo session, so the
          // logout above ends both. The engine just detaches; legacy
          // pre-Option-B session dirs (Baileys auth_info, the separate
          // calls store) are wiped for hygiene. Settings, credits and
          // history (incl. calls-log.json) stay.
          const eng = callEngines.get(`${user.id}:${slot}`);
          if (eng) { eng.detach(); callEngines.delete(`${user.id}:${slot}`); }
          for (const legacy of ['auth_info', 'calls']) {
            try { fs.rmSync(path.join(userAgentDir(user.id, slot), legacy), { recursive: true, force: true }); } catch { /* ignore */ }
          }
          rec.loggedOut = true;
        }
        saveUsers();
        saveAgents();
      }
      return sendJson(res, 200, { ok: true });
    }

    // ----- Login with WhatsApp -----
    if (p === '/api/auth/wa/start' && req.method === 'POST') {
      const b = await readBody(req);
      const number = normalizeNumber(b.number);
      if (!number || number.length < 7) return sendJson(res, 400, { error: 'Please enter a valid WhatsApp number' });
      const ip = clientIp(req);
      if (hitLimit(waStartByNumber, number, 5, 3600 * 1000) || hitLimit(waStartByIp, ip, 30, 3600 * 1000))
        return sendJson(res, 429, { error: 'Too many login attempts — please try again later' });
      // Pairing-only login: EVERY start creates a pairing session —
      // new number, returning user, agent online or offline alike. The
      // connect resolution in promotePending decides what the completed
      // pairing means (PROOF / RELINK / NEW).
      const sess = createPending(number, b.ref);
      // Give the socket a brief moment so the first pairing code / QR can
      // ride along in this response; the status endpoint supplies updates.
      await new Promise((resolve) => {
        if (sess.pairingCode || sess.qr || sess.state !== 'waiting') return resolve();
        const t = setTimeout(resolve, 5000);
        sess.onFirstCode = () => { clearTimeout(t); resolve(); };
      });
      return sendJson(res, 200, { mode: 'pair', session: sess.id, number, pairingCode: sess.pairingCode, qr: sess.qr });
    }
    if (p === '/api/auth/wa/status' && req.method === 'GET') {
      const sess = waPending.get(String(url.searchParams.get('session') || ''));
      if (!sess) return sendJson(res, 404, { error: 'This login session was not found — please start again' });
      if (sess.state === 'waiting' && Date.now() > sess.expiresAt) expirePending(sess);
      const out = { state: sess.state === 'connecting' ? 'waiting' : sess.state, pairingCode: sess.pairingCode, qr: sess.qr };
      if (sess.state === 'connected') { out.token = sess.token; out.user = sess.userPublic; out.isNew = !!sess.isNew; }
      if (sess.state === 'error') out.error = sess.error;
      return sendJson(res, 200, out);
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
        ...planResponse(u),
        trialEndsAt: (u.createdAt || Date.now()) + 30 * 864e5,
        usageThisMonth: usage,
        limits: { messages: PLAN_ALLOTMENT },
      });
    }
    if (p === '/api/me/plan/subscribe' && req.method === 'POST') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      const u = auth.user;
      const plan = ensurePlan(u);
      // No double grants: an active subscription that still has credits
      // cannot be renewed early — subscribing only makes sense once the
      // subscription has expired or the balance has run out.
      if (plan.subExpiresAt > Date.now() && plan.credits > 0)
        return sendJson(res, 200, { ...planResponse(u), message: 'Your free subscription is already active — you do not need to subscribe again yet.' });
      const now = Date.now();
      plan.credits = PLAN_ALLOTMENT; // fresh allotment, not added on top
      plan.subStartedAt = now;
      plan.subExpiresAt = now + SUB_MS;
      saveUsers();
      return sendJson(res, 200, { ...planResponse(u), message: 'Free subscription started — 150 credits are yours for the next month.' });
    }
    if (p === '/api/me/plan/ad-reward' && req.method === 'POST') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      const u = auth.user;
      const plan = ensurePlan(u);
      const used = adsUsedThisWeek(plan);
      if (plan.credits > 0)
        return sendJson(res, 400, { error: 'You still have credits left — ads unlock when your balance reaches 0.' });
      if (used >= AD_MAX_PER_WEEK) {
        const nextAvailableAt = Math.min(...plan.adGrants) + WEEK_MS;
        return sendJson(res, 400, { error: `You have used all ${AD_MAX_PER_WEEK} ad refills for this week. The next one unlocks on ${new Date(nextAvailableAt).toLocaleDateString()}.`, nextAvailableAt });
      }
      plan.credits += AD_GRANT_CREDITS;
      plan.adGrants.push(Date.now());
      saveUsers();
      return sendJson(res, 200, { ...planResponse(u), message: `+${AD_GRANT_CREDITS} credits added — thank you for watching.` });
    }
    if (p === '/api/announcements' && req.method === 'GET') {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      return sendJson(res, 200, { announcements: announcements.filter((a) => a.active !== false) });
    }

    // ----- admin -----
    // Gate order: logged in → email on ADMIN_EMAILS → this session unlocked
    // with ADMIN_PIN (POST /api/admin/unlock). The PIN gate is what stops a
    // stranger who registered an admin email first from becoming admin.
    if (p.startsWith('/api/admin/')) {
      const auth = authOf(req);
      if (!auth) return sendJson(res, 401, { error: 'Login required' });
      if (!isAdmin(auth.user)) return sendJson(res, 403, { error: 'Admin access required' });
      if (p === '/api/admin/unlock' && req.method === 'POST') {
        if (!ADMIN_PIN) return sendJson(res, 403, { error: 'Admin PIN is not configured on this server', locked: true });
        const { pin } = await readBody(req);
        if (!pinMatches(pin)) return sendJson(res, 403, { error: 'Incorrect admin PIN', locked: true });
        const sess = sessionOf(auth);
        if (!sess) return sendJson(res, 403, { error: 'Please log in again to unlock admin access', locked: true });
        sess.adminUnlocked = true;
        saveUsers();
        return sendJson(res, 200, { ok: true });
      }
      if (!adminUnlocked(auth)) return sendJson(res, 403, { error: 'Admin is locked — enter the admin PIN to unlock it', locked: true });
      // Lock: clears THIS session's adminUnlocked flag (the unlock state
      // lives on the session record — see /api/admin/unlock). The web
      // panel calls this from its Lock button and automatically whenever
      // the admin view is left, so the PIN is needed again next time.
      if (p === '/api/admin/lock' && req.method === 'POST') {
        const sess = sessionOf(auth);
        if (sess && sess.adminUnlocked) { sess.adminUnlocked = false; saveUsers(); }
        return sendJson(res, 200, { ok: true, locked: true });
      }
      if (p === '/api/admin/overview' && req.method === 'GET') {
        let agentsLive = 0, waVersionInUse = null;
        for (const inst of instances.values()) {
          if (inst.status === 'connected') { agentsLive++; if (!waVersionInUse) waVersionInUse = inst.waVersion(); }
        }
        const list = users.map((u) => {
          let hasAgent = false, status = 'none', messages = 0, lastConnectedAt = 0;
          for (const slot of SLOT_KEYS) {
            const rec = getRec(u.id, slot);
            if (!rec) continue;
            hasAgent = true;
            const inst = instances.get(`${u.id}:${slot}`);
            if (inst) { messages += inst.counters.messagesReceived || 0; if (slot === 1) { status = inst.status; lastConnectedAt = inst.v2.lastConnectedAt || 0; } }
            else if (slot === 1) status = 'stopped';
          }
          const plan = peekPlan(u);
          return {
            id: u.id, name: u.name, email: u.email, waNumber: u.waNumber || null, createdAt: u.createdAt, verified: !!u.emailVerified,
            hasAgent, agentStatus: status, messages, lastConnectedAt,
            credits: plan.credits, plan: { credits: plan.credits, subActive: plan.subActive, subExpiresAt: plan.subExpiresAt },
          };
        });
        const totalAgents = list.filter((x) => x.hasAgent).length;
        return sendJson(res, 200, {
          users: list,
          totals: { users: list.length, agents: totalAgents, agentsLive, messages: list.reduce((n, x) => n + x.messages, 0) },
          system: {
            serverUptimeSeconds: Math.floor(process.uptime()),
            agentsConnected: agentsLive, agentsTotal: totalAgents,
            waVersionInUse: waVersionInUse || 'zapo-js',
          },
          announcements,
        });
      }
      // ----- per-user admin actions -----
      const userAction = p.match(/^\/api\/admin\/users\/([^/]+)\/(credits|restart-agent|sessions|revoke-sessions)$/);
      if (userAction) {
        const target = users.find((u) => u.id === decodeURIComponent(userAction[1]));
        if (!target) return sendJson(res, 404, { error: 'User not found' });
        const action = userAction[2];
        if (action === 'credits' && req.method === 'POST') {
          const { amount } = await readBody(req);
          const n = typeof amount === 'number' ? amount : Number(amount);
          if (!Number.isInteger(n) || n < 1 || n > 100000) return sendJson(res, 400, { error: 'Amount must be a whole number between 1 and 100000' });
          const plan = ensurePlan(target);
          plan.credits += n;
          saveUsers();
          return sendJson(res, 200, { ok: true, credits: plan.credits });
        }
        if (action === 'restart-agent' && req.method === 'POST') {
          const rec = getRec(target.id, 1);
          if (!rec) return sendJson(res, 404, { error: 'This user has no agent' });
          const inst = instances.get(`${target.id}:1`);
          // A logout-parked agent stays parked: unlike the owner's own
          // Restart button (an explicit re-link), an admin restart must
          // never resurrect a WhatsApp session the user ended.
          if (rec.loggedOut) return sendJson(res, 200, { ok: true, status: inst ? inst.status : 'logged_out', note: 'Agent is logged out — it stays parked until the user re-links WhatsApp.' });
          if (inst) await inst.restart(); else startInstance(target.id, 1);
          const after = instances.get(`${target.id}:1`);
          return sendJson(res, 200, { ok: true, status: after ? after.status : 'stopped' });
        }
        if (action === 'sessions' && req.method === 'GET') {
          // Same shape as GET /api/me/sessions; `current` is always
          // false here — these are another user's sessions, not the
          // admin's own.
          const list = (target.sessions || []).map((s) => ({ id: s.sid, createdAt: s.createdAt, userAgent: s.userAgent || '', current: false }));
          return sendJson(res, 200, { sessions: list.reverse() });
        }
        if (action === 'revoke-sessions' && req.method === 'POST') {
          const { sid } = await readBody(req);
          if (sid) {
            target.deniedSids = [...(target.deniedSids || []), String(sid)];
            target.sessions = (target.sessions || []).filter((s) => s.sid !== sid);
            saveUsers();
            return sendJson(res, 200, { ok: true, revoked: 1 });
          }
          target.tokenVersion = (target.tokenVersion || 0) + 1;
          target.sessions = []; target.deniedSids = [];
          saveUsers();
          return sendJson(res, 200, { ok: true, revoked: 'all' });
        }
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
        const delayParsed = parseInt(b.autoReplyDelaySeconds, 10);
        const settings = {
          pairingNumber,
          ownerNumber: pairingNumber,
          allowlist: parseNumberList(b.allowlist),
          agentInstructions: String(b.agentInstructions || ''),
          geminiModel: 'gemini-3.5-flash-lite',
          // Default 120s; minimum 0 (0 = foran jawab — is liye `|| 120` wala
          // purana pattern 0 ko kha jata tha); upper limit koi nahi.
          autoReplyDelaySeconds: Number.isNaN(delayParsed) ? 120 : Math.max(0, delayParsed),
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
          callsEnabled: false, callAnswerDelaySeconds: 10, callMaxSeconds: 120,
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
        const eng = callEngines.get(ikey);
        if (eng) { await eng.stop().catch(() => { /* best effort */ }); callEngines.delete(ikey); }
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
        for (const k of ['allowlist', 'agentInstructions', 'geminiModel', 'autoReplyDelaySeconds', 'rejectCalls', 'replyGroups', 'numbersMode', 'blockedNumbers', 'workingHoursEnabled', 'workingHoursFrom', 'workingHoursTo', 'replyLanguage', 'profiles', 'activeProfile', 'keywordRules', 'firstGreetingEnabled', 'firstGreetingText', 'faqs', 'lowConfidenceMode', 'callsEnabled', 'callAnswerDelaySeconds', 'callMaxSeconds'])
          if (b[k] !== undefined) patch[k] = b[k];
        const secretsPatch = {};
        if (b.geminiApiKey) secretsPatch.geminiApiKey = String(b.geminiApiKey).trim();
        if (inst) inst.updateSettings(patch, secretsPatch);
        // Apply the same patch to the stored record so it survives restarts
        const tmp = new AgentInstance({ userId: uid, dir: userAgentDir(uid, slot), settings: JSON.parse(JSON.stringify(rec.settings)), secrets: { ...rec.secrets }, slot, label: agentLabel(uid) });
        tmp.updateSettings(patch, secretsPatch);
        rec.settings = tmp.settings;
        rec.secrets = { geminiApiKey: tmp.cfg.geminiKey, openaiApiKey: tmp.cfg.openaiKey };
        saveAgents();
        if (patch.callsEnabled !== undefined) syncCallEngine(uid, slot);
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent/pause' && req.method === 'POST') { inst?.setPaused(true); return sendJson(res, 200, { agent: serializeAgent(uid, slot) }); }
      if (p === '/api/me/agent/resume' && req.method === 'POST') { inst?.setPaused(false); return sendJson(res, 200, { agent: serializeAgent(uid, slot) }); }
      if (p === '/api/me/agent/restart' && req.method === 'POST') {
        // Restart/Re-link is an explicit re-link: a logout-ended session
        // (rec.loggedOut) comes back here instead of staying parked.
        if (rec.loggedOut) { delete rec.loggedOut; saveAgents(); }
        if (inst) await inst.restart(); else startInstance(uid, slot);
        syncCallEngine(uid, slot);
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      if (p === '/api/me/agent/repair' && req.method === 'POST') {
        if (rec.loggedOut) { delete rec.loggedOut; saveAgents(); }
        if (inst) await inst.repair(); else startInstance(uid, slot);
        syncCallEngine(uid, slot);
        return sendJson(res, 200, { agent: serializeAgent(uid, slot) });
      }
      // ----- WhatsApp Calls (callengine.js, on the agent's shared client) -----
      // There is no calls pairing endpoint anymore: calls run on the
      // agent's single zapo session (Option B). Enable/disable below just
      // flips the setting.
      if (p === '/api/me/agent/calls' && req.method === 'GET') {
        return sendJson(res, 200, { calls: callsStatus(uid, slot) });
      }
      if ((p === '/api/me/agent/calls/enable' || p === '/api/me/agent/calls/disable') && req.method === 'POST') {
        const enable = p.endsWith('/enable');
        const patch = { callsEnabled: enable };
        if (inst) inst.updateSettings(patch);
        const tmp = new AgentInstance({ userId: uid, dir: userAgentDir(uid, slot), settings: JSON.parse(JSON.stringify(rec.settings)), secrets: { ...rec.secrets }, slot, label: agentLabel(uid) });
        tmp.updateSettings(patch);
        rec.settings = tmp.settings;
        saveAgents();
        syncCallEngine(uid, slot);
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
          const tmp = new AgentInstance({ userId: uid, dir: userAgentDir(uid, slot), settings: JSON.parse(JSON.stringify(rec.settings)), secrets: { ...rec.secrets }, slot, label: agentLabel(uid) });
          tmp.updateSettings(data.settings, {});
          rec.settings = tmp.settings;
          if (inst) inst.updateSettings(data.settings, {});
          saveAgents();
        }
        if (data.v2 && typeof data.v2 === 'object') {
          if (inst) { await inst.stop(); instances.delete(ikey); }
          if (rec.loggedOut) { delete rec.loggedOut; saveAgents(); }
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

// Boot sweep for downloaded media: agents delete voice notes/photos right
// after processing them, but a crash can leave files behind. Anything in a
// user's downloads dir older than 24h is removed here so disks stay clean.
function sweepDownloads() {
  const usersDir = path.join(DATA_DIR, 'users');
  const cutoff = Date.now() - 24 * 3600 * 1000;
  let removed = 0;
  let uids = [];
  try { uids = fs.readdirSync(usersDir); } catch { return; }
  for (const uid of uids) {
    for (const slotDir of ['agent', 'agent2']) {
      const dl = path.join(usersDir, uid, slotDir, 'downloads');
      let names = [];
      try { names = fs.readdirSync(dl); } catch { continue; }
      for (const name of names) {
        const f = path.join(dl, name);
        try { if (fs.statSync(f).mtimeMs < cutoff) { fs.unlinkSync(f); removed++; } } catch { /* ignore */ }
      }
    }
  }
  if (removed) console.log(`Downloads sweep: removed ${removed} stale media file(s)`);
}
sweepDownloads();
// Pending pairing sessions never survive a restart — their sockets are
// gone, so any leftover temp auth dirs are wiped at boot.
try { fs.rmSync(PENDING_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
try { fs.mkdirSync(PENDING_DIR, { recursive: true }); } catch { /* ignore */ }

server.listen(PORT, () => {
  console.log(`Nomi SaaS server running: http://localhost:${PORT} (DATA_DIR: ${DATA_DIR})`);
  // Restart all previously created agents (both slots)
  let n = 0;
  for (const uid of Object.keys(agents)) {
    for (const slot of SLOT_KEYS) {
      if (getRec(uid, slot)) { const i = n++; setTimeout(() => startInstance(uid, slot, 'boot'), 1000 * (i + 1)); }
    }
  }
  if (n) console.log(`${n} saved agent(s) restarting…`);
});
