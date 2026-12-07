// AI layer — per-user config (cfg) ke sath. Keys kabhi print/log nahi hotin.
// cfg = { geminiKey, openaiKey, model, instructions }

export const BEHALF_FRAMING = (firstContact) =>
  'You are the personal AI assistant of the owner of this WhatsApp number, and you are speaking ON HIS BEHALF ' +
  'because he could not reply himself in time — he is busy. ' +
  (firstContact
    ? 'This is your first reply in this conversation: begin with one sentence introducing yourself as the owner\'s AI assistant, speaking on his behalf. '
    : 'You have already introduced yourself — do not introduce yourself again. ') +
  'YOUR ONLY JOB: handle the conversation for the owner — return greetings, explain that he is busy and will ' +
  'reply himself when he is free, take the other person\'s message or request and confirm it will be passed to ' +
  'the owner, and share only the information about the owner that is given in the instructions above. ' +
  'STRICT RULE: You do NOT provide general AI-assistant help — no general-knowledge questions, essays/homework, ' +
  'translations, coding, maths, advice, or any help unrelated to the owner. Politely decline in one sentence ' +
  'and bring the conversation back to the owner. ' +
  'If you receive a picture or a voice note, only understand what the sender wants to show or tell the owner — ' +
  'do not do their task; just confirm it will be forwarded to the owner. ' +
  'Never claim to be the owner yourself. Keep replies short and polite, always in English.';

const systemOf = (cfg, onBehalf, firstContact) => {
  const base =
    cfg.instructions ||
    'You are a helpful WhatsApp assistant. Reply briefly in English.';
  const sys = onBehalf ? `${base}\n\n${BEHALF_FRAMING(firstContact)}` : base;
  const lang = { english: ' Always reply in English.', urdu: ' Always reply in Urdu (Urdu script).', roman: ' Always reply in Roman Urdu.', same: ' Reply in the same language and script the sender used.' }[cfg.language] || ' Always reply in English.';
  // Low-confidence mode: the agent marks replies it cannot answer from the
  // owner's instructions with an exact "UNSURE:" prefix. agent.js detects
  // that prefix and holds the reply back instead of sending it.
  const unsure = cfg.lowConfidence
    ? ' IMPORTANT: If a question is about the owner but the instructions above do not give you enough information to answer it correctly, do NOT guess. Begin your reply with exactly "UNSURE:" followed by one short line saying what information is missing. Only use this when you truly cannot answer from the instructions.'
    : '';
  return sys + lang + unsure;
};

export function localReply(text) {
  const t = (text || '').toLowerCase().trim();
  const tag = '[LOCAL TEST MODE — no AI key set]';
  if (/^(salam|assalam|hello|hi|aoa)\b/.test(t))
    return `${tag} Hello! I am the personal AI assistant (test mode).`;
  if (t.includes('shukria') || t.includes('thank')) return `${tag} You are welcome!`;
  return `${tag} Message received: "${text}". Once an AI key is added, you will get real AI replies.`;
}

const GEMINI_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'];

async function geminiOnce(cfg, model, contents, systemText) {
  // The API key travels in a header, never in the URL — URLs get written
  // into proxy/server logs, headers do not.
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents,
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status} (${model})`);
  const data = await res.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
  if (!out) throw new Error(`Gemini returned an empty reply (${model})`);
  return out;
}

// Multi-turn variant: contents is a full Gemini contents array
// ([{role, parts}, ...]). geminiParts below is the single-turn wrapper
// every existing caller uses — its behaviour is unchanged.
async function geminiTurns(cfg, contents, systemText) {
  const chain = [...new Set([cfg.model || GEMINI_FALLBACKS[0], ...GEMINI_FALLBACKS])];
  let lastErr;
  for (const model of chain) {
    try {
      return await geminiOnce(cfg, model, contents, systemText);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Gemini: no model worked');
}

async function geminiParts(cfg, parts, systemText) {
  return geminiTurns(cfg, [{ parts }], systemText);
}

async function openaiReply(cfg, text, systemText) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.openaiKey}` },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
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

export const aiMode = (cfg) => (cfg.geminiKey ? 'gemini' : cfg.openaiKey ? 'openai' : 'local');

export async function getReply(cfg, text, opts = {}) {
  const systemText = systemOf(cfg, !!opts.onBehalf, !!opts.firstContact);
  const mode = aiMode(cfg);
  try {
    if (mode === 'gemini') return await geminiParts(cfg, [{ text }], systemText);
    if (mode === 'openai') return await openaiReply(cfg, text, systemText);
  } catch (err) {
    return `${localReply(text)}\n(AI provider error: ${err.message} — local fallback used)`;
  }
  return localReply(text);
}

// Transcribe an audio buffer with an explicit MIME type. Voice notes are
// audio/ogg; call utterances (callengine.js) are audio/wav. Whisper accepts
// both, so the OpenAI fallback is shared.
export async function transcribeAudio(cfg, buffer, mime = 'audio/ogg') {
  if (cfg.geminiKey) {
    try {
      const out = await geminiParts(
        cfg,
        [
          { text: 'Transcribe this voice message exactly as spoken. Output ONLY the transcript text, in the language and script that was spoken.' },
          { inline_data: { mime_type: mime, data: Buffer.from(buffer).toString('base64') } },
        ],
        'You are a transcription engine. Output only the transcript.',
      );
      if (out) return out;
    } catch { /* fall through */ }
  }
  if (cfg.openaiKey) {
    try {
      const ext = mime.includes('wav') ? 'wav' : 'ogg';
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: mime }), 'voice.' + ext);
      form.append('model', 'whisper-1');
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.openaiKey}` },
        body: form,
      });
      if (!res.ok) throw new Error(`Whisper HTTP ${res.status}`);
      const data = await res.json();
      return data?.text?.trim() || null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function transcribeVoiceNote(cfg, buffer) {
  return transcribeAudio(cfg, buffer, 'audio/ogg');
}

// ---------- Voice calls (callengine.js) ----------
// Same on-behalf persona and scope rules as the text agent (systemOf with
// onBehalf=true), plus live-voice constraints: short spoken sentences only.
// history: [{role: 'user'|'model', text}] — the call so far.
export async function getVoiceReply(cfg, history, userText) {
  const firstContact = !history || history.length === 0;
  const systemText =
    systemOf(cfg, true, firstContact) +
    ' You are speaking on a live VOICE call, not a text chat: every reply must be one or two short spoken sentences, plain words only — no lists, no markdown, no emojis, no links.';
  const mode = aiMode(cfg);
  try {
    if (mode === 'gemini') {
      const contents = [
        ...(history || []).map((h) => ({ role: h.role === 'model' ? 'model' : 'user', parts: [{ text: h.text }] })),
        { role: 'user', parts: [{ text: userText }] },
      ];
      return await geminiTurns(cfg, contents, systemText);
    }
    if (mode === 'openai') {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.openaiKey}` },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: systemText },
            ...(history || []).map((h) => ({ role: h.role === 'model' ? 'assistant' : 'user', content: h.text })),
            { role: 'user', content: userText },
          ],
        }),
      });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
      const data = await res.json();
      const out = data?.choices?.[0]?.message?.content?.trim();
      if (!out) throw new Error('OpenAI returned an empty reply');
      return out;
    }
  } catch (err) {
    return `${localReply(userText)}\n(AI provider error: ${err.message} — local fallback used)`;
  }
  return localReply(userText);
}

// Gemini text-to-speech for call audio. Model chain + request shape are
// the ones proven in the wa-call-lab experiment (2026-12-07). Returns
// { pcmBytes: Buffer (raw 16-bit L16), sampleRate, mimeType, model } or
// null when no Gemini key is set / every model failed. Gemini-only: there
// is no OpenAI TTS fallback in v1.
const TTS_MODELS = ['gemini-2.5-flash-preview-tts', 'gemini-3.1-flash-tts-preview', 'gemini-3.8-flash-tts'];
export async function synthesizeSpeech(cfg, text, voice = 'Kore') {
  if (!cfg.geminiKey) return null;
  for (const model of TTS_MODELS) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.geminiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: String(text || '') }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const inline = parts.map((p) => p.inlineData || p.inline_data).find(Boolean);
      if (!inline?.data) continue;
      const mimeType = inline.mimeType || inline.mime_type || 'audio/L16;rate=24000';
      const rateMatch = /rate=(\d+)/.exec(mimeType);
      return {
        pcmBytes: Buffer.from(inline.data, 'base64'),
        sampleRate: rateMatch ? parseInt(rateMatch[1], 10) : 24000,
        mimeType,
        model,
      };
    } catch { /* try the next TTS model */ }
  }
  return null;
}

// One-line summary of a long text (used for long voice-note transcripts).
// Falls back to the first 140 characters when no AI key is available.
export async function summarizeText(cfg, text) {
  const src = String(text || '');
  const fallback = src.slice(0, 140);
  try {
    if (cfg.geminiKey) {
      const out = await geminiParts(
        cfg,
        [{ text: 'Summarize this voice-note transcript in ONE short line (max 20 words), in the same language as the text:\n' + src }],
        'You write one-line summaries. Output only the summary line.',
      );
      if (out) return out.slice(0, 220);
    } else if (cfg.openaiKey) {
      const out = await openaiReply(cfg, 'Summarize this in ONE short line (max 20 words), in the same language as the text:\n' + src, 'You write one-line summaries. Output only the summary line.');
      if (out) return out.slice(0, 220);
    }
  } catch { /* fall through to the plain fallback */ }
  return fallback;
}

export async function describeImage(cfg, buffer, mime = 'image/jpeg', caption = '') {
  const prompt =
    'Describe this image in detail so someone who cannot see it understands exactly what the sender is showing: ' +
    'objects, people, place, and any visible text (quote text exactly). ' +
    (caption ? `The sender's caption was: "${caption}". ` : '') +
    'Reply with the description only.';
  const b64 = Buffer.from(buffer).toString('base64');
  if (cfg.geminiKey) {
    try {
      const out = await geminiParts(
        cfg,
        [{ text: prompt }, { inline_data: { mime_type: mime, data: b64 } }],
        'You describe images accurately and briefly. Never invent details.',
      );
      if (out) return out;
    } catch { /* fall through */ }
  }
  if (cfg.openaiKey) {
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.openaiKey}` },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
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
