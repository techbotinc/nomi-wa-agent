// Smoke test: prove zapo-js + @zapo-js/voip load, the plugin wires up, and
// client.voip exposes the claimed call surface. No network, no pairing.
import fs from 'node:fs';
import { WaClient, createStore, ConsoleLogger } from 'zapo-js';
import { createSqliteStore } from '@zapo-js/store-sqlite';
import { voipPlugin, CallState, CallDirection, EndCallReason } from '@zapo-js/voip';
import wrtc from '@roamhq/wrtc';

console.log('zapo-js: WaClient=%s createStore=%s', typeof WaClient, typeof createStore);
console.log('voipPlugin:', typeof voipPlugin, '| wrtc native:', typeof wrtc);
console.log('CallState:', JSON.stringify(CallState));
console.log('CallDirection:', JSON.stringify(CallDirection));
console.log('EndCallReason keys:', Object.keys(EndCallReason).join(','));

fs.mkdirSync('auth', { recursive: true });
const store = createStore({
  backends: { sqlite: createSqliteStore({ path: 'auth/smoke.sqlite' }) },
  providers: {
    auth: 'sqlite', signal: 'sqlite', preKey: 'sqlite', session: 'sqlite',
    identity: 'sqlite', senderKey: 'sqlite', appState: 'sqlite',
    privacyToken: 'sqlite', messages: 'none', threads: 'none', contacts: 'none',
  },
});
const client = new WaClient(
  { store, sessionId: 'smoke', plugins: [voipPlugin({ maxConcurrentCalls: 1 })] },
  new ConsoleLogger('error'),
);
console.log('client constructed; client.voip present:', !!client.voip);
const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(client.voip))
  .filter((n) => typeof client.voip[n] === 'function');
console.log('client.voip methods:', methods.join(', '));
let ok = true;
for (const m of ['acceptCall', 'rejectCall', 'endCall', 'feedLiveAudio', 'setExternalAudioMode', 'getLiveBufferMs', 'getFeedWatermarksMs', 'getCall', 'getCalls', 'startCall']) {
  const present = methods.includes(m);
  if (!present) ok = false;
  console.log(`  client.voip.${m}: ${present ? 'PRESENT' : 'MISSING'}`);
}
console.log('feed watermarks:', JSON.stringify(client.voip.getFeedWatermarksMs()));
console.log('auth state (unpaired):', JSON.stringify(client.auth.getState(false)));
fs.rmSync('auth/smoke.sqlite', { force: true });
console.log(ok ? 'SMOKE OK' : 'SMOKE FAILED');
process.exit(ok ? 0 : 1);
