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
} from '@whiskeysockets/baileys';
import { getReply, aiMode, transcribeVoiceNote } from './ai.js';

const AUTH_DIR = process.env.AUTH_DIR || 'auth_info';
const PAIRING_NUMBER = (process.env.PAIRING_NUMBER || '').replace(/\D/g, '');
const digits = (jid = '') => jid.split('@')[0].split(':')[0].replace(/\D/g, '');
const ALLOWLIST = (process.env.ALLOWLIST || '')
  .split(',')
  .map((s) => s.replace(/\D/g, ''))
  .filter(Boolean);
const OWNER = (process.env.OWNER_NUMBER || ALLOWLIST[0] || '').replace(/\D/g, '');
const REJECT_CALLS = (process.env.REJECT_CALLS || 'true').toLowerCase() !== 'false';
const REPLY_GROUPS = (process.env.REPLY_GROUPS || 'false').toLowerCase() === 'true';

let paused = false;
const logger = pino({ level: 'silent' }); // keep terminal clean; we log ourselves
const log = (...a) => console.log(new Date().toISOString(), ...a);

function allowed(jid) {
  if (!ALLOWLIST.length) return true; // no allowlist set = reply to everyone (test carefully!)
  return ALLOWLIST.includes(digits(jid));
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
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: ['Nomi WA Agent', 'Chrome', '1.0.0'],
    syncFullHistory: false,
  });
  sock.ev.on('creds.update', saveCreds);

  // Pairing-code linking (alternative to QR) when a number is configured
  // and this session is not registered yet.
  if (PAIRING_NUMBER && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(PAIRING_NUMBER);
        log(`PAIRING CODE for ${PAIRING_NUMBER}: ${code}  -> WhatsApp > Linked Devices > Link with phone number`);
      } catch (e) {
        log('Pairing code request failed:', e.message);
      }
    }, 3000);
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nScan this QR: WhatsApp > Settings > Linked Devices > Link a Device\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') log(`CONNECTED as ${digits(sock.user?.id || '')} | AI mode: ${aiMode()} | allowlist: ${ALLOWLIST.length ? ALLOWLIST.join(',') : '(open — sab ko jawab)'}`);
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      log(`Connection closed (code ${code})${loggedOut ? ' — logged out, delete AUTH_DIR and link again' : ' — reconnecting…'}`);
      if (!loggedOut) start().catch((e) => log('Reconnect failed:', e.message));
    }
  });

  // Incoming calls: LOG always; REJECT (Phase 1 has no real call answering —
  // see CALLING.md). rejectCall is the only call API in upstream Baileys.
  sock.ev.on('call', async (calls) => {
    for (const c of calls) {
      log(`CALL EVENT status=${c.status} from=${c.from} id=${c.id} video=${!!c.isVideo}`);
      if (c.status === 'offer' && REJECT_CALLS) {
        try {
          await sock.rejectCall(c.id, c.from);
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
        if (jid.endsWith('@g.us') && !REPLY_GROUPS) continue;
        if (!allowed(jid)) { log(`IGNORED (not in ALLOWLIST) from=${digits(jid)}`); continue; }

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
            if (!paused) await sock.sendMessage(jid, { text: await getReply(transcript) });
          } else {
            await sock.sendMessage(jid, {
              text: '[STUB] Voice note mil gaya aur save ho gaya hai, lekin transcription abhi stub hai — is ke liye OPENAI_API_KEY (Whisper) .env me lagayein. Filhal text likh kar bhejein.',
            });
          }
          continue;
        }

        const text = extractText(msg);
        if (!text) continue;
        log(`MSG from=${digits(jid)}: ${text.slice(0, 120)}`);

        // Owner commands
        if (isOwner(jid)) {
          if (text === '!pause') { paused = true; await sock.sendMessage(jid, { text: 'Agent PAUSED. !resume se chalu karein.' }); continue; }
          if (text === '!resume') { paused = false; await sock.sendMessage(jid, { text: 'Agent RESUMED.' }); continue; }
          if (text === '!status') {
            await sock.sendMessage(jid, { text: `Status: ${paused ? 'PAUSED' : 'ACTIVE'} | AI mode: ${aiMode()} | Allowlist: ${ALLOWLIST.length || 'open'}` });
            continue;
          }
        }
        if (paused) { log('  (paused — no reply)'); continue; }

        await sock.sendPresenceUpdate('composing', jid).catch(() => {});
        const reply = await getReply(text);
        await sock.sendMessage(jid, { text: reply });
        log(`REPLY to=${digits(jid)}: ${reply.slice(0, 120)}`);
      } catch (e) {
        log('Message handling error:', e.message);
      }
    }
  });

  log(`Starting… AI mode: ${aiMode()}${PAIRING_NUMBER ? ` | pairing number configured` : ' | QR mode'}`);
}

start().catch((e) => { console.error('Fatal:', e); process.exit(1); });
