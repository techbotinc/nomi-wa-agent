// Node wrapper around gemini_bridge.py (which uses the connector helper for
// credentialed Gemini access — the API key never enters this process or the
// lab's files).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWavPcm16, encodeWavPcm16, floatToInt16, int16ToFloat } from './audio.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BRIDGE = path.join(root, 'gemini_bridge.py');

function runBridge(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('python3', [BRIDGE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', reject);
    proc.on('close', (code) => {
      const lines = out.trim().split('\n').filter(Boolean);
      let parsed = null;
      try {
        parsed = JSON.parse(lines[lines.length - 1]);
      } catch {
        /* fall through */
      }
      if (!parsed) {
        reject(new Error(`gemini bridge gave no JSON (exit ${code}): ${err.slice(0, 300)}`));
        return;
      }
      if (parsed.error) {
        reject(new Error(`gemini bridge: ${parsed.error} (http ${parsed.http_status ?? '?'})`));
        return;
      }
      resolve(parsed);
    });
  });
}

function tmpFile(suffix) {
  return path.join(os.tmpdir(), `wa-call-lab-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${suffix}`);
}

/** Transcribe a Float32Array utterance (16 kHz mono) to text. */
export async function transcribeUtterance(float32Pcm16k, model) {
  const wavPath = tmpFile('.wav');
  try {
    fs.writeFileSync(wavPath, encodeWavPcm16(floatToInt16(float32Pcm16k), 16000));
    const args = ['transcribe', '--wav', wavPath];
    if (model) args.push('--model', model);
    const res = await runBridge(args);
    return (res.text || '').trim();
  } finally {
    fs.rmSync(wavPath, { force: true });
  }
}

/** Generate the assistant's spoken reply text. history: [{role, text}] */
export async function generateReply(userText, { system, history = [], model } = {}) {
  const args = ['reply', '--prompt', userText, '--history', JSON.stringify(history)];
  if (system) args.push('--system', system);
  if (model) args.push('--model', model);
  const res = await runBridge(args);
  return (res.text || '').trim();
}

/**
 * Synthesize speech. Returns { pcm: Float32Array, sampleRate } where pcm is
 * at the rate Gemini reported (normally 24000 Hz, raw L16). Caller resamples
 * to the call's 16 kHz before feeding.
 */
export async function synthesizeSpeech(text, { model, voice } = {}) {
  const pcmPath = tmpFile('.pcm');
  try {
    const args = ['tts', '--text', text, '--out', pcmPath];
    if (model) args.push('--model', model);
    if (voice) args.push('--voice', voice);
    const res = await runBridge(args);
    const raw = fs.readFileSync(pcmPath);
    const int16 = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2));
    const rateMatch = /rate=(\d+)/.exec(res.mimeType || '');
    const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
    return { pcm: int16ToFloat(int16), sampleRate, mimeType: res.mimeType, model: res.model };
  } finally {
    fs.rmSync(pcmPath, { force: true });
  }
}

/** Decode a WAV buffer (e.g. produced by ffmpeg) to Float32 + rate. */
export function wavToFloat(wavBuffer) {
  const { samples, sampleRate } = decodeWavPcm16(wavBuffer);
  return { pcm: int16ToFloat(samples), sampleRate };
}
