// Regenerate the greeting samples with Gemini TTS.
//   node src/make-greeting.mjs ["custom greeting text"]
// Writes:
//   samples/greeting-24k.pcm  raw TTS output (24 kHz L16) as delivered
//   samples/greeting-16k.pcm  resampled to the call's 16 kHz (session cache)
//   samples/greeting-16k.wav  same, wrapped as WAV for inspection (ffprobe)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { synthesizeSpeech } from './gemini.mjs';
import { encodeWavPcm16, floatToInt16, resampleFloat32 } from './audio.mjs';
import { loadConfig } from './config.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const config = loadConfig();
const text = process.argv[2] || config.greetingText;

const { pcm, sampleRate, model } = await synthesizeSpeech(text, {
  model: config.ttsModel,
  voice: config.ttsVoice,
});
console.log(`TTS via ${model}: ${pcm.length} samples @${sampleRate}Hz (${(pcm.length / sampleRate).toFixed(2)}s)`);

const dir = path.join(root, 'samples');
fs.mkdirSync(dir, { recursive: true });
const rawInt16 = floatToInt16(pcm);
fs.writeFileSync(
  path.join(dir, `greeting-${Math.round(sampleRate / 1000)}k.pcm`),
  Buffer.from(rawInt16.buffer, rawInt16.byteOffset, rawInt16.byteLength),
);
const pcm16k = sampleRate === 16000 ? pcm : resampleFloat32(pcm, sampleRate, 16000);
const int16 = floatToInt16(pcm16k);
fs.writeFileSync(
  path.join(dir, 'greeting-16k.pcm'),
  Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength),
);
fs.writeFileSync(path.join(dir, 'greeting-16k.wav'), encodeWavPcm16(int16, 16000));
console.log(`wrote samples/greeting-16k.pcm + greeting-16k.wav (${(pcm16k.length / 16000).toFixed(2)}s @16kHz mono)`);
