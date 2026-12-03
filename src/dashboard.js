// Web dashboard — Node's built-in http ONLY (no new dependencies, taake
// Termux install halka rahe). Token auth: DASHBOARD_TOKEN (.env se).
// Token header `x-token` ya query `?token=` me aata hai. Token khali ho to
// dashboard band rehta hai aur saaf log line aati hai.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { state, getLogs, updateSettings } from './state.js';
import { aiMode } from './ai.js';

const UI_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html');

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function statusPayload() {
  return {
    status: state.status,
    number: state.number,
    aiMode: aiMode(),
    model: state.settings.geminiModel,
    paused: state.paused,
    allowlist: state.settings.allowlist,
    hosting: {
      // Cloud platforms (Render/Railway waghera) PORT env dete hain — wahi
      // cloud ki pehchan hai. Local Termux par PORT nahi hota.
      mode: process.env.PORT ? 'cloud' : 'local',
      port: parseInt(process.env.PORT || process.env.DASHBOARD_PORT || '3100', 10) || 3100,
    },
    counters: state.counters,
    uptimeSeconds: Math.floor((Date.now() - state.startedAt) / 1000),
    startedAt: state.startedAt,
  };
}

export function startDashboard(log = console.log) {
  const token = (process.env.DASHBOARD_TOKEN || '').trim();
  // Cloud platforms PORT dete hain — wo mile to wahi use karo (deploy asan).
  const port = parseInt(process.env.PORT || process.env.DASHBOARD_PORT || '3100', 10) || 3100;
  if (!token) {
    log('Dashboard DISABLED — .env me DASHBOARD_TOKEN set karein to web dashboard chale ga.');
    return null;
  }

  let uiHtml;
  try {
    uiHtml = fs.readFileSync(UI_FILE, 'utf8');
  } catch (e) {
    log(`Dashboard: UI file nahi mili (${e.message}) — dashboard band.`);
    return null;
  }

  const authed = (req, url) =>
    req.headers['x-token'] === token || url.searchParams.get('token') === token;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      if (p === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(uiHtml);
        return;
      }
      if (!p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
      if (!authed(req, url)) return sendJson(res, 401, { error: 'unauthorized — sahi token dein' });

      if (p === '/api/status' && req.method === 'GET') return sendJson(res, 200, statusPayload());

      if (p === '/api/pause' && req.method === 'POST') {
        state.paused = true;
        log('Dashboard: agent PAUSED');
        return sendJson(res, 200, statusPayload());
      }
      if (p === '/api/resume' && req.method === 'POST') {
        state.paused = false;
        log('Dashboard: agent RESUMED');
        return sendJson(res, 200, statusPayload());
      }
      if (p === '/api/restart' && req.method === 'POST') {
        // Process band — run.sh (local) ya cloud platform use dobara chalu
        // kar deta hai. Baghair wrapper ke chal raha ho to agent ruk jayega.
        log('Dashboard: RESTART manga gaya — process band ho raha hai (run.sh/cloud isey dobara chalu kare ga)');
        sendJson(res, 200, { restarting: true });
        setTimeout(() => process.exit(0), 400);
        return;
      }
      if (p === '/api/settings' && req.method === 'GET') {
        return sendJson(res, 200, { ...state.settings });
      }
      if (p === '/api/settings' && req.method === 'POST') {
        const body = await readBody(req);
        const updated = updateSettings(body);
        log('Dashboard: settings update ho gayi (settings.json me save + live apply)');
        return sendJson(res, 200, { ...updated });
      }
      if (p === '/api/logs' && req.method === 'GET') {
        const n = parseInt(url.searchParams.get('limit') || '200', 10) || 200;
        return sendJson(res, 200, { logs: getLogs(n) });
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  });

  server.on('error', (e) => log(`Dashboard server error: ${e.message}`));
  server.listen(port, () => {
    log(`Dashboard chalu hai: http://localhost:${port} (phone ke browser me kholein — token lazmi hai)`);
  });
  return server;
}
