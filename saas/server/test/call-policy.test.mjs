// Unit checks for src/callengine.js — the answer/ignore decision.
// The scope is the user's EXISTING numbers filter (numbersMode +
// allowlist + blockedNumbers), the same one the chat agent uses.
// Run: node test/call-policy.test.mjs
import assert from 'node:assert';
import { callerIdentity, decideCallAction, matchNumberList } from '../src/callengine.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

const specific = { numbersMode: 'specific', allowlist: ['923001234567'], blockedNumbers: [] };
const all = { numbersMode: 'all', allowlist: [], blockedNumbers: [] };
const callFrom = (pn) => ({ callerPn: pn, peerJid: `${pn}@s.whatsapp.net`, callCreator: `${pn}@s.whatsapp.net`, isGroupCall: false });

check('callerIdentity extracts digits from callerPn and JIDs', () => {
  const ids = callerIdentity({ callerPn: '+92 300 1234567', peerJid: '923001234567:4@s.whatsapp.net' });
  assert.strictEqual(ids[0].value, '923001234567');
  assert.strictEqual(ids[1].value, '923001234567');
});

check('specific mode + listed caller -> answer', () => {
  const d = decideCallAction(callFrom('923001234567'), specific);
  assert.strictEqual(d.action, 'answer');
  assert.strictEqual(d.via, 'callerPn');
  assert.strictEqual(d.caller, '923001234567');
});

check('specific mode + stranger -> ignore, NEVER reject (linked-device safety)', () => {
  const d = decideCallAction(callFrom('441234567890'), specific);
  assert.strictEqual(d.action, 'ignore');
});

check('specific mode + EMPTY list -> ignore (answer nobody)', () => {
  const d = decideCallAction(callFrom('923001234567'), { ...specific, allowlist: [] });
  assert.strictEqual(d.action, 'ignore');
});

check('all mode -> any 1:1 caller answered', () => {
  const d = decideCallAction(callFrom('441234567890'), all);
  assert.strictEqual(d.action, 'answer');
});

check('blocked caller -> ignore even in all mode', () => {
  const d = decideCallAction(callFrom('441234567890'), { ...all, blockedNumbers: ['441234567890'] });
  assert.strictEqual(d.action, 'ignore');
  assert.match(d.reason, /blocked/);
});

check('blocked caller -> ignore even when also on the allowlist', () => {
  const d = decideCallAction(callFrom('923001234567'), { ...specific, blockedNumbers: ['923001234567'] });
  assert.strictEqual(d.action, 'ignore');
});

check('group calls are always ignored — even in all mode, even listed', () => {
  const group = { ...callFrom('923001234567'), isGroupCall: true };
  assert.strictEqual(decideCallAction(group, all).action, 'ignore');
  assert.strictEqual(decideCallAction(group, specific).action, 'ignore');
});

check('busy (already on a call) -> ignore', () => {
  const d = decideCallAction(callFrom('923001234567'), specific, { busy: true });
  assert.strictEqual(d.action, 'ignore');
  assert.match(d.reason, /already on a call/);
});

check('no AI key -> ignore (agent cannot talk)', () => {
  const d = decideCallAction(callFrom('923001234567'), specific, { aiReady: false });
  assert.strictEqual(d.action, 'ignore');
  assert.match(d.reason, /Gemini key/);
});

check('matchNumberList matches via peerJid when callerPn is missing', () => {
  const m = matchNumberList({ peerJid: '923001234567@s.whatsapp.net' }, ['923001234567']);
  assert.strictEqual(m.matched, true);
  assert.strictEqual(m.via, 'peerJid');
});

check('policy never returns reject for any input', () => {
  for (const cfg of [specific, all, { ...all, blockedNumbers: ['923001234567'] }]) {
    for (const opts of [{}, { busy: true }, { aiReady: false }]) {
      assert.notStrictEqual(decideCallAction(callFrom('923001234567'), cfg, opts).action, 'reject');
    }
  }
});

console.log(`\n${passed} call-policy checks passed`);
