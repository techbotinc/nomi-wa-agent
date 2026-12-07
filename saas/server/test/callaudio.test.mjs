// Unit checks for src/callaudio.js — no network, no WhatsApp, pure math.
// Run: node test/callaudio.test.mjs
import assert from 'node:assert';
import {
  TICK_SAMPLES,
  UtteranceChunker,
  decodeWavPcm16,
  encodeWavPcm16,
  floatToInt16,
  frameRms,
  int16ToFloat,
  resampleFloat32,
} from '../src/callaudio.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

function sine(freq, seconds, rate, amp = 0.5) {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}
const silence = (seconds, rate = 16000) => new Float32Array(Math.round(seconds * rate));

check('float<->int16 roundtrip is lossless for PCM values', () => {
  const ints = new Int16Array([-32768, -12345, -1, 0, 1, 12345, 32767]);
  const back = floatToInt16(int16ToFloat(ints));
  assert.deepStrictEqual([...back], [...ints]);
});

check('floatToInt16 clamps out-of-range input', () => {
  const out = floatToInt16(new Float32Array([2, -2, 0.5]));
  assert.strictEqual(out[0], 32767);
  assert.strictEqual(out[1], -32768);
});

check('WAV encode/decode roundtrip preserves samples + header fields', () => {
  const pcm = floatToInt16(sine(440, 0.25, 16000));
  const wav = encodeWavPcm16(pcm, 16000);
  const dec = decodeWavPcm16(wav);
  assert.strictEqual(dec.sampleRate, 16000);
  assert.strictEqual(dec.channels, 1);
  assert.deepStrictEqual([...dec.samples], [...pcm]);
});

check('resample 24000 -> 16000 gives 2/3 the samples (the TTS -> call conversion)', () => {
  const input = sine(440, 1, 24000);
  const out = resampleFloat32(input, 24000, 16000);
  assert.strictEqual(out.length, 16000);
  // A 440 Hz sine stays a 440 Hz sine: zero-crossing count roughly preserved.
  const crossings = (arr) => {
    let n = 0;
    for (let i = 1; i < arr.length; i++) if ((arr[i - 1] < 0) !== (arr[i] < 0)) n++;
    return n;
  };
  assert.ok(Math.abs(crossings(out) - crossings(input)) <= 2, 'frequency preserved');
  assert.ok(Math.max(...out) > 0.45, 'amplitude preserved');
});

check('resample identity rate returns equal samples', () => {
  const input = sine(220, 0.1, 16000);
  const out = resampleFloat32(input, 16000, 16000);
  assert.strictEqual(out.length, input.length);
  assert.deepStrictEqual([...out], [...input]);
});

check('frameRms: silence is 0, loud sine is ~amp/sqrt(2)', () => {
  assert.strictEqual(frameRms(silence(0.06)), 0);
  const rms = frameRms(sine(440, 0.06, 16000, 0.5));
  assert.ok(Math.abs(rms - 0.5 / Math.SQRT2) < 0.01, `rms=${rms}`);
});

check('chunker: silence alone never emits an utterance', () => {
  const c = new UtteranceChunker();
  for (let i = 0; i < 50; i++) assert.strictEqual(c.push(silence(0.06)), null);
  assert.strictEqual(c.flush(), null);
});

check('chunker: speech followed by 800ms silence emits one utterance', () => {
  const c = new UtteranceChunker();
  const speech = sine(300, 0.06, 16000, 0.4); // one loud tick
  let emitted = null;
  // 1s of speech (17 ticks), then silence ticks until emission
  for (let i = 0; i < 17; i++) assert.strictEqual(c.push(speech), null);
  for (let i = 0; i < 30 && !emitted; i++) emitted = c.push(silence(0.06));
  assert.ok(emitted, 'utterance emitted');
  const secs = emitted.length / 16000;
  assert.ok(secs > 0.9 && secs < 1.6, `utterance ~1s of speech + small tail, got ${secs}s`);
  // And a second burst produces a second, separate utterance.
  let second = null;
  for (let i = 0; i < 10; i++) c.push(speech);
  for (let i = 0; i < 30 && !second; i++) second = c.push(silence(0.06));
  assert.ok(second, 'second utterance emitted');
});

check('chunker: a too-short blip (<300ms speech) is dropped at flush', () => {
  const c = new UtteranceChunker();
  const speech = sine(300, 0.06, 16000, 0.4);
  c.push(speech);
  c.push(speech); // 120ms of speech only
  for (let i = 0; i < 20; i++) {
    // silence-end fires only if min speech met; blip must not emit
    assert.strictEqual(c.push(silence(0.06)), null);
  }
  assert.strictEqual(c.flush(), null);
});

check('chunker: continuous speech is force-cut at maxUtteranceMs', () => {
  const c = new UtteranceChunker({ maxUtteranceMs: 1200 });
  const speech = sine(300, 0.06, 16000, 0.4);
  let emitted = null;
  for (let i = 0; i < 40 && !emitted; i++) emitted = c.push(speech);
  assert.ok(emitted, 'forced cut emitted');
  assert.ok(emitted.length <= 16000 * 1.3, 'near the 1.2s cap');
});

check('tick size sanity: 960 samples = 60ms @16k', () => {
  assert.strictEqual(TICK_SAMPLES, 960);
  assert.strictEqual(TICK_SAMPLES / 16000, 0.06);
});

console.log(`\nALL ${passed} AUDIO CHECKS PASSED`);
