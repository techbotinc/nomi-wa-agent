// Nomi WA Agent — SaaS server.
// Ek hi process: website (landing/login/dashboard) serve karta hai aur har
// user ka WhatsApp agent instance chalata hai. Data simple JSON files me
// (data/) — koi database setup nahi chahiye.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AgentInstance, parseNumberList, normalizeNumber } from './agent.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, '..', '..', 'web');
const DATA_DIR = process.env.DATA_DIR || path.join(HERE, '..', 'data');
const PORT = parseInt(process.env.PORT || '8080', 10) || 8080;
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- tiny JSON store ----------
function loadJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8')); } catch { return dflt; }
}
function saveJson(file, obj) {
  fs.writeFileSync(path.join(DATA_DIR, file), JSON.stringify(obj, null, 1));
}
const users = loadJson('users.json', []); // {id,name,email,salt,hash,createdAt}
const agents = loadJson('agents.json', {}); // userId -> {settings, secrets, createdAt}
const saveUsers = () => saveJson('users.json', users);
const saveAgents = () => saveJson('agents.json', agents);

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
function makeToken(user) {
  const payload = b64(JSON.stringify({ uid: user.id, email: user.email, exp: Date.now() + 30 * 864e5 }));
  const sig = b64(crypto.createHmac('sha256', SECRET).update(payload).digest());
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expect = b64(crypto.createHmac('sha256', SECRET).update(payload).digest());
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.exp < Date.now()) return null;
    return users.find((u) => u.id === data.uid) || null;
  } catch { return null; }
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function checkPassword(user, password) {
  const { hash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(user.hash));
}

// ---------- agent instances ----------
const instances = new Map(); // userId -> AgentInstance
function userAgentDir(userId) {
  return path.join(DATA_DIR, 'users', userId, 'agent');
}
function startInstance(userId) {
  const rec = agents[userId];
  if (!rec) return null;
  let inst = instances.get(userId);
  if (inst) return inst;
  inst = new AgentInstance({
    userId,
    dir: userAgentDir(userId),
    settings: rec.settings,
    secrets: rec.secrets,
  });
  instances.set(userId, inst);
  inst.start().catch((e) => inst.log('Start error:', e.message));
  return inst;
}
function serializeAgent(userId) {
  const inst = instances.get(userId);
  if (inst) return inst.serialize();
  const rec = agents[userId];
  if (!rec) return null;
  return {
    status: 'stopped', number: '', pairingCode: null, aiMode: rec.secrets.geminiApiKey ? 'gemini' : 'local',
    paused: false, counters: { messagesReceived: 0, repliesSent: 0, callsRejected: 0 }, uptimeSeconds: 0,
    settings: {
      pairingNumber: rec.settings.pairingNumber, allowlist: rec.settings.allowlist,
      agentInstructions: rec.settings.agentInstructions, geminiModel: rec.settings.geminiModel,
      autoReplyDelaySeconds: rec.settings.autoReplyDelaySeconds, rejectCalls: rec.settings.rejectCalls,
      replyGroups: rec.settings.replyGroups, hasGeminiKey: !!rec.secrets.geminiApiKey,
      numbersMode: rec.settings.numbersMode || 'specific', blockedNumbers: rec.settings.blockedNumbers || [],
      workingHoursEnabled: !!rec.settings.workingHoursEnabled, workingHoursFrom: rec.settings.workingHoursFrom || '22:00',
      workingHoursTo: rec.settings.workingHoursTo || '08:00', replyLanguage: rec.settings.replyLanguage || 'english',
      profiles: rec.settings.profiles || { office: rec.settings.agentInstructions || '', personal: '', night: '' },
      activeProfile: rec.settings.activeProfile || 'office', keywordRules: rec.settings.keywordRules || [],
    },
    session: { connected: false, lastConnectedAt: 0 }, unreadTotal: 0,
    stats: { today: { received: 0, replies: 0, calls: 0 }, last7: [], busiest: null }, activity: [],
  };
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
      const { name, email, password } = await readBody(req);
      const em = String(email || '').trim().toLowerCase();
      if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em) || String(password || '').length < 6)
        return sendJson(res, 400, { error: 'Please enter your name, a valid email, and a password of at least 6 characters' });
      if (users.some((u) => u.email === em)) return sendJson(res, 400, { error: 'This email is already registered — please log in' });
      const { salt, hash } = hashPassword(String(password));
      const user = { id: crypto.randomUUID(), name: String(name).trim(), email: em, salt, hash, createdAt: Date.now() };
      users.push(user);
      saveUsers();
      return sendJson(res, 200, { token: makeToken(user), user: { name: user.name, email: user.email } });
    }
    if (p === '/api/auth/login' && req.method === 'POST') {
      const { email, password } = await readBody(req);
      const user = users.find((u) => u.email === String(email || '').trim().toLowerCase());
      if (!user || !checkPassword(user, String(password || '')))
        return sendJson(res, 401, { error: 'Email or password is incorrect' });
      return sendJson(res, 200, { token: makeToken(user), user: { name: user.name, email: user.email } });
    }

    // ----- agent API (login zaroori) -----
    if (p.startsWith('/api/me/agent')) {
      const user = verifyToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      if (!user) return sendJson(res, 401, { error: 'Login required' });
      const uid = user.id;

      if (p === '/api/me/agent' && req.method === 'GET') {
        return sendJson(res, 200, { agent: serializeAgent(uid) });
      }
      if (p === '/api/me/agent' && req.method === 'POST') {
        if (agents[uid]) return sendJson(res, 400, { error: 'Your agent already exists' });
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
        };
        agents[uid] = {
          settings,
          secrets: { geminiApiKey: String(b.geminiApiKey || '').trim(), openaiApiKey: '' },
          createdAt: Date.now(),
        };
        saveAgents();
        startInstance(uid);
        return sendJson(res, 200, { agent: serializeAgent(uid) });
      }
      if (p === '/api/me/agent' && req.method === 'DELETE') {
        const inst = instances.get(uid);
        if (inst) { await inst.stop(); instances.delete(uid); }
        delete agents[uid];
        saveAgents();
        try { fs.rmSync(userAgentDir(uid), { recursive: true, force: true }); } catch { /* ignore */ }
        return sendJson(res, 200, { ok: true });
      }
      const inst = instances.get(uid);
      if (!agents[uid]) return sendJson(res, 404, { error: 'Agent not created yet' });
      if (p === '/api/me/agent/settings' && req.method === 'PUT') {
        const b = await readBody(req);
        const rec = agents[uid];
        const patch = {};
        for (const k of ['allowlist', 'agentInstructions', 'geminiModel', 'autoReplyDelaySeconds', 'rejectCalls', 'replyGroups', 'numbersMode', 'blockedNumbers', 'workingHoursEnabled', 'workingHoursFrom', 'workingHoursTo', 'replyLanguage', 'profiles', 'activeProfile', 'keywordRules'])
          if (b[k] !== undefined) patch[k] = b[k];
        const secretsPatch = {};
        if (b.geminiApiKey) secretsPatch.geminiApiKey = String(b.geminiApiKey).trim();
        if (inst) inst.updateSettings(patch, secretsPatch);
        // record par bhi wahi apply karo taake restart par qaim rahe
        const tmp = new AgentInstance({ userId: uid, dir: userAgentDir(uid), settings: JSON.parse(JSON.stringify(rec.settings)), secrets: { ...rec.secrets } });
        tmp.updateSettings(patch, secretsPatch);
        rec.settings = tmp.settings;
        rec.secrets = { geminiApiKey: tmp.cfg.geminiKey, openaiApiKey: tmp.cfg.openaiKey };
        saveAgents();
        return sendJson(res, 200, { agent: serializeAgent(uid) });
      }
      if (p === '/api/me/agent/pause' && req.method === 'POST') { inst?.setPaused(true); return sendJson(res, 200, { agent: serializeAgent(uid) }); }
      if (p === '/api/me/agent/resume' && req.method === 'POST') { inst?.setPaused(false); return sendJson(res, 200, { agent: serializeAgent(uid) }); }
      if (p === '/api/me/agent/restart' && req.method === 'POST') {
        if (inst) await inst.restart(); else startInstance(uid);
        return sendJson(res, 200, { agent: serializeAgent(uid) });
      }
      if (p === '/api/me/agent/repair' && req.method === 'POST') {
        if (inst) await inst.repair(); else startInstance(uid);
        return sendJson(res, 200, { agent: serializeAgent(uid) });
      }
      if (p === '/api/me/agent/logs' && req.method === 'GET') {
        const n = parseInt(url.searchParams.get('limit') || '200', 10) || 200;
        return sendJson(res, 200, { logs: inst ? inst.logs.slice(-n) : [] });
      }
      if (p === '/api/me/agent/test' && req.method === 'POST') {
        const b = await readBody(req);
        const i2 = inst || startInstance(uid);
        const reply = await i2.testReply(String(b.message || ''));
        return sendJson(res, 200, { reply });
      }
      if (p === '/api/me/agent/conversations' && req.method === 'GET') {
        return sendJson(res, 200, { conversations: inst ? inst.listConversations() : [] });
      }
      if (p === '/api/me/agent/block' && req.method === 'POST') {
        const b = await readBody(req);
        const num = normalizeNumber(b.number);
        if (!num) return sendJson(res, 400, { error: 'Valid number required' });
        const rec = agents[uid];
        const cur = new Set(rec.settings.blockedNumbers || []);
        if (b.block) cur.add(num); else cur.delete(num);
        if (inst) inst.updateSettings({ blockedNumbers: [...cur] });
        else rec.settings.blockedNumbers = [...cur];
        saveAgents();
        return sendJson(res, 200, { agent: serializeAgent(uid) });
      }
      const seenMatch = p.match(/^\/api\/me\/agent\/conversations\/(.+)\/seen$/);
      if (seenMatch && req.method === 'POST') {
        inst?.markSeen(decodeURIComponent(seenMatch[1]));
        return sendJson(res, 200, { ok: true });
      }
      const convoMatch = p.match(/^\/api\/me\/agent\/conversations\/(.+)$/);
      if (convoMatch && req.method === 'GET') {
        const detail = inst ? inst.conversationDetail(decodeURIComponent(convoMatch[1])) : null;
        if (!detail) return sendJson(res, 404, { error: 'Conversation not found' });
        return sendJson(res, 200, { conversation: detail });
      }
      return sendJson(res, 404, { error: 'not found' });
    }

    if (p === '/api/health') return sendJson(res, 200, { ok: true, users: users.length, agents: Object.keys(agents).length });
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
    if (req.method === 'GET') return serveStatic(req, res, p);
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Nomi SaaS server chalu hai: http://localhost:${PORT}`);
  // Pichle agents ko dobara chalu karo (server restart ke baad)
  const ids = Object.keys(agents);
  ids.forEach((uid, i) => setTimeout(() => startInstance(uid), 1000 * (i + 1)));
  if (ids.length) console.log(`${ids.length} purane agent(s) dobara start ho rahe hain…`);
});
