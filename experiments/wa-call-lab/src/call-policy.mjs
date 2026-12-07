// Call-answer policy — pure functions, unit-tested in test/call-policy.test.mjs.
//
// Design (owner decision, 2026-12-07): the lab is a LINKED DEVICE on the
// owner's main number. That changes what "safe" means:
//  - REJECTING a call from the lab would decline it on the owner's phone
//    too, so by default unknown callers are IGNORED (the call keeps ringing
//    on the phone and times out naturally). Rejecting is opt-in only
//    (LAB_REJECT_UNKNOWN=1).
//  - The allowlist defaults to EMPTY = answer nobody. On test day it is set
//    to whoever places the test call (the owner's own number cannot call
//    itself, so the test caller is always a different number).
//  - LAB_TEST_WINDOW=1 is the explicit, clearly-marked exception: while it
//    is on, ANY 1:1 caller is answered after the delay. It exists so a test
//    call from an unplanned number still works — and it must be switched
//    off again after the test.
import { digits } from './config.mjs';

/** Identity candidates for a call, most trustworthy first. */
export function callerIdentity(call) {
  const candidates = [];
  if (call.callerPn) candidates.push({ via: 'callerPn', value: digits(call.callerPn) });
  if (call.peerJid) {
    candidates.push({ via: 'peerJid', value: digits(String(call.peerJid).split('@')[0].split(':')[0]) });
  }
  if (call.callCreator) {
    candidates.push({ via: 'callCreator', value: digits(String(call.callCreator).split('@')[0].split(':')[0]) });
  }
  return candidates;
}

export function matchAllowlist(call, allowlist) {
  for (const c of callerIdentity(call)) {
    if (c.value && allowlist.includes(c.value)) return { matched: true, via: c.via, value: c.value };
  }
  return { matched: false };
}

/**
 * Decide what to do with an incoming call.
 * Returns { action: 'answer' | 'ignore' | 'reject', reason: string, via?: string }
 */
export function decideCallAction(call, config, { busy = false } = {}) {
  if (call.isGroupCall) {
    // Never answered (lab is 1:1 only) and never rejected — a group call
    // ringing the owner's phone is his business, not the lab's.
    return { action: 'ignore', reason: 'group call — lab is 1:1 only, leaving it to ring' };
  }
  const match = matchAllowlist(call, config.allowlist);
  const wouldAnswer = config.testWindow || match.matched;
  if (!wouldAnswer) {
    if (config.rejectUnknown) {
      return { action: 'reject', reason: 'caller not in allowlist and LAB_REJECT_UNKNOWN=1' };
    }
    return {
      action: 'ignore',
      reason: config.allowlist.length
        ? 'caller not in allowlist — ignoring (not answered, not rejected)'
        : 'allowlist is EMPTY and test window is off — ignoring (answer nobody)',
    };
  }
  if (busy) {
    return { action: 'ignore', reason: 'lab already on a call — leaving this one to ring' };
  }
  if (config.testWindow) {
    return { action: 'answer', reason: 'TEST WINDOW on — answering any caller', via: match.via };
  }
  return { action: 'answer', reason: `caller in allowlist (via ${match.via})`, via: match.via };
}
