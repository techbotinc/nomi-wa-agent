// AI reply layer — pluggable via environment variables ONLY.
// Keys are read from process.env (set them in .env, which is git-ignored).
// This file never prints, logs or returns any key value.

const SYSTEM = () =>
  process.env.AGENT_INSTRUCTIONS ||
  'You are a helpful WhatsApp assistant. Reply briefly in the same language ' +
    'the user wrote in (Roman Urdu if they write Roman Urdu, otherwise English).';

// --- Personal-agent (on-behalf) framing — Nouman ki hidayat 2026-12-02 -----
// Agent Nouman ka zaati numainda hai: sirf US KI TARAF SE baat karta hai.
// Ye aam AI assistant NAHI hai — Gemini/ChatGPT jaisi aam madad (aam sawal
// jawab, mazmoon, homework, tarjuma, coding, mashwara waghera) kisi ko nahi
// deta. Tasveer/voice note sirf ye samajhne ke liye dekhta/sunta hai ke
// saamne wala Nouman se kya kehna chahta hai — us ka kaam hal nahi karta.
export const BEHALF_FRAMING = (firstContact) =>
  'Tum Nouman ke personal AI assistant ho aur US KI TARAF SE (on his behalf) baat kar rahe ho, ' +
  'kyunke wo 2 minute ke andar jawab nahi de saka — wo masroof hai. ' +
  (firstContact
    ? 'Ye is guftagu me tumhara pehla jawab hai: shuru me ek jumle me taaruf karwao ke tum Nouman ke AI assistant ho aur us ki taraf se baat kar rahe ho. '
    : 'Tum pehle hi taaruf karwa chuke ho — dobara taaruf mat karo. ') +
  'TUMHARA KAAM SIRF ITNA HAI: Nouman ki taraf se guftagu sambhalna — salaam ka jawab, ' +
  'ye batana ke wo masroof hai aur free ho kar khud jawab de ga, saamne wale ka paigham/kaam ' +
  'note kar ke tasdeeq karna ke Nouman ko bata diya jayega, aur Nouman ke bare me wohi maloomat ' +
  'dena jo upar di gayi hidayat me likhi hain. ' +
  'SAKHT RULE: Tum aam AI assistant wali madad NAHI karte — aam ilm ke sawal, mazmoon/homework, ' +
  'tarjuma, coding, hisaab, mashwara ya koi bhi aisi madad jo Nouman se mutalliq nahi, us se ' +
  'ek jumle me adab se mazrat karo aur wapas Nouman wali baat par le aao (masalan: "Ye main nahi ' +
  'kar sakta, main sirf Nouman ki taraf se paigham lene ke liye hoon — aap apna kaam bata dein, ' +
  'wo khud jawab de dein ge"). ' +
  'Tasveer ya voice note mile to sirf ye samjho ke saamne wala Nouman ko kya dikhana/kehna chahta ' +
  'hai — us ka kaam (masalan tasveer me likha sawal) hal mat karo, sirf tasdeeq karo ke Nouman ko ' +
  'bhej diya jayega aur wo khud dekhe ga. ' +
  'Apne aap ko Nouman mat kaho. Jawab mukhtasir rakho, usi zuban me jis me saamne wale ne likha ' +
  '(Roman Urdu par Roman Urdu).';

// --- Local test mode (no key set): clearly labelled, rule-based only. -------
export function localReply(text) {
  const t = (text || '').toLowerCase().trim();
  const tag = '[LOCAL TEST MODE — no AI key set]';
  if (/^(salam|assalam|hello|hi|aoa)\b/.test(t))
    return `${tag} Walaikum Assalam! Main Nomi WA Agent (test mode) hoon. "help" likhein.`;
  if (t === 'help' || t.includes('madad'))
    return `${tag} Commands: !pause (band), !resume (chalu), !status. Warna koi bhi sawal likhein — AI key lagne par asal AI jawab dega.`;
  if (t.includes('time') || t.includes('waqt'))
    return `${tag} Abhi ka waqt: ${new Date().toLocaleString()}`;
  if (t.includes('name') || t.includes('naam') || t.includes('kon ho'))
    return `${tag} Main Nomi WA Agent hoon — Baileys par bana hua apna prototype.`;
  if (t.includes('shukria') || t.includes('thank'))
    return `${tag} Khush aamdeed!`;
  return `${tag} Message mil gaya: "${text}". AI key (.env me GEMINI_API_KEY ya OPENAI_API_KEY) lagayein to asal AI jawab milega.`;
}

// --- Gemini (Google AI Studio) ----------------------------------------------
// Model notes (verified with a real key on 2026-12-02): gemini-2.0-flash and
// the 2.5 family are GONE / not available to new users (HTTP 404). The
// flash-lite 3.x models answer fine; the big flash models often return
// 503 (high demand). So: primary + fallback chain, first success wins.
const GEMINI_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'];

async function geminiOnce(model, parts, systemText) {
  // The API key travels in a header, never in the URL — URLs get written
  // into proxy/server logs, headers do not.
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY || '' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [{ parts }],
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status} (${model})`);
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
  if (!out) throw new Error(`Gemini returned an empty reply (${model})`);
  return out;
}

// Parts-based call (text + optional inline media) with the model fallback
// chain — text replies, audio transcription aur image samajhna teeno isi se.
async function geminiParts(parts, systemText = SYSTEM()) {
  const primary = process.env.GEMINI_MODEL || GEMINI_FALLBACKS[0];
  const chain = [...new Set([primary, ...GEMINI_FALLBACKS])];
  let lastErr;
  for (const model of chain) {
    try {
      return await geminiOnce(model, parts, systemText);
    } catch (e) {
      lastErr = e; // 404 = model gone, 503 = busy — try the next one
    }
  }
  throw lastErr || new Error('Gemini: no model worked');
}

const geminiReply = (text, systemText) => geminiParts([{ text }], systemText);

// --- OpenAI ------------------------------------------------------------------
async function openaiReply(text, systemText = SYSTEM()) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: text },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
  const data = await res.json();
  const out = data?.choices?.[0]?.message?.content?.trim();
  if (!out) throw new Error('OpenAI returned an empty reply');
  return out;
}

// Provider selection: AI_PROVIDER=gemini|openai|local, or auto-detect by key.
export function aiMode() {
  const p = (process.env.AI_PROVIDER || '').toLowerCase();
  if (p === 'gemini' && process.env.GEMINI_API_KEY) return 'gemini';
  if (p === 'openai' && process.env.OPENAI_API_KEY) return 'openai';
  if (p === 'local') return 'local';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return 'local';
}

// opts.onBehalf: personal-agent mode — jawab Nouman ki taraf se hoga aur
// BEHALF_FRAMING (sirf numaindagi, aam AI madad nahi) system me shamil hogi.
// opts.firstContact: is chat me pehla behalf jawab — taaruf shamil karo.
export async function getReply(text, opts = {}) {
  const systemText = opts.onBehalf
    ? `${SYSTEM()}\n\n${BEHALF_FRAMING(!!opts.firstContact)}`
    : SYSTEM();
  const mode = aiMode();
  try {
    if (mode === 'gemini') return await geminiReply(text, systemText);
    if (mode === 'openai') return await openaiReply(text, systemText);
  } catch (err) {
    // Never leak the key: only the (key-free) error message is surfaced.
    return `${localReply(text)}\n(AI provider error: ${err.message} — local fallback used)`;
  }
  return localReply(text);
}

// --- Voice-note transcription -------------------------------------------------
// Pehle Gemini (audio samajhta hai — koi extra key nahi chahiye), phir
// OpenAI Whisper agar us ki key ho. Dono na hon to null (caller stub batata
// hai) — kabhi nakli transcript nahi banta.
export async function transcribeVoiceNote(buffer, filename = 'voice.ogg') {
  if (process.env.GEMINI_API_KEY) {
    try {
      const out = await geminiParts(
        [
          { text: 'Transcribe this voice message exactly as spoken. Output ONLY the transcript text, in the language and script that was spoken.' },
          { inline_data: { mime_type: 'audio/ogg', data: Buffer.from(buffer).toString('base64') } },
        ],
        'You are a transcription engine. Output only the transcript.',
      );
      if (out) return out;
    } catch { /* fall through to Whisper */ }
  }
  if (!process.env.OPENAI_API_KEY) return null; // stub mode
  try {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: 'audio/ogg' }), filename);
    form.append('model', 'whisper-1');
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      body: form,
    });
    if (!res.ok) throw new Error(`Whisper HTTP ${res.status}`);
    const data = await res.json();
    return data?.text?.trim() || null;
  } catch {
    return null;
  }
}

// --- Image samajhna -------------------------------------------------------------
// Tasveer ko text description me badlo taake behalf jawab usi buniyad par
// bane. Gemini vision pehle; OpenAI key ho to gpt-4o-mini vision fallback.
// Koi provider na ho to null.
export async function describeImage(buffer, mime = 'image/jpeg', caption = '') {
  const prompt =
    'Describe this image in detail so someone who cannot see it understands exactly what the sender is showing: ' +
    'objects, people, place, and any visible text (quote text exactly). ' +
    (caption ? `The sender's caption was: "${caption}". ` : '') +
    'Reply with the description only.';
  const b64 = Buffer.from(buffer).toString('base64');
  if (process.env.GEMINI_API_KEY) {
    try {
      const out = await geminiParts(
        [{ text: prompt }, { inline_data: { mime_type: mime, data: b64 } }],
        'You describe images accurately and briefly. Never invent details.',
      );
      if (out) return out;
    } catch { /* fall through */ }
  }
  if (process.env.OPENAI_API_KEY) {
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } },
              ],
            },
          ],
        }),
      });
      if (!res.ok) throw new Error(`OpenAI vision HTTP ${res.status}`);
      const data = await res.json();
      const out = data?.choices?.[0]?.message?.content?.trim();
      if (out) return out;
    } catch { /* fall through */ }
  }
  return null;
}
