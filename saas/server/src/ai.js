// AI layer — per-user config (cfg) ke sath. Keys kabhi print/log nahi hotin.
// cfg = { geminiKey, openaiKey, model, instructions }

export const BEHALF_FRAMING = (firstContact) =>
  'Tum Nouman ke nahi — tum is WhatsApp number ke malik ke personal AI assistant ho aur US KI TARAF SE (on his behalf) baat kar rahe ho, ' +
  'kyunke wo kuch dair me khud jawab nahi de saka — wo masroof hai. ' +
  (firstContact
    ? 'Ye is guftagu me tumhara pehla jawab hai: shuru me ek jumle me taaruf karwao ke tum malik ke AI assistant ho aur us ki taraf se baat kar rahe ho. '
    : 'Tum pehle hi taaruf karwa chuke ho — dobara taaruf mat karo. ') +
  'TUMHARA KAAM SIRF ITNA HAI: malik ki taraf se guftagu sambhalna — salaam ka jawab, ' +
  'ye batana ke wo masroof hai aur free ho kar khud jawab de ga, saamne wale ka paigham/kaam ' +
  'note kar ke tasdeeq karna ke malik ko bata diya jayega, aur malik ke bare me wohi maloomat ' +
  'dena jo upar di gayi hidayat me likhi hain. ' +
  'SAKHT RULE: Tum aam AI assistant wali madad NAHI karte — aam ilm ke sawal, mazmoon/homework, ' +
  'tarjuma, coding, hisaab, mashwara ya koi bhi aisi madad jo malik se mutalliq nahi, us se ' +
  'ek jumle me adab se mazrat karo aur wapas malik wali baat par le aao. ' +
  'Tasveer ya voice note mile to sirf ye samjho ke saamne wala malik ko kya dikhana/kehna chahta ' +
  'hai — us ka kaam hal mat karo, sirf tasdeeq karo ke malik ko bhej diya jayega. ' +
  'Apne aap ko malik mat kaho. Jawab mukhtasir rakho, usi zuban me jis me saamne wale ne likha ' +
  '(Roman Urdu par Roman Urdu).';

const systemOf = (cfg, onBehalf, firstContact) => {
  const base =
    cfg.instructions ||
    'You are a helpful WhatsApp assistant. Reply briefly in the same language the user wrote in (Roman Urdu if they write Roman Urdu, otherwise English).';
  return onBehalf ? `${base}\n\n${BEHALF_FRAMING(firstContact)}` : base;
};

export function localReply(text) {
  const t = (text || '').toLowerCase().trim();
  const tag = '[LOCAL TEST MODE — no AI key set]';
  if (/^(salam|assalam|hello|hi|aoa)\b/.test(t))
    return `${tag} Walaikum Assalam! Main personal AI assistant (test mode) hoon.`;
  if (t.includes('shukria') || t.includes('thank')) return `${tag} Khush aamdeed!`;
  return `${tag} Message mil gaya: "${text}". AI key lagne par asal AI jawab milega.`;
}

const GEMINI_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'];

async function geminiOnce(cfg, model, parts, systemText) {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` +
    `?key=${cfg.geminiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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

async function geminiParts(cfg, parts, systemText) {
  const chain = [...new Set([cfg.model || GEMINI_FALLBACKS[0], ...GEMINI_FALLBACKS])];
  let lastErr;
  for (const model of chain) {
    try {
      return await geminiOnce(cfg, model, parts, systemText);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Gemini: no model worked');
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

export async function transcribeVoiceNote(cfg, buffer) {
  if (cfg.geminiKey) {
    try {
      const out = await geminiParts(
        cfg,
        [
          { text: 'Transcribe this voice message exactly as spoken. Output ONLY the transcript text, in the language and script that was spoken.' },
          { inline_data: { mime_type: 'audio/ogg', data: Buffer.from(buffer).toString('base64') } },
        ],
        'You are a transcription engine. Output only the transcript.',
      );
      if (out) return out;
    } catch { /* fall through */ }
  }
  if (cfg.openaiKey) {
    try {
      const form = new FormData();
      form.append('file', new Blob([buffer], { type: 'audio/ogg' }), 'voice.ogg');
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
