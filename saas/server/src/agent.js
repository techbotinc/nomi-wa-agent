// Ek user ka WhatsApp agent instance (Baileys linked-device).
// Single-tenant wale agent ka sara behaviour yahan per-instance hai:
// 2-minute rule, on-behalf jawab (sirf numaindagi), tasveer/voice samajhna,
// allowlist + LID pehchan, owner commands, call reject + log.
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  getContentType,
  Browsers,
} from '@whiskeysockets/baileys';
import { getReply, transcribeVoiceNote, describeImage, aiMode } from './ai.js';

const FALLBACK_VERSION = [2, 3000, 1056491763];
const digits = (jid = '') => String(jid).split('@')[0].split(':')[0].replace(/\D/g, '');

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

function senderDigits(msg, lidMap) {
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
  constructor({ userId, dir, settings, secrets }) {
    this.userId = userId;
    this.dir = dir; // data/users/<id>/agent/
    this.authDir = path.join(dir, 'auth_info');
    this.settings = settings; // {pairingNumber, allowlist, agentInstructions, geminiModel, autoReplyDelaySeconds, rejectCalls, replyGroups}
    this.cfg = {
      geminiKey: secrets.geminiApiKey || '',
      openaiKey: secrets.openaiApiKey || '',
      model: settings.geminiModel || 'gemini-3.5-flash-lite',
      instructions: settings.agentInstructions || '',
    };
    this.status = 'stopped'; // stopped|starting|awaiting_pairing|connected|error
    this.number = '';
    this.pairingCode = null;
    this.qrDataUrl = null; // QR image (data URL) — code ke sath dashboard me dikhta hai
    this.paused = false;
    this.counters = { messagesReceived: 0, repliesSent: 0, callsRejected: 0 };
    this.startedAt = null;
    this.logs = [];
    this.sock = null;
    this.stopped = true;
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    this.codeRequested = false;
    this.pending = new Map();
    this.greeted = new Set();
    this.lidMap = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'lidmap.json'), 'utf8'));
      for (const [k, v] of Object.entries(raw)) this.lidMap.set(k, v);
    } catch { /* naya user */ }
    this.logger = pino({ level: 'silent' });
  }

  log(...a) {
    const line = `${new Date().toISOString()} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
    this.logs.push(line);
    if (this.logs.length > LOG_LIMIT) this.logs.splice(0, this.logs.length - LOG_LIMIT);
    console.log(`[agent ${this.userId}]`, line);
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
      },
    };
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
      if (!Number.isNaN(n)) s.autoReplyDelaySeconds = Math.min(3600, Math.max(0, n));
    }
    if (patch.rejectCalls !== undefined) s.rejectCalls = !!patch.rejectCalls;
    if (patch.replyGroups !== undefined) s.replyGroups = !!patch.replyGroups;
    if (secretsPatch.geminiApiKey) this.cfg.geminiKey = secretsPatch.geminiApiKey;
    if (secretsPatch.openaiApiKey !== undefined) this.cfg.openaiKey = secretsPatch.openaiApiKey;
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
    await this.connect();
  }

  async stop() {
    this.stopped = true;
    for (const jid of [...this.pending.keys()]) this.cancelPending(jid, 'agent band ho raha hai', true);
    try { this.sock?.ev?.removeAllListeners?.(); this.sock?.end?.(undefined); } catch { /* ignore */ }
    this.sock = null;
    this.status = 'stopped';
    this.pairingCode = null;
    this.log('Agent STOPPED');
  }

  async restart() {
    await this.stop();
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    await this.start();
  }

  // Pairing dobara chahiye ho to auth saaf karke fresh start (dashboard button)
  async repair() {
    await this.stop();
    try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
    this.freshRetries = 0;
    this.reconnectAttempts = 0;
    this.codeRequested = false;
    this.log('Auth cleared — restarting for fresh pairing');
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
          if (transcript) { this.log(`VOICE TRANSCRIPT: ${transcript}`); segments.push(`[Voice note] ${transcript}`); }
          else segments.push('[Voice note aaya hai lekin agent use sun nahi saka — malik khud sun le ga]');
        } else if (item.type === 'image') {
          const buf = fs.readFileSync(item.file);
          const desc = await describeImage(this.cfg, buf, item.mime, item.caption || '');
          if (desc) { this.log(`IMAGE DESC: ${desc.slice(0, 160)}`); segments.push(`[Image description] ${desc}${item.caption ? ` (caption: ${item.caption})` : ''}`); }
          else segments.push('[Ek tasveer bheji gayi hai lekin agent use khol nahi saka — malik khud dekhe ga]');
        }
      }
      const combined = segments.join('\n');
      if (!combined.trim()) return;
      const firstContact = !this.greeted.has(jid);
      await this.sock.sendPresenceUpdate('composing', jid).catch(() => {});
      const reply = await getReply(this.cfg, `Saamne wale ne ye paigham bheje hain:\n${combined}`, { onBehalf: true, firstContact });
      this.greeted.add(jid);
      await this.sock.sendMessage(jid, { text: reply });
      this.counters.repliesSent++;
      this.log(`BEHALF REPLY to=${digits(jid)}: ${reply.slice(0, 120)}`);
    } catch (e) {
      this.log('Auto-reply error:', e.message);
    }
  }

  async connect() {
    if (this.stopped) return;
    fs.mkdirSync(this.authDir, { recursive: true });
    const { state: authState, saveCreds } = await useMultiFileAuthState(this.authDir);
    let version = FALLBACK_VERSION;
    try {
      const v = await fetchLatestBaileysVersion();
      if (Array.isArray(v?.version) && v.version.length === 3) version = v.version;
    } catch { /* fallback */ }
    const registered = !!authState.creds.registered;
    this.log(`WA version: ${version.join('.')} | registered: ${registered}`);
    if (!registered) this.status = 'awaiting_pairing';

    const sock = makeWASocket({
      version,
      auth: authState,
      logger: this.logger,
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      syncFullHistory: false,
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (u) => {
      const { connection, lastDisconnect, qr } = u;
      if (qr && !authState.creds.registered) {
        // QR image hamesha taza rakho (har ~20s naya QR ata hai) — dashboard
        // code ke sath QR bhi dikhata hai, user jo asan lage chun le.
        try { this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 264 }); } catch { /* ignore */ }
        // Pairing code SIRF QR event par mango — socket bante hi mangne se
        // server 401 deta tha aur code badalta rehta tha (seekha hua sabak).
        if (!this.codeRequested && this.settings.pairingNumber) {
          this.codeRequested = true;
          try {
            const code = await sock.requestPairingCode(this.settings.pairingNumber);
            this.pairingCode = code;
            this.log(`PAIRING CODE: ${code} — shown on the dashboard; enter it in WhatsApp > Linked Devices > Link with phone number`);
          } catch (e) {
            this.codeRequested = false;
            this.log('Pairing code request failed:', e.message);
          }
        }
      }
      if (connection === 'open') {
        this.status = 'connected';
        this.number = digits(sock.user?.id || '');
        this.pairingCode = null;
        this.qrDataUrl = null;
        this.freshRetries = 0;
        this.reconnectAttempts = 0;
        this.log(`CONNECTED as ${this.number} | AI mode: ${aiMode(this.cfg)} | allowlist: ${this.settings.allowlist.join(',') || 'open'}`);
      }
      if (connection === 'close') {
        if (this.stopped) return;
        const code = lastDisconnect?.error?.output?.statusCode;
        this.log(`Connection closed (code ${code ?? '?'})`);
        // Live registered state dekho — closure wala 'registered' pairing ke
        // baad purana ho sakta hai; paired auth ko galti se wipe karna tabahi hai.
        const liveRegistered = !!authState.creds.registered;
        if (!liveRegistered) {
          // --- Pairing ka intezar: QR expire (408) nakami NAHI hoti ---
          // WhatsApp har ~2 min baad QR ka cycle band karke naya mangta hai;
          // pehle ye close 'failure' gin kar agent 40s me ERROR ho jata tha.
          if (code === 408 || code === 428 || code === 515 || code === DisconnectReason.connectionLost || code === DisconnectReason.timedOut || code === DisconnectReason.connectionClosed || code === DisconnectReason.restartRequired) {
            this.codeRequested = false; // naye socket par fresh code ayega
            this.pairingCode = null;
            this.status = 'awaiting_pairing';
            setTimeout(() => this.connect(), 1500);
            return;
          }
          // --- Asal kharab session (401/403/500): auth saaf karke chand fresh koshishen ---
          if (code === 401 || code === 403 || code === 500 || code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden || code === DisconnectReason.badSession) {
            if (this.freshRetries < 2) {
              this.freshRetries++;
              this.codeRequested = false;
              this.pairingCode = null;
              try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
              this.log('Session was invalid — auth cleared, fresh pairing starting (new code will appear on the dashboard)');
              this.status = 'awaiting_pairing';
              setTimeout(() => this.connect(), 2000);
            } else {
              this.status = 'error';
              this.log('Pairing failed repeatedly — use Restart on the dashboard or set up again. Check the number and code are correct.');
            }
            return;
          }
          // --- Unknown code: waqti samajh kar kuch dafa reconnect, phir error ---
          this.reconnectAttempts++;
          if (this.reconnectAttempts <= 5) {
            this.status = 'awaiting_pairing';
            setTimeout(() => this.connect(), Math.min(2000 * this.reconnectAttempts, 10000));
          } else {
            this.status = 'error';
            this.log(`Pairing stuck (last close code ${code ?? '?'}) — use Restart on the dashboard.`);
          }
          return;
        }
        // --- Paired hai: aam reconnect (515 restartRequired bhi yahi ata hai) ---
        if (code === DisconnectReason.loggedOut || code === 401) {
          // WhatsApp se logout ho gaya — fresh pairing ki zaroorat hai
          try { fs.rmSync(this.authDir, { recursive: true, force: true }); } catch { /* ignore */ }
          this.codeRequested = false;
          this.pairingCode = null;
          this.status = 'awaiting_pairing';
          setTimeout(() => this.connect(), 2000);
          return;
        }
        this.status = 'starting';
        this.reconnectAttempts++;
        const wait = Math.min(2000 * this.reconnectAttempts, 12000);
        setTimeout(() => this.connect(), wait);
      }
    });

    sock.ev.on('call', async (calls) => {
      for (const c of calls) {
        if (c.status !== 'offer') continue;
        this.log(`CALL EVENT from=${digits(c.from)} id=${c.id} — calls are only logged/rejected, the AI does not answer calls`);
        if (this.settings.rejectCalls) {
          try {
            await sock.rejectCall(c.id, c.from);
            this.counters.callsRejected++;
            this.log(`CALL REJECTED id=${c.id}`);
          } catch (e) {
            this.log('rejectCall failed:', e.message);
          }
        }
      }
    });

    const learnFromContacts = (contacts) => {
      for (const c of contacts || []) {
        if (c.lid && c.jid) this.learnLid(digits(c.lid), digits(c.jid));
        else if (c.id?.endsWith('@lid') && c.jid) this.learnLid(digits(c.id), digits(c.jid));
      }
    };
    sock.ev.on('contacts.upsert', learnFromContacts);
    sock.ev.on('contacts.update', learnFromContacts);
    sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => this.learnLid(digits(lid), digits(jid)));

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const m of messages) {
        const rj = m.key?.remoteJid || '';
        const q = this.pending.get(rj);
        if (m.key?.fromMe && q && Number(m.messageTimestamp || 0) * 1000 >= q.createdAt - 5000) {
          this.cancelPending(rj, 'malik ne khud jawab de diya');
        }
      }
      if (type !== 'notify') return;
      for (const msg of messages) {
        try {
          const jid = msg.key.remoteJid || '';
          if (msg.key.fromMe) continue;
          if (jid === 'status@broadcast') continue;
          if (jid.endsWith('@g.us') && !this.settings.replyGroups) continue;
          if (jid.endsWith('@lid') && msg.key.senderPn) this.learnLid(digits(jid), digits(msg.key.senderPn));
          if (jid.endsWith('@g.us') && msg.key.participant?.endsWith('@lid') && msg.key.participantPn) {
            this.learnLid(digits(msg.key.participant), digits(msg.key.participantPn));
          }
          const fromDigits = senderDigits(msg, this.lidMap);
          const list = this.settings.allowlist;
          const isOwner = this.settings.ownerNumber && fromDigits === this.settings.ownerNumber;
          if (list.length && !list.includes(fromDigits) && !isOwner) {
            this.log(`IGNORED (not in ALLOWLIST) from=${fromDigits}${msg.pushName ? ` name=${msg.pushName}` : ''}`);
            continue;
          }
          this.counters.messagesReceived++;
          const kind = getContentType(msg.message || {});
          const text = extractText(msg);

          if (text && isOwner) {
            if (text === '!pause') { this.setPaused(true); await sock.sendMessage(jid, { text: 'Agent PAUSED. Send !resume to start again.' }); continue; }
            if (text === '!resume') { this.setPaused(false); await sock.sendMessage(jid, { text: 'Agent RESUMED.' }); continue; }
            if (text === '!status') {
              await sock.sendMessage(jid, { text: `Status: ${this.paused ? 'PAUSED' : 'ACTIVE'} | AI: ${aiMode(this.cfg)} | Allowlist: ${list.length || 'open'} | Delay: ${this.settings.autoReplyDelaySeconds}s` });
              continue;
            }
          }
          if (this.paused) { this.log('  (paused — not queued)'); continue; }

          if (kind === 'audioMessage') {
            const buf = await downloadMediaMessage(msg, 'buffer', {});
            const dlDir = path.join(this.dir, 'downloads');
            fs.mkdirSync(dlDir, { recursive: true });
            const file = path.join(dlDir, `voice-${Date.now()}.ogg`);
            fs.writeFileSync(file, buf);
            this.log(`VOICE NOTE from=${fromDigits} saved bytes=${buf.length} — queued`);
            this.enqueue(jid, { type: 'voice', file });
            continue;
          }
          if (kind === 'imageMessage') {
            const buf = await downloadMediaMessage(msg, 'buffer', {});
            const dlDir = path.join(this.dir, 'downloads');
            fs.mkdirSync(dlDir, { recursive: true });
            const file = path.join(dlDir, `img-${Date.now()}.jpg`);
            fs.writeFileSync(file, buf);
            const mime = msg.message.imageMessage?.mimetype || 'image/jpeg';
            this.log(`IMAGE from=${fromDigits} saved bytes=${buf.length} — queued`);
            this.enqueue(jid, { type: 'image', file, mime, caption: text });
            continue;
          }
          if (!text) { this.log(`UNSUPPORTED kind=${kind} from=${fromDigits}`); continue; }
          this.log(`MSG from=${fromDigits}: ${text.slice(0, 120)}`);
          this.enqueue(jid, { type: 'text', text });
        } catch (e) {
          this.log('Message handling error:', e.message);
        }
      }
    });

    this.log(`Starting… AI mode: ${aiMode(this.cfg)} | pairing number: ${this.settings.pairingNumber || '—'}`);
  }
}
