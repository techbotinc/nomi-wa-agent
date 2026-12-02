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
import { getReply, aiMode, transcribeVoiceNote, describeImage } from './ai.js';
import { state as app, initState, addLog, senderDigits } from './state.js';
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

// LID -> asal number ki seekhi hui mapping (lidmap.json me save hoti hai,
// restart ke baad bhi rehti hai). Sources: message ke senderPn,
// contacts.upsert/update events, chats.phoneNumberShare event.
const LIDMAP_FILE = path.join(process.cwd(), 'lidmap.json');
const lidMap = new Map();
try {
  const raw = JSON.parse(fs.readFileSync(LIDMAP_FILE, 'utf8'));
  for (const [k, v] of Object.entries(raw)) lidMap.set(k, v);
} catch { /* pehli dafa — khali map */ }
function learnLid(lidDigits, pnDigits) {
  if (!lidDigits || !pnDigits || lidDigits === pnDigits) return;
  if (lidMap.get(lidDigits) === pnDigits) return;
  lidMap.set(lidDigits, pnDigits);
  try { fs.writeFileSync(LIDMAP_FILE, JSON.stringify(Object.fromEntries(lidMap), null, 1)); } catch { /* ignore */ }
}

function allowedDigits(d) {
  const list = app.settings.allowlist;
  if (!list.length) return true; // no allowlist set = reply to everyone (test carefully!)
  return list.includes(d);
}
const isOwnerDigits = (d) => OWNER && d === OWNER;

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

  // Pairing code SIRF QR event par mango. Test se sabit (2026-12-02):
  // socket bante hi foran requestPairingCode karne se server ~1-2s me
  // 401 de kar connection band kar deta hai — code bekaar ho jata hai.
  // QR event ka matlab hai socket ka pairing flow tayyar hai; wahan code
  // mangne se connection khula rehta hai aur code asal me kaam karta hai.
  let pairingRequested = false;

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      // QR hamesha print karo (fallback: dusri screen se scan ho sakta hai),
      // aur pairing number set ho to sath me code bhi — jo asan ho.
      console.log('\nScan this QR: WhatsApp > Settings > Linked Devices > Link a Device\n');
      qrcode.generate(qr);
      if (PAIRING_NUMBER && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(PAIRING_NUMBER);
          log(`PAIRING CODE for ${PAIRING_NUMBER}: ${code}  -> WhatsApp > Linked Devices > Link a device > Link with phone number instead (code foran dalen, jaldi expire hota hai)`);
        } catch (e) {
          pairingRequested = false; // next QR refresh par dobara try hoga
          log('Pairing code request failed (next QR par retry hoga):', e.message);
        }
      }
    }
    if (connection === 'open') {
      reconnectAttempts = 0;
      app.status = 'connected';
      app.number = digits(sock.user?.id || '');
      log(`CONNECTED as ${app.number} | AI mode: ${aiMode()} | allowlist: ${app.settings.allowlist.length ? app.settings.allowlist.join(',') : '(open — sab ko jawab)'}`);
    }
    if (connection === 'close') {
      app.status = 'disconnected';
      app.number = '';
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      if (loggedOut && !state.creds.registered && freshRetries < 1) {
        // Stale/partial auth_info from a failed first link — WhatsApp rejects
        // it with 401. Ek dafa khud saaf karke fresh try; baar baar saaf
        // karne se pairing code har dafa badal jata hai aur user jo code
        // dalta hai wo purana ho jata hai — is liye sirf 1 auto-retry.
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

  // LID -> number mapping contacts se bhi seekho (jid + lid dono milein to)
  const learnFromContacts = (contacts) => {
    for (const c of contacts || []) {
      if (c.lid && c.jid) learnLid(digits(c.lid), digits(c.jid));
      else if (c.id?.endsWith('@lid') && c.jid) learnLid(digits(c.id), digits(c.jid));
    }
  };
  sock.ev.on('contacts.upsert', learnFromContacts);
  sock.ev.on('contacts.update', learnFromContacts);
  sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => learnLid(digits(lid), digits(jid)));

  // --- Personal-agent mode: 2-minute rule ---------------------------------
  // Paigham aane par agent FORAN jawab nahi deta. Har chat ki apni queue +
  // timer hai (default 120s, dashboard/.env se badal sakta hai):
  //  - Nouman khud is doran jawab de de (fromMe message) -> queue cancel,
  //    agent chup rehta hai.
  //  - Waqt pura ho jaye -> queue ke tamam paigham (text + tasveer ki
  //    tafseel + voice note ka transcript) mila kar EK jawab Nouman ki
  //    taraf se (BEHALF_FRAMING ke sath) jata hai.
  const pending = new Map(); // jid -> { items: [], timer, createdAt }
  const greeted = new Set(); // jin chats me taaruf ho chuka (is run me)

  function cancelPending(jid, reason) {
    const q = pending.get(jid);
    if (!q) return;
    clearTimeout(q.timer);
    pending.delete(jid);
    log(`AUTO-REPLY CANCELLED for ${digits(jid)} — ${reason}`);
  }

  async function firePending(jid) {
    const q = pending.get(jid);
    if (!q) return;
    pending.delete(jid);
    if (app.paused) { log(`AUTO-REPLY DROPPED for ${digits(jid)} — agent paused hai`); return; }
    try {
      const segments = [];
      for (const item of q.items) {
        if (item.type === 'text') {
          segments.push(item.text);
        } else if (item.type === 'voice') {
          const buf = fs.readFileSync(item.file);
          const transcript = await transcribeVoiceNote(buf);
          if (transcript) { log(`VOICE TRANSCRIPT: ${transcript}`); segments.push(`[Voice note] ${transcript}`); }
          else segments.push('[Voice note aaya hai lekin agent use sun nahi saka — Nouman khud sun le ga]');
        } else if (item.type === 'image') {
          const buf = fs.readFileSync(item.file);
          const desc = await describeImage(buf, item.mime, item.caption || '');
          if (desc) { log(`IMAGE DESC: ${desc.slice(0, 160)}`); segments.push(`[Tasveer bheji gayi hai — us ki tafseel] ${desc}${item.caption ? ` (caption: ${item.caption})` : ''}`); }
          else segments.push('[Ek tasveer bheji gayi hai lekin agent use khol nahi saka — Nouman khud dekhe ga]');
        }
      }
      const combined = segments.join('\n');
      if (!combined.trim()) return;
      const firstContact = !greeted.has(jid);
      await sock.sendPresenceUpdate('composing', jid).catch(() => {});
      const reply = await getReply(
        `Saamne wale ne ye paigham bheje hain:\n${combined}`,
        { onBehalf: true, firstContact },
      );
      greeted.add(jid);
      await sock.sendMessage(jid, { text: reply });
      app.counters.repliesSent++;
      log(`BEHALF REPLY to=${digits(jid)}: ${reply.slice(0, 120)}`);
    } catch (e) {
      log('Auto-reply error:', e.message);
    }
  }

  function enqueue(jid, item) {
    const delay = app.settings.autoReplyDelaySeconds ?? 120;
    let q = pending.get(jid);
    if (!q) {
      q = { items: [], createdAt: Date.now(), timer: null };
      q.timer = setTimeout(() => { firePending(jid); }, delay * 1000);
      pending.set(jid, q);
      log(`AUTO-REPLY scheduled for ${digits(jid)} in ${delay}s (Nouman khud jawab de to cancel ho jayega)`);
    }
    q.items.push(item);
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // Nouman ke apne bheje hue messages (fromMe) — kisi bhi upsert type me
    // aayein, pending behalf jawab cancel kar do. Waqt ki pabandi: sirf wo
    // fromMe jo queue banne ke baad ka ho (purani history sync cancel na kare).
    for (const m of messages) {
      const rj = m.key?.remoteJid || '';
      const q = pending.get(rj);
      if (m.key?.fromMe && q && Number(m.messageTimestamp || 0) * 1000 >= q.createdAt - 5000) {
        cancelPending(rj, 'Nouman ne khud jawab de diya');
      }
    }
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid || '';
        if (msg.key.fromMe) continue;
        if (jid === 'status@broadcast') continue;
        if (jid.endsWith('@g.us') && !app.settings.replyGroups) continue;
        // Kuch contacts naye WhatsApp par @lid (gumnam 15-digit id) se aate
        // hain — asal number msg.key.senderPn / participantPn me hota hai
        // (Baileys 6.7.24), warna seekhi hui lidMap se milta hai. Allowlist
        // aur owner ka check ASAL number par hota hai; jawab asal jid par.
        if (jid.endsWith('@lid') && msg.key.senderPn) learnLid(digits(jid), digits(msg.key.senderPn));
        if (jid.endsWith('@g.us') && msg.key.participant?.endsWith('@lid') && msg.key.participantPn) {
          learnLid(digits(msg.key.participant), digits(msg.key.participantPn));
        }
        const fromDigits = senderDigits(msg, lidMap);
        if (!allowedDigits(fromDigits)) { log(`IGNORED (not in ALLOWLIST) from=${fromDigits}${msg.pushName ? ` name=${msg.pushName}` : ''}`); continue; }
        app.counters.messagesReceived++;

        const kind = getContentType(msg.message || {});
        const text = extractText(msg);

        // Owner commands — ye FORAN amal hote hain, queue me nahi jate.
        if (text && isOwnerDigits(fromDigits)) {
          if (text === '!pause') { app.paused = true; await sock.sendMessage(jid, { text: 'Agent PAUSED. !resume se chalu karein.' }); continue; }
          if (text === '!resume') { app.paused = false; await sock.sendMessage(jid, { text: 'Agent RESUMED.' }); continue; }
          if (text === '!status') {
            await sock.sendMessage(jid, { text: `Status: ${app.paused ? 'PAUSED' : 'ACTIVE'} | AI mode: ${aiMode()} | Allowlist: ${app.settings.allowlist.length || 'open'} | Auto-reply delay: ${app.settings.autoReplyDelaySeconds}s` });
            continue;
          }
        }
        if (app.paused) { log('  (paused — queue nahi hua)'); continue; }

        // Voice note / audio: download + save abhi, samajhna fire ke waqt.
        if (kind === 'audioMessage') {
          const buf = await downloadMediaMessage(msg, 'buffer', {});
          fs.mkdirSync('downloads', { recursive: true });
          const file = path.join('downloads', `voice-${Date.now()}.ogg`);
          fs.writeFileSync(file, buf);
          log(`VOICE NOTE from=${fromDigits} saved=${file} bytes=${buf.length} — queue me gaya`);
          enqueue(jid, { type: 'voice', file });
          continue;
        }

        // Tasveer: download + save abhi, vision se samajhna fire ke waqt.
        if (kind === 'imageMessage') {
          const buf = await downloadMediaMessage(msg, 'buffer', {});
          fs.mkdirSync('downloads', { recursive: true });
          const file = path.join('downloads', `img-${Date.now()}.jpg`);
          fs.writeFileSync(file, buf);
          const mime = msg.message.imageMessage?.mimetype || 'image/jpeg';
          log(`IMAGE from=${fromDigits} saved=${file} bytes=${buf.length} — queue me gaya`);
          enqueue(jid, { type: 'image', file, mime, caption: text });
          continue;
        }

        if (!text) { log(`UNSUPPORTED kind=${kind} from=${fromDigits} — queue nahi hua`); continue; }
        log(`MSG from=${fromDigits}: ${text.slice(0, 120)}`);
        enqueue(jid, { type: 'text', text });
      } catch (e) {
        log('Message handling error:', e.message);
      }
    }
  });

  log(`Starting… AI mode: ${aiMode()}${PAIRING_NUMBER ? ` | pairing number configured` : ' | QR mode'}`);
}

startDashboard(log);
start().catch((e) => { console.error('Fatal:', e); process.exit(1); });
