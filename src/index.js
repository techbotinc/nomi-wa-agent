// Nomi WA Agent — Phase 1 chat agent (original code, Baileys linked-device).
// NOT affiliated with Wapzen, WhatsApp or Meta. Unofficial protocol:
// use a spare/test number first — automation can get a number restricted.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  getContentType,
  Browsers,
} from '@whiskeysockets/baileys';

// Fallback WA Web version (checked 2026-12-02). Used ONLY if the live fetch
// fails (e.g. Termux network hiccup) — an undefined/old version makes
// WhatsApp reject the login with 401 before any QR/code appears.
const FALLBACK_VERSION = [2, 3000, 1056491763];
import { getReply, aiMode, transcribeVoiceNote } from './ai.js';
import { state as app, initState, addLog } from './state.js';
import { startDashboard } from './dashboard.js';

// Runtime settings (allowlist, instructions, model, rejectCalls, replyGroups)
// shared state se aati hain — settings.json (.env par override) se load hoti
// hain aur dashboard se LIVE badli ja sakti hain, restart ke baghair.
initState();

const AUTH_DIR = process.env.AUTH_DIR || 'auth_info';
const PAIRING_NUMBER = (process.env.PAIRING_NUMBER || '').replace(/\D/g, '');
const digits = (jid = '') => jid.split('@')[0].split(':')[0].replace(/\D/g, '');
const OWNER = (process.env.OWNER_NUMBER || app.settings.allowlist[0] || '').replace(/\D/g, '');

let freshRetries = 0;
let reconnectAttempts = 0; // pre-login failures: backoff + cap, taake 408/timeout par tight loop na chale
const logger = pino({ level: 'silent' }); // keep terminal clean; we log ourselves
const log = (...a) => {
  const line = `${new Date().toISOString()} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
  addLog(line); // dashboard ke live logs ke liye ring buffer me bhi
  console.log(line);
};

function allowed(jid) {
  const list = app.settings.allowlist;
  if (!list.length) return true; // no allowlist set = reply to everyone (test carefully!)
  return list.includes(digits(jid));
}
const isOwner = (jid) => OWNER && digits(jid) === OWNER;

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

async function start() {
  app.status = 'connecting';
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version = FALLBACK_VERSION;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch (e) {
    log(`WA version fetch failed (${e.message}) — fallback version ${FALLBACK_VERSION.join('.')} use ho raha hai`);
  }
  log(`WA version: ${version.join('.')} | registered: ${!!state.creds.registered}`);
  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
  });
  sock.ev.on('creds.update', saveCreds);

  // Is socket ki zindagi ke liye flag — band hotay hi pairing retry ruk jaye.
  let closed = false;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Pairing code: QR event ka intezar NA karein. Baileys ka requestPairingCode
  // tab tak 'Connection Closed' deta hai jab tak socket tayyar na ho, is liye
  // socket tayyar hotay hi foran (retry ke sath) mango — QR aane se pehle bhi
  // code mil sakta hai, aur 401/408 par band honay se pehle bhi. QR mode me
  // (PAIRING_NUMBER khali) ye kuch nahi karta — wahan sirf QR chalta hai.
  async function requestPairingCodeWithRetry() {
    if (!PAIRING_NUMBER || state.creds.registered) return;
    log(`Pairing mode: ${PAIRING_NUMBER} ke liye code mang rahe hain…`);
    for (let i = 0; i < 12 && !closed; i++) {
      try {
        const code = await sock.requestPairingCode(PAIRING_NUMBER);
        log(`PAIRING CODE for ${PAIRING_NUMBER}: ${code}  -> WhatsApp > Linked Devices > Link a device > Link with phone number instead (code foran dalen, jaldi expire hota hai)`);
        return;
      } catch (e) {
        if (closed) return;
        await sleep(1500);
      }
    }
    if (!closed) log('Pairing code nahi mil saka — internet check karke npm start dobara chalayein.');
  }
  requestPairingCodeWithRetry();

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !PAIRING_NUMBER) {
      // Sirf QR mode me QR print karo. Pairing mode me QR dikhana confusion
      // hai (usi phone par scan bhi nahi ho sakta) aur server par QR-flow
      // aur code-flow aapas me takra sakte hain. Bara QR (default) — chhota
      // wala Termux/phone screen par mushkil se scan hota tha.
      console.log('\nScan this QR: WhatsApp > Settings > Linked Devices > Link a Device\n');
      qrcode.generate(qr);
    }
    if (connection === 'open') {
      reconnectAttempts = 0;
      app.status = 'connected';
      app.number = digits(sock.user?.id || '');
      log(`CONNECTED as ${app.number} | AI mode: ${aiMode()} | allowlist: ${app.settings.allowlist.length ? app.settings.allowlist.join(',') : '(open — sab ko jawab)'}`);
    }
    if (connection === 'close') {
      closed = true;
      app.status = 'disconnected';
      app.number = '';
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      if (loggedOut && !state.creds.registered && freshRetries < 5) {
        // Stale/partial auth_info from a failed first link — WhatsApp rejects
        // it with 401. Clean it and retry fresh automatically (backoff).
        freshRetries++;
        const wait = freshRetries * 3000;
        log(`Connection closed (code ${code}) — purana adhura auth_info saaf karke ${wait / 1000}s me fresh try #${freshRetries}…`);
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch {}
        setTimeout(() => start().catch((e) => log('Retry failed:', e.message)), wait);
        return;
      }
      if (loggedOut) {
        // Registered session invalidated, ya fresh retries khatm — khamosh
        // latakne ke bajaye saaf message de kar band ho jao.
        log(`Connection closed (code ${code}) — LOGGED OUT. Ab ye process band ho raha hai: rm -rf ${AUTH_DIR} karke npm start dobara chalayein.`);
        process.exit(1);
      }
      // Koi bhi aur close (408 timeout, network blip): foran dobara start
      // NA karein — pehle wala code ~4 dafa/second restart karta tha, socket
      // pair-device tak pohanchta hi nahi tha, is liye QR kabhi aata hi nahi
      // tha. Ab backoff ke sath retry; link honay se pehle 6 nakam koshishon
      // ke baad ruk jao aur saaf wajah batao. Linked session ho to backoff
      // ke sath retry chalta rehta hai.
      reconnectAttempts++;
      if (!state.creds.registered && reconnectAttempts > 6) {
        log(`Connection ${reconnectAttempts} dafa band hui (aakhri code ${code}) — ab ruk raha hun. Internet check karein, phir rm -rf ${AUTH_DIR} karke npm start dobara chalayein.`);
        process.exit(1);
      }
      const wait = Math.min(2000 * reconnectAttempts, 15000);
      log(`Connection closed (code ${code}) — ${wait / 1000}s me dobara try #${reconnectAttempts}…`);
      setTimeout(() => start().catch((e) => log('Reconnect failed:', e.message)), wait);
    }
  });

  // Incoming calls: LOG always; REJECT (Phase 1 has no real call answering —
  // see CALLING.md). rejectCall is the only call API in upstream Baileys.
  sock.ev.on('call', async (calls) => {
    for (const c of calls) {
      log(`CALL EVENT status=${c.status} from=${c.from} id=${c.id} video=${!!c.isVideo}`);
      if (c.status === 'offer' && app.settings.rejectCalls) {
        try {
          await sock.rejectCall(c.id, c.from);
          app.counters.callsRejected++;
          log(`CALL REJECTED id=${c.id} (Phase 1: answering calls is not implemented — see CALLING.md)`);
        } catch (e) {
          log('rejectCall failed:', e.message);
        }
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid || '';
        if (msg.key.fromMe) continue;
        if (jid === 'status@broadcast') continue;
        if (jid.endsWith('@g.us') && !app.settings.replyGroups) continue;
        if (!allowed(jid)) { log(`IGNORED (not in ALLOWLIST) from=${digits(jid)}`); continue; }
        app.counters.messagesReceived++;

        const kind = getContentType(msg.message || {});

        // Voice note / audio: download, save, transcribe if possible.
        if (kind === 'audioMessage') {
          const buf = await downloadMediaMessage(msg, 'buffer', {});
          fs.mkdirSync('downloads', { recursive: true });
          const file = path.join('downloads', `voice-${Date.now()}.ogg`);
          fs.writeFileSync(file, buf);
          log(`VOICE NOTE from=${digits(jid)} saved=${file} bytes=${buf.length}`);
          const transcript = await transcribeVoiceNote(buf);
          if (transcript) {
            log(`VOICE TRANSCRIPT: ${transcript}`);
            if (!app.paused) { await sock.sendMessage(jid, { text: await getReply(transcript) }); app.counters.repliesSent++; }
          } else {
            await sock.sendMessage(jid, {
              text: '[STUB] Voice note mil gaya aur save ho gaya hai, lekin transcription abhi stub hai — is ke liye OPENAI_API_KEY (Whisper) .env me lagayein. Filhal text likh kar bhejein.',
            });
            app.counters.repliesSent++;
          }
          continue;
        }

        const text = extractText(msg);
        if (!text) continue;
        log(`MSG from=${digits(jid)}: ${text.slice(0, 120)}`);

        // Owner commands
        if (isOwner(jid)) {
          if (text === '!pause') { app.paused = true; await sock.sendMessage(jid, { text: 'Agent PAUSED. !resume se chalu karein.' }); continue; }
          if (text === '!resume') { app.paused = false; await sock.sendMessage(jid, { text: 'Agent RESUMED.' }); continue; }
          if (text === '!status') {
            await sock.sendMessage(jid, { text: `Status: ${app.paused ? 'PAUSED' : 'ACTIVE'} | AI mode: ${aiMode()} | Allowlist: ${app.settings.allowlist.length || 'open'}` });
            continue;
          }
        }
        if (app.paused) { log('  (paused — no reply)'); continue; }

        await sock.sendPresenceUpdate('composing', jid).catch(() => {});
        const reply = await getReply(text);
        await sock.sendMessage(jid, { text: reply });
        app.counters.repliesSent++;
        log(`REPLY to=${digits(jid)}: ${reply.slice(0, 120)}`);
      } catch (e) {
        log('Message handling error:', e.message);
      }
    }
  });

  log(`Starting… AI mode: ${aiMode()}${PAIRING_NUMBER ? ` | pairing number configured` : ' | QR mode'}`);
}

startDashboard(log);
start().catch((e) => { console.error('Fatal:', e); process.exit(1); });
