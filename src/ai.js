// AI reply layer — pluggable via environment variables ONLY.
// Keys are read from process.env (set them in .env, which is git-ignored).
// This file never prints, logs or returns any key value.

const SYSTEM = () =>
  process.env.AGENT_INSTRUCTIONS ||
  'You are a helpful WhatsApp assistant. Reply briefly in the same language ' +
    'the user wrote in (Roman Urdu if they write Roman Urdu, otherwise English).';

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

async function geminiOnce(model, text) {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` +
    `?key=${process.env.GEMINI_API_KEY}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM() }] },
      contents: [{ parts: [{ text }] }],
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status} (${model})`);
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
  if (!out) throw new Error(`Gemini returned an empty reply (${model})`);
  return out;
}

async function geminiReply(text) {
  const primary = process.env.GEMINI_MODEL || GEMINI_FALLBACKS[0];
  const chain = [...new Set([primary, ...GEMINI_FALLBACKS])];
  let lastErr;
  for (const model of chain) {
    try {
      return await geminiOnce(model, text);
    } catch (e) {
      lastErr = e; // 404 = model gone, 503 = busy — try the next one
    }
  }
  throw lastErr || new Error('Gemini: no model worked');
}

// --- OpenAI ------------------------------------------------------------------
async function openaiReply(text) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      messages: [
        { role: 'system', content: SYSTEM() },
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

export async function getReply(text) {
  const mode = aiMode();
  try {
    if (mode === 'gemini') return await geminiReply(text);
    if (mode === 'openai') return await openaiReply(text);
  } catch (err) {
    // Never leak the key: only the (key-free) error message is surfaced.
    return `${localReply(text)}\n(AI provider error: ${err.message} — local fallback used)`;
  }
  return localReply(text);
}

// --- Voice-note transcription -------------------------------------------------
// STUB unless OPENAI_API_KEY is set: with a key it tries OpenAI Whisper;
// without one it returns null and the caller tells the user it is a stub.
export async function transcribeVoiceNote(buffer, filename = 'voice.ogg') {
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
