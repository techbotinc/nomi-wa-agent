# Nomi WA Agent SaaS — Dashboard v3 notes

Built 2026-12-03 (local only — NOT deployed, NOT pushed). All v2 features kept working.
Local end-to-end test on a scratch DATA_DIR: **53/53 checks passed** (signup + referral,
rate limit, real pairing code + QR, v3 settings, FAQ via test endpoint, backup export/import,
search, report, meta/pin, reminder, forgot/reset via outbox, email verify, sessions
list/revoke/revoke-all, admin overview + announcements, slot 2, push 501 gate).
Old-shape `agents.json` migration also verified (wrapped into slots and saved back).

## Server core

1. **Persistence readiness — Done.** `DATA_DIR` is logged at startup. New endpoints:
   `GET /api/me/agent/backup` (settings without secrets — the Gemini key is never included —
   plus the full v2 data: conversations, stats, activity) and `POST /api/me/agent/backup/import`
   (restores settings + v2 data; the agent instance restarts if v2 data was replaced).
   **Limit:** this is readiness only. Real durability still requires `DATA_DIR` to point at a
   persistent disk/volume at deploy time (Railway currently has none — redeploys wipe data).
2. **Password reset + email verification — Done, delivery config-gated.** Tokens are random,
   stored SHA-256-hashed on the user record, valid 1 hour, single-use. Endpoints:
   `POST /api/auth/forgot`, `POST /api/auth/reset`, `POST /api/auth/verify`. Signup creates a
   verification token the same way. The SPA handles `/?reset=TOKEN` (new-password form) and
   `/?verify=TOKEN` (auto-verify + toast). A password reset also bumps `tokenVersion` and clears
   all sessions (signs out everywhere).
   **Config-gated:** real email needs `RESEND_API_KEY` (and optionally `RESEND_FROM`) in the
   server env. Without it, every email is appended to `data/outbox.json` and printed to the
   server console instead — fully testable, but users won't receive mail until Resend is set.
   Link base URL comes from `APP_BASE_URL` env, else the request's own origin.
3. **Auth security — Done.** Per-email login rate limit: 10 failed attempts / 15 min → HTTP 429
   (in-memory; resets on server restart). Every login/signup creates a session (id embedded in
   the token as `sid`, user-agent + createdAt stored). `GET /api/me/sessions`,
   `DELETE /api/me/sessions/:id` (denylist), `POST /api/me/sessions/revoke-all` (bumps the
   per-user `tokenVersion` embedded in new tokens — kills every existing token).
   **Limit:** tokens issued before v3 carry no `sid`, so they can't be individually revoked —
   only via revoke-all or a password reset. Max 20 stored sessions per user.
4. **Admin — Done.** `ADMIN_EMAILS` env (comma-separated). `GET /api/me` added; the user object
   now includes `isAdmin` and `emailVerified` at login/signup too. `GET /api/admin/overview`
   (users with agent status + message totals, platform totals, announcements), announcements in
   `data/announcements.json` with `POST`/`DELETE /api/admin/announcements`, and
   `GET /api/announcements` for any logged-in user. SPA: dismissible banner on the dashboard
   (dismissals kept in localStorage) + an Admin card in the Settings tab, visible only to admins.
5. **Referrals + plan — Done.** Every user gets a short `referralCode`; signup accepts `ref`
   (the SPA captures `/?ref=CODE` into localStorage and sends it). `GET /api/me/plan` returns
   `{plan:'Free', trialEndsAt: createdAt+30d, usageThisMonth:{received,replies}, limits:{messages:500},
   referralCount, referralCode}`. Settings tab shows a "Plan & usage" card with a usage meter
   and a copyable referral link. **Limit:** the 500-message limit is display-level only (not enforced).

## Agent features

6. **First-time greeting — Done.** `firstGreetingEnabled` + `firstGreetingText` settings; the
   greeting is prepended to the agent's first-ever reply to a JID, once per JID, persisted in
   `v2.json` (`greeted` list). UI in the new "FAQs & greeting" card (Agent tab).
7. **FAQ builder — Done.** `settings.faqs [{q, a, keywords[]}]`, editable in the dashboard
   (list + add/delete). **Reply order in `firePending` is: FAQ → keyword rules → AI**
   (flag-type keyword rules always run and can mark a chat important). A FAQ matches when the
   incoming text contains any keyword (case-insensitive), contains the question, or shares
   ≥60% of the question's words. Verified live via the test-chat endpoint.
8. **Voice-note summary — Done (code), live check pending.** When a transcript is longer than
   280 chars, a 1-line summary is produced via the existing Gemini path (`summarizeText`,
   falls back to the first 140 chars when no key is configured) and stored on the message entry
   (`summary` field); the inbox thread view shows transcript + summary. Not exercised end-to-end
   locally because it needs a linked WhatsApp sending a real voice note.
9. **Low-confidence mode — Done (mechanism), live check pending.** When enabled, the AI system
   prompt instructs the model to answer with the exact prefix `UNSURE:` when it does not know.
   Such a reply is **never sent**: the conversation is marked important + `needsReply`, a
   `needsReply` daily stat is bumped, an activity event "Needs your reply (agent was unsure)"
   is recorded, and a push is attempted (see #18). The inbox shows a "Needs your reply" tag.
   Same live-check caveat as #8 (needs a linked WhatsApp + Gemini key).
10. **Instruction templates — Done.** Web-side `TEMPLATES` constant (Office, Shop, Clinic,
    Freelancer, Personal) with a "Use a template" dropdown + Apply button in the Working hours
    card; applying fills the active profile's instructions textarea (saved via the existing
    "Save working hours" button).
11. **Second WhatsApp number — Done.** `agents.json` per user is now `{primary, second}`
    (old single-record files are migrated automatically at boot and saved back — verified).
    Instances are keyed `uid:1` / `uid:2`, auth dirs `users/<uid>/agent` and `.../agent2`.
    All `/api/me/agent*` endpoints accept an `X-Agent-Slot: 2` header (default 1). Dashboard has
    a "Number 1 / Number 2" switcher in the header; an empty slot shows the normal setup form.
    Verified: slot 2 create/status works and slot 1 is unaffected.

## Dashboard / web

12. **Smart Inbox filters — Done.** Chips: All / Unread / Important / Voice / Photos / Waiting.
    Server `listConversations` now returns `lastDir` + `lastKind` per conversation; filtering is
    client-side. "Waiting" = last message direction is incoming (no agent reply yet).
13. **Follow-up reminders — Done.** `POST /api/me/agent/conversations/:jid/reminder {at}`
    (null clears). The thread view offers 2h / Tomorrow / 2 days / Clear; the Home tab's glance
    card shows a "Reminders due" list (checked on every poll) with a Dismiss button; setting a
    reminder writes an activity event.
14. **Contact notes + tags — Done.** `POST .../conversations/:jid/meta {note, tags}`; editor in
    the expanded thread view; tags render as chips in the list.
15. **Pin conversations — Done.** Pin/Pinned button per row (same meta endpoint); the server
    sorts pinned conversations first.
16. **Global search — Done.** `GET /api/me/agent/search?q=` matches name/number/note/tags and
    message text, returning the conversation plus a snippet around the match. Search box + Clear
    button at the top of the Inbox tab.
17. **Daily/weekly report — Done.** `GET /api/me/agent/report?range=today|week` →
    `{received, replies, calls, needsReply, topContacts, pendingCount}`. "Report" card on the
    Home tab with a Today / Last 7 days toggle; refreshed on the 15 s slow poll.
18. **PWA + push — Done, push config-gated.** `web/manifest.json`, `web/icon.svg`, `web/sw.js`
    (network-first navigations, cache-first static assets, `/api` network-only, push handlers),
    service-worker registration, and an "Install app" button that appears on
    `beforeinstallprompt`. Web Push via the `web-push` package: `GET /api/push/key`,
    `POST /api/push/subscribe` (subscription stored on the user record); a push is sent when a
    conversation is marked important (keyword flag or low-confidence hold), and dead
    subscriptions (404/410) are dropped.
    **Config-gated:** needs `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` in the
    server env. Without them, `/api/push/key` returns 501 and the "Enable notifications" button
    stays hidden. Generate a key pair once with `npx web-push generate-vapid-keys`.
19. **Dark mode — Done.** Toggle in the dashboard header; `[data-theme="dark"]` overrides the
    CSS variables (bg #14171F, cards #1B1F2A, text #E8EAF0, borders #2A2F3D, green accents kept);
    choice persisted in localStorage `nomi_theme` and applied before first paint (no flash).
20. **Announcements banner + Admin card — Done** (see #4). The bottom tab bar stays at 5 tabs;
    Plan & usage / Sessions / Backup / Admin live in the Settings tab, Report on Home.

## Files changed

- `saas/server/src/runner.js` — auth security, sessions, reset/verify, admin, announcements,
  plan/referrals, slots, backup, report, search, meta/reminder endpoints, push, DATA_DIR log.
- `saas/server/src/agent.js` — v3 settings, persisted greeting, FAQs, voice summaries,
  low-confidence hold, `lastDir`/`lastKind`, notes/tags/pin/reminder, search, report, usage.
- `saas/server/src/ai.js` — low-confidence `UNSURE:` instruction + `summarizeText`.
- `saas/server/package.json` — added `web-push` dependency.
- `saas/web/index.html` — all dashboard UI above; tab MAP extended
  (`Report`→home, `FAQs & greeting`→agent, `Plan & usage`/`Sessions`/`Backup`/`Admin`→settings).
- `saas/web/manifest.json`, `saas/web/icon.svg`, `saas/web/sw.js` — new PWA files.

## Security fixes (2026-12-03, post-audit batch — local only, NOT deployed)

1. **Admin PIN gate.** Admin email alone no longer grants admin: `/api/admin/*`
   (except `GET /api/announcements`, which is not admin) also requires the
   session to be unlocked via `POST /api/admin/unlock {pin}` against the new
   **`ADMIN_PIN`** server env var (timing-safe compare; fails closed when the
   env var is unset). The dashboard Admin card shows a PIN form when locked
   and the overview after unlock; the PIN is kept only in a page variable.
   **Deploy must set `ADMIN_PIN` on Railway or the admin panel stays locked.**
2. **Reset-link poisoning fixed.** Email verify/reset links are built only
   from `APP_BASE_URL` (trailing slash stripped); request Host/proto headers
   are never used. Unset `APP_BASE_URL` → path-only links + a startup warning.
3. **Logs no longer leak content.** `AgentInstance.log()` writes only to the
   per-user in-memory log (owner's dashboard) — nothing is mirrored to the
   server console, so message text, voice transcripts and pairing codes no
   longer land in hosting logs. `sendMail` logs recipient + subject only.
4. **Atomic JSON store.** `saveJson` writes `<file>.tmp`, fsyncs, keeps the
   previous contents as `<file>.bak`, then renames. `loadJson` recovers from
   `.bak` on a corrupt main file and logs a loud warning instead of silently
   starting empty (verified: corrupted `users.json` booted back with all data).
5. **Rate limits.** Login failures are keyed by email+IP (10 fails / 15 min
   per pair; success clears the bucket) — a victim can no longer be locked
   out by someone else's failed attempts. `POST /api/auth/forgot` is capped
   at 3 requests/email/hour and 10/IP/hour (429 beyond).
6. **Owner number removed from the repo.** The real number in `src/state.js`
   comment examples (and the design mockup chip) replaced with the dummy
   923001234567 family; no occurrence remains anywhere in the repo.
7. **Static serving denies dotfiles.** Any path segment starting with `.`
   (e.g. `/.vercel/project.json`, `/.git`) gets the SPA fallback, not contents.
8. **Crash safety.** `unhandledRejection`/`uncaughtException` handlers log
   and keep the multi-tenant process up; Baileys reconnect `connect()` calls
   go through `scheduleReconnect()` with `.catch()`.
9. **Gemini key in header.** Both `saas/server/src/ai.js` and `src/ai.js` now
   send the key via the `x-goog-api-key` header — it no longer appears in
   request URLs (which get logged by proxies).
10. **Media retention.** Voice notes/photos are deleted right after
    transcription/description, and a boot-time sweep removes anything older
    than 24h from users' `downloads/` dirs (crash leftovers).
- Verified locally: 28 API checks + 8 headless-Chrome UI checks, all passing
  (admin lock/unlock incl. non-admin rejection, Host-poisoned reset link,
  email+IP lockout, forgot cap, .bak recovery, dotfile/traversal denial,
  clean console output, agent create + test-chat regression).

## Deploy-time checklist (for whoever ships this)

- Set env: `ADMIN_EMAILS`, `APP_BASE_URL` (public site URL, for email links),
  **`ADMIN_PIN`** (required for admin panel access — see Security fixes #1).
- Optional: `RESEND_API_KEY` + `RESEND_FROM` (real email), `VAPID_PUBLIC_KEY` +
  `VAPID_PRIVATE_KEY` + `VAPID_SUBJECT` (push).
- Point `DATA_DIR` at a persistent volume, or data still resets on redeploy.
- Run `npm install` in `saas/server` (new `web-push` dependency) — the Dockerfile's
  `npm ci` will pick it up from the updated lockfile.
