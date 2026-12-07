// Unit checks for src/call-policy.mjs — the answer/ignore/reject decision.
// Run: node test/call-policy.test.mjs
import assert from 'node:assert';
import { callerIdentity, decideCallAction, matchAllowlist } from '../src/call-policy.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

const baseConfig = { allowlist: [], testWindow: false, rejectUnknown: false };
const callFrom = (pn) => ({ callerPn: pn, peerJid: `${pn}@s.whatsapp.net`, callCreator: `${pn}@s.whatsapp.net`, isGroupCall: false });

check('callerIdentity extracts digits from callerPn and JIDs', () => {
  const ids = callerIdentity({ callerPn: '+92 300 1234567', peerJid: '923001234567:4@s.whatsapp.net' });
  assert.strictEqual(ids[0].value, '923001234567');
  assert.strictEqual(ids[1].value, '923001234567');
});

check('EMPTY allowlist + no test window -> ignore (answer nobody)', () => {
  const d = decideCallAction(callFrom('923001234567'), baseConfig);
  assert.strictEqual(d.action, 'ignore');
  assert.match(d.reason, /EMPTY/);
});

check('allowlisted test caller -> answer', () => {
  const cfg = { ...baseConfig, allowlist: ['923001234567'] };
  const d = decideCallAction(callFrom('923001234567'), cfg);
  assert.strictEqual(d.action, 'answer');
  assert.strictEqual(d.via, 'callerPn');
});

check('stranger with non-empty allowlist -> ignore, NOT reject (linked-device safety)', () => {
  const cfg = { ...baseConfig, allowlist: ['923001234567'] };
  const d = decideCallAction(callFrom('441234567890'), cfg);
  assert.strictEqual(d.action, 'ignore');
});

check('TEST WINDOW on -> any 1:1 caller answered', () => {
  const cfg = { ...baseConfig, testWindow: true };
  const d = decideCallAction(callFrom('441234567890'), cfg);
  assert.strictEqual(d.action, 'answer');
  assert.match(d.reason, /TEST WINDOW/);
});

check('TEST WINDOW wins over rejectUnknown', () => {
  const cfg = { ...baseConfig, testWindow: true, rejectUnknown: true };
  assert.strictEqual(decideCallAction(callFrom('441234567890'), cfg).action, 'answer');
});

check('rejectUnknown=1 + stranger -> reject (explicit opt-in only)', () => {
  const cfg = { ...baseConfig, allowlist: ['923001234567'], rejectUnknown: true };
  assert.strictEqual(decideCallAction(callFrom('441234567890'), cfg).action, 'reject');
});

check('group calls are always ignored — even in test window, even allowlisted', () => {
  const group = { ...callFrom('923001234567'), isGroupCall: true };
  assert.strictEqual(decideCallAction(group, { ...baseConfig, testWindow: true }).action, 'ignore');
  assert.strictEqual(decideCallAction(group, { ...baseConfig, allowlist: ['923001234567'] }).action, 'ignore');
});

check('busy lab leaves an answerable call ringing (ignore, not reject)', () => {
  const cfg = { ...baseConfig, allowlist: ['923001234567'], rejectUnknown: true };
  const d = decideCallAction(callFrom('923001234567'), cfg, { busy: true });
  assert.strictEqual(d.action, 'ignore');
});

check('LID peer with callerPn present still matches by phone number', () => {
  const call = { callerPn: '923001234567', peerJid: '123456789012345@lid', isGroupCall: false };
  const m = matchAllowlist(call, ['923001234567']);
  assert.strictEqual(m.matched, true);
  assert.strictEqual(m.via, 'callerPn');
});

check('unidentifiable caller (no Pn, LID only) matches nothing -> ignored by default', () => {
  const call = { peerJid: '123456789012345@lid', isGroupCall: false };
  const d = decideCallAction(call, { ...baseConfig, allowlist: ['923001234567'] });
  assert.strictEqual(d.action, 'ignore');
});

console.log(`\nALL ${passed} POLICY CHECKS PASSED`);
