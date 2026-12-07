// Shared zapo-js client construction for the agent and the pairing-login
// pending sessions. ONE zapo client per user agent = one linked device =
// one pairing, powering BOTH chat and calls (Option B, owner order
// 2026-12-07 — replaces the old Baileys chat transport and the separate
// calls-engine pairing).
//
// Discipline (kept from the old callengine): the zapo packages are loaded
// LAZILY via dynamic import, and the Node>=24 guard runs BEFORE any of
// them is imported — @zapo-js/store-sqlite pulls better-sqlite3 whose
// native layer segfaults on Node 20, so on an old runtime the caller must
// be able to refuse BEFORE touching it. zapo-js core itself has no
// dependencies, but we keep one uniform lazy path for all three packages.
import fs from 'node:fs';
import path from 'node:path';

export const MIN_NODE_MAJOR = 24;
export const nodeMajor = () => {
  const m = parseInt(String(process.versions.node || '0').split('.')[0], 10);
  return Number.isFinite(m) ? m : 0;
};
export const nodeOk = () => nodeMajor() >= MIN_NODE_MAJOR;

let zapoCache = null;
export async function loadZapo() {
  if (!zapoCache) {
    const [core, sqlite, voip] = await Promise.all([
      import('zapo-js'),
      import('@zapo-js/store-sqlite'),
      import('@zapo-js/voip'),
    ]);
    zapoCache = {
      ...core,
      createSqliteStore: sqlite.createSqliteStore,
      voipPlugin: voip.voipPlugin,
      EndCallReason: voip.EndCallReason,
    };
  }
  return zapoCache;
}

// Auth/signal state lives in a per-user sqlite file under the agent dir
// (wa_auth/state.sqlite). Message/thread/contact providers are 'none' —
// the SaaS keeps its own inbox/activity records and never reads WA-side
// history back. Same provider layout the proven wa-call-lab used.
export function buildWaClient(z, { dir, sessionId }) {
  fs.mkdirSync(dir, { recursive: true });
  const store = z.createStore({
    backends: { sqlite: z.createSqliteStore({ path: path.join(dir, 'state.sqlite') }) },
    providers: {
      auth: 'sqlite',
      signal: 'sqlite',
      preKey: 'sqlite',
      session: 'sqlite',
      identity: 'sqlite',
      senderKey: 'sqlite',
      appState: 'sqlite',
      privacyToken: 'sqlite',
      messages: 'none',
      threads: 'none',
      contacts: 'none',
    },
  });
  return new z.WaClient(
    {
      store,
      sessionId,
      // zapo's own recovery for WA's 405 client-too-old rejections:
      // fetches the current version, swaps it in and retries the connect.
      // Replaces the old Baileys version-rotation state machine.
      recoverFromClientTooOld: true,
      // No history sync: the agent never needs the phone's chat history
      // (Baileys ran with syncFullHistory:false too). Offline catch-up
      // messages still arrive as `message` events flagged offline=true.
      history: { enabled: false },
      plugins: [z.voipPlugin({ maxConcurrentCalls: 1, logLevel: 'warn' })],
    },
    z.createNoopLogger(),
  );
}
