// One accepted call: greeting + AI voice loop + safety timers.
//
// Stage log lines (all timestamped via src/log.mjs):
//   call offered -> call accepted -> greeting queued -> first audio fed
//   -> first inbound audio -> utterance -> transcript -> reply -> reply audio fed
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, logError } from './log.mjs';
import {
  CALL_SAMPLE_RATE,
  TICK_SAMPLES,
  UtteranceChunker,
  floatToInt16,
  int16ToFloat,
  decodeWavPcm16,
  encodeWavPcm16,
  resampleFloat32,
} from './audio.mjs';
import { generateReply, synthesizeSpeech, transcribeUtterance } from './gemini.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const GREETING_CACHE = path.join(root, 'samples', 'greeting-16k.pcm');
const GREETING_WAV = path.join(root, 'samples', 'greeting-16k.wav');

/**
 * Paced feeder for client.voip.feedLiveAudio. Holds a Float32 queue and
 * tops up the engine's jitter buffer in 60 ms ticks, respecting the
 * watermarks the library reports (pause at pauseMs, resume at resumeMs).
 */
export class AudioFeeder {
  constructor(voip, callId) {
    this.voip = voip;
    this.callId = callId;
    this.queue = new Float32Array(0);
    this.timer = null;
    this.firstFeedLogged = false;
    this.onFirstFeed = null;
  }

  enqueue(pcm) {
    const merged = new Float32Array(this.queue.length + pcm.length);
    merged.set(this.queue, 0);
    merged.set(pcm, this.queue.length);
    this.queue = merged;
  }

  start() {
    if (this.timer) return;
    const { pauseMs } = this.voip.getFeedWatermarksMs();
    this.timer = setInterval(() => {
      try {
        while (this.queue.length >= TICK_SAMPLES) {
          const buffered = this.voip.getLiveBufferMs(this.callId);
          if (buffered >= pauseMs) break;
          const tick = this.queue.slice(0, TICK_SAMPLES);
          this.queue = this.queue.slice(TICK_SAMPLES);
          const ahead = this.voip.feedLiveAudio(this.callId, tick);
          if (!this.firstFeedLogged && ahead > 0) {
            this.firstFeedLogged = true;
            if (this.onFirstFeed) this.onFirstFeed();
          }
          if (ahead === 0 && buffered === 0) break; // session not live yet
        }
      } catch (err) {
        logError('feeder', err);
      }
    }, 25);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue = new Float32Array(0);
  }
}

export class CallSession {
  constructor({ client, call, config }) {
    this.client = client;
    this.voip = client.voip;
    this.call = call;
    this.callId = call.callId;
    this.config = config;
    this.chunker = new UtteranceChunker();
    this.feeder = new AudioFeeder(this.voip, this.callId);
    this.history = [];
    this.processing = Promise.resolve(); // serial utterance pipeline
    this.disposed = false;
    this.firstInboundLogged = false;
    this.maxTimer = null;
    this.startedAt = Date.now();
    // Media-test mode state (LAB_MEDIA_TEST=1): inbound proof counters and
    // the silence feeder that keeps the outbound leg warm after the greeting.
    this.mediaStats = { ticks: 0, samples: 0, peak: 0, lastProofLogAt: 0 };
    this.greetingFed = false;
    this.silenceTimer = null;
  }

  async start() {
    const { config } = this;
    await this.voip.acceptCall(this.callId);
    log('call', `accepted callId=${this.callId}`);
    this.voip.setExternalAudioMode(this.callId, true);
    this.feeder.onFirstFeed = () => {
      // In media-test mode the first audio fed is the bundled greeting.
      if (this.config.mediaTest) this.greetingFed = true;
      log('audio', `first audio fed callId=${this.callId}`);
    };
    this.feeder.start();

    this.maxTimer = setTimeout(() => {
      log('safety', `max call duration ${config.maxCallMs / 1000}s reached — ending callId=${this.callId}`);
      this.voip.endCall(this.callId).catch((e) => logError('safety', e));
    }, config.maxCallMs);
    this.maxTimer.unref?.();

    // Greeting: cached 16 kHz PCM if present (generated during lab setup),
    // otherwise synthesize now and cache for next time. In MEDIA TEST mode
    // the greeting comes ONLY from the bundled WAV — Gemini is never
    // called (its bridge does not exist on the test host).
    try {
      const greetingPcm = this.config.mediaTest
        ? this.getMediaTestGreetingPcm()
        : await this.getGreetingPcm();
      this.feeder.enqueue(greetingPcm);
      log('audio', `greeting queued (${(greetingPcm.length / CALL_SAMPLE_RATE).toFixed(1)}s) callId=${this.callId}`);
      if (this.config.mediaTest) this.startSilenceFeeder();
    } catch (err) {
      logError('greeting', err);
      log('audio', this.config.mediaTest
        ? 'greeting unavailable — continuing without it (inbound proof logging still live)'
        : 'greeting unavailable — continuing without it (AI loop still live)');
    }
  }

  /**
   * Media-test greeting: decode samples/greeting-16k.wav (verified 16 kHz
   * mono during lab setup; resampled defensively if a different rate is
   * ever bundled). Throws if the file is missing — no Gemini fallback in
   * this mode, by design.
   */
  getMediaTestGreetingPcm() {
    // The WAV is preferred; if it is absent, fall back to the base64 copy
    // (samples/greeting-16k.wav.b64) — the GitHub snapshot push used for
    // the Railway test package is text-only, so the binary WAV cannot be
    // committed directly.
    const buf = fs.existsSync(GREETING_WAV)
      ? fs.readFileSync(GREETING_WAV)
      : Buffer.from(fs.readFileSync(GREETING_WAV + '.b64', 'utf8').trim(), 'base64');
    const { samples, sampleRate } = decodeWavPcm16(buf);
    const pcm = int16ToFloat(samples);
    return sampleRate === CALL_SAMPLE_RATE ? pcm : resampleFloat32(pcm, sampleRate, CALL_SAMPLE_RATE);
  }

  /**
   * Media-test only: after the greeting, keep feeding silence so the
   * outbound leg stays warm while inbound proof is recorded. Enqueues one
   * silent tick per second, capped so the queue can never grow unbounded
   * if the engine is not consuming.
   */
  startSilenceFeeder() {
    if (this.silenceTimer) return;
    const silentTick = new Float32Array(TICK_SAMPLES);
    this.silenceTimer = setInterval(() => {
      if (this.disposed) return;
      if (this.feeder.queue.length < CALL_SAMPLE_RATE * 2) this.feeder.enqueue(silentTick);
    }, 1000);
    this.silenceTimer.unref?.();
  }

  async getGreetingPcm() {
    if (fs.existsSync(GREETING_CACHE)) {
      const raw = fs.readFileSync(GREETING_CACHE);
      const int16 = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2));
      return Float32Array.from(int16, (v) => (v < 0 ? v / 0x8000 : v / 0x7fff));
    }
    const pcm16k = await this.synthToCallRate(this.config.greetingText);
    const int16 = floatToInt16(pcm16k);
    fs.mkdirSync(path.dirname(GREETING_CACHE), { recursive: true });
    fs.writeFileSync(GREETING_CACHE, Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength));
    return pcm16k;
  }

  /** TTS -> Float32 at the call's 16 kHz (Gemini TTS is normally 24 kHz). */
  async synthToCallRate(text) {
    const { pcm, sampleRate, model } = await synthesizeSpeech(text, {
      model: this.config.ttsModel,
      voice: this.config.ttsVoice,
    });
    log('tts', `synthesized ${pcm.length} samples @${sampleRate}Hz via ${model || 'default'}`);
    return sampleRate === CALL_SAMPLE_RATE ? pcm : resampleFloat32(pcm, sampleRate, CALL_SAMPLE_RATE);
  }

  /** Route one inbound 60 ms tick from the client-level event. */
  handleInboundPcm(pcm) {
    if (this.disposed) return;
    if (!this.firstInboundLogged) {
      this.firstInboundLogged = true;
      log('audio', `first inbound audio callId=${this.callId} (${pcm.length} samples)`);
    }
    if (this.config.mediaTest) {
      // MEDIA TEST: never transcribe, never call Gemini. Just measure the
      // inbound stream as proof the media path works: tick count, total
      // samples, and peak amplitude (near-zero peak = silence/codec idle;
      // a healthy voice signal peaks well above 0.05).
      const st = this.mediaStats;
      st.ticks++;
      st.samples += pcm.length;
      for (let i = 0; i < pcm.length; i++) {
        const a = pcm[i] < 0 ? -pcm[i] : pcm[i];
        if (a > st.peak) st.peak = a;
      }
      const now = Date.now();
      if (now - st.lastProofLogAt >= 2000) {
        st.lastProofLogAt = now;
        log('media', `inbound flowing callId=${this.callId} ticks=${st.ticks} audio=${(st.samples / CALL_SAMPLE_RATE).toFixed(1)}s peak=${st.peak.toFixed(3)}`);
      }
      return;
    }
    const utterance = this.chunker.push(pcm);
    if (utterance) {
      this.processing = this.processing
        .then(() => this.handleUtterance(utterance))
        .catch((e) => logError('loop', e));
    }
  }

  async handleUtterance(utterance) {
    if (this.disposed) return;
    const secs = (utterance.length / CALL_SAMPLE_RATE).toFixed(1);
    log('loop', `utterance ${secs}s — transcribing`);
    // Keep a debug copy of the last utterance (lab only, overwritten).
    try {
      fs.writeFileSync(
        path.join(root, 'logs', 'last-utterance.wav'),
        encodeWavPcm16(floatToInt16(utterance), CALL_SAMPLE_RATE),
      );
    } catch { /* non-fatal */ }

    const transcript = await transcribeUtterance(utterance, this.config.transcribeModel);
    if (!transcript) {
      log('loop', 'transcript empty — skipping (silence or unintelligible)');
      return;
    }
    log('transcript', JSON.stringify(transcript));

    const reply = await generateReply(transcript, {
      system: this.config.systemInstruction,
      history: this.history,
      model: this.config.replyModel,
    });
    log('reply', JSON.stringify(reply));
    this.history.push({ role: 'user', text: transcript }, { role: 'model', text: reply });
    if (this.history.length > 12) this.history = this.history.slice(-12);
    if (this.disposed || !reply) return;

    const pcm16k = await this.synthToCallRate(reply);
    this.feeder.enqueue(pcm16k);
    log('audio', `reply audio queued (${(pcm16k.length / CALL_SAMPLE_RATE).toFixed(1)}s) callId=${this.callId}`);
  }

  dispose(reason = '') {
    if (this.disposed) return;
    this.disposed = true;
    if (this.maxTimer) clearTimeout(this.maxTimer);
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    this.silenceTimer = null;
    this.feeder.stop();
    const dur = ((Date.now() - this.startedAt) / 1000).toFixed(1);
    if (this.config.mediaTest) {
      const st = this.mediaStats;
      log('media', `MEDIA TEST RESULT: inboundAudio=${st.ticks > 0 ? 'yes' : 'no'} (ticks=${st.ticks}, samples=${st.samples}, audioSeconds=${(st.samples / CALL_SAMPLE_RATE).toFixed(1)}, peak=${st.peak.toFixed(3)}), greetingFed=${this.greetingFed ? 'yes' : 'no'} callId=${this.callId}`);
    }
    log('call', `session disposed after ${dur}s ${reason} callId=${this.callId}`);
  }
}
