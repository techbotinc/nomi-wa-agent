// PCM audio utilities for WhatsApp call answering (callengine.js).
// Adapted from the wa-call-lab experiment (proven live 2026-12-07).
//
// Format facts (verified against @zapo-js/voip published types):
//  - Call inbound audio (`voip_call_inbound_audio`) is decoded peer PCM,
//    16 kHz mono, delivered as Float32Array in 60 ms ticks of 960 samples.
//  - `feedLiveAudio` wants mono Float32Array at the same 16 kHz timebase.
//  - Gemini TTS returns raw 16-bit PCM (audio/L16) at 24 kHz mono, so TTS
//    output must be resampled 24000 -> 16000 before feeding (see resample).
//  - Gemini transcription input: utterance PCM is wrapped into a 16 kHz
//    mono 16-bit WAV and sent as inlineData audio/wav.

export const CALL_SAMPLE_RATE = 16000;
export const TICK_SAMPLES = 960; // 60 ms @ 16 kHz
export const TICK_MS = 60;

export function floatToInt16(input) {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

export function int16ToFloat(input) {
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    out[i] = input[i] < 0 ? input[i] / 0x8000 : input[i] / 0x7fff;
  }
  return out;
}

/** Encode mono 16-bit PCM samples into a WAV file buffer. */
export function encodeWavPcm16(samples, sampleRate = CALL_SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  return buf;
}

/** Minimal WAV reader: PCM16 only; downmixes to mono if needed. */
export function decodeWavPcm16(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE buffer');
  }
  let fmt = null;
  let data = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = {
        audioFormat: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bitsPerSample: buf.readUInt16LE(off + 22),
      };
    } else if (id === 'data') {
      data = buf.subarray(off + 8, off + 8 + size);
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV missing fmt or data chunk');
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) {
    throw new Error(`unsupported WAV format: format=${fmt.audioFormat} bits=${fmt.bitsPerSample}`);
  }
  const frames = Math.floor(data.length / 2 / fmt.channels);
  const mono = new Int16Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) sum += data.readInt16LE((f * fmt.channels + c) * 2);
    mono[f] = Math.round(sum / fmt.channels);
  }
  return { samples: mono, sampleRate: fmt.sampleRate, channels: fmt.channels };
}

/**
 * Linear-interpolation resampler for Float32 PCM. Adequate for speech in a
 * lab setting; documented as such (not a polyphase filter — slight aliasing
 * on music/high frequencies, fine for voice).
 */
export function resampleFloat32(input, fromRate, toRate) {
  if (fromRate === toRate) return Float32Array.from(input);
  const outLen = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

export function frameRms(frame) {
  if (!frame.length) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}

/**
 * Utterance chunker over the call's 60 ms inbound ticks.
 * Speech = tick RMS >= energyThreshold. An utterance is emitted when the
 * caller has spoken at least minSpeechMs and then goes quiet for
 * silenceEndMs, or when the utterance hits maxUtteranceMs (forced cut).
 * A short pre-roll keeps word onsets from being clipped.
 */
export class UtteranceChunker {
  constructor({
    energyThreshold = 0.02,
    minSpeechMs = 300,
    silenceEndMs = 800,
    maxUtteranceMs = 15000,
    preRollTicks = 3,
  } = {}) {
    this.energyThreshold = energyThreshold;
    this.minSpeechTicks = Math.max(1, Math.round(minSpeechMs / TICK_MS));
    this.silenceEndTicks = Math.max(1, Math.round(silenceEndMs / TICK_MS));
    this.maxTicks = Math.max(2, Math.round(maxUtteranceMs / TICK_MS));
    this.preRollTicks = preRollTicks;
    this.reset();
  }

  reset() {
    this.preRoll = [];
    this.buffer = null; // Float32Array[] once speech started
    this.speechTicks = 0;
    this.trailingSilence = 0;
  }

  /** Push one 960-sample tick. Returns a Float32Array utterance or null. */
  push(tick) {
    const loud = frameRms(tick) >= this.energyThreshold;
    if (!this.buffer) {
      if (!loud) {
        this.preRoll.push(tick);
        if (this.preRoll.length > this.preRollTicks) this.preRoll.shift();
        return null;
      }
      this.buffer = [...this.preRoll, tick];
      this.preRoll = [];
      this.speechTicks = 1;
      this.trailingSilence = 0;
      return null;
    }
    this.buffer.push(tick);
    if (loud) {
      this.speechTicks++;
      this.trailingSilence = 0;
    } else {
      this.trailingSilence++;
    }
    const enoughSpeech = this.speechTicks >= this.minSpeechTicks;
    if (enoughSpeech && this.trailingSilence >= this.silenceEndTicks) {
      return this.emit();
    }
    if (this.buffer.length >= this.maxTicks) {
      return this.emit();
    }
    return null;
  }

  emit() {
    if (!this.buffer) return null;
    // Trim trailing silence beyond ~2 ticks so we don't upload dead air.
    const keepSilence = 2;
    const trim = Math.max(0, this.trailingSilence - keepSilence);
    const ticks = trim > 0 ? this.buffer.slice(0, this.buffer.length - trim) : this.buffer;
    const total = ticks.reduce((n, t) => n + t.length, 0);
    const out = new Float32Array(total);
    let off = 0;
    for (const t of ticks) {
      out.set(t, off);
      off += t.length;
    }
    this.reset();
    return out;
  }

  /** Flush any in-progress utterance (e.g. call ended mid-sentence). */
  flush() {
    if (this.buffer && this.speechTicks >= this.minSpeechTicks) return this.emit();
    this.reset();
    return null;
  }
}
