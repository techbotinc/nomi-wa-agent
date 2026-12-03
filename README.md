# Nomi WA Agent — Phase 1 (Chat Agent)

Apna banaya hua WhatsApp chat agent prototype — Wapzen wale *tareeqay* par
(linked-device protocol, jaisa WhatsApp Web), lekin code 100% apna/open-source
libraries par hai. **Ye Wapzen ki copy nahi hai**, aur ye WhatsApp/Meta ka
official product bhi nahi hai.

Built on [`@whiskeysockets/baileys`](https://github.com/WhiskeySockets/Baileys)
(linked-device / WhatsApp Web protocol). Phase 1 = **chat only**.
Calls ka haal `CALLING.md` me hai — filhal calls sirf log + reject hoti hain,
answer nahi hotin. Jhoot nahi bolenge: jo test hua hai wahi neeche likha hai.

## Kya kya karta hai

- QR code **ya** pairing code se number link (persistent `auth_info/`, dobara scan nahi)
- Aane wale text messages ka AI jawab — provider `.env` se:
  `GEMINI_API_KEY` (Gemini) ya `OPENAI_API_KEY` (OpenAI)
- **Koi key na ho to LOCAL TEST MODE**: clearly labelled rule-based jawab,
  taake linking/messaging verify ho jaye bina key ke
- `ALLOWLIST` set ho to sirf unhi numbers ko jawab (strongly recommended)
- Owner commands (sirf `OWNER_NUMBER` se): `!pause`, `!resume`, `!status`
- Voice note: download + `downloads/` me save. Transcription **stub** hai —
  `OPENAI_API_KEY` ho to Whisper se asal transcript ki koshish hoti hai
- Incoming call: event log + `rejectCall` (Phase 1 me call answering nahi hai)
- **Web dashboard** (black & white, mobile-friendly): phone ke browser se
  status, pause/resume, stats, live settings aur logs — neeche section dekhein

## ⚠️ Pehle ye parh lein (risks)

- Ye **unofficial** protocol hai. Automation par WhatsApp number
  **restrict/ban** ho sakta hai. Pehle hamesha **spare/test number** par try karein.
- `auth_info/` folder = aap ke account ki chaabi. `.env` aur `auth_info/`
  kisi ko na bhejein, GitHub par na daalein (`.gitignore` me already hain).
- Agent link hotay hi live ho jata hai — `ALLOWLIST` pehle din se set rakhein.

## Termux (Android phone) par install

```bash
pkg update && pkg install nodejs git ffmpeg
termux-wake-lock            # Android ko bot band karne se roke
# libsignal git se ssh:// par aata hai — Termux me use https par mor dein:
git config --global url."https://github.com/".insteadOf "ssh://git@github.com/"
git clone https://github.com/techbotinc/nomi-wa-agent.git
cd nomi-wa-agent
npm install                 # .npmrc me allow-git=all pehle se hai (npm 12 ka EALLOWGIT fix)
cp .env.example .env        # is me apni values bharein (nano .env)
npm start
```

Agar `npm install` par phir bhi `EALLOWGIT` aaye (purana clone), to ye chalayein:
`npm install --allow-git=all`

Phir terminal me QR aayega: WhatsApp → Settings → Linked Devices → Link a Device.
Pairing code chahiye to `.env` me `PAIRING_NUMBER=923xxxxxxxxx` likhein — code
socket tayyar hotay hi foran manga jata hai (QR ka intezar nahi karta), QR is
mode me dikhaya hi nahi jata. Code mile to Linked Devices → "Link with phone
number instead" me foran dal dein.

**QR/code na aaye to pehle ye check karein:** aap git clone wale folder me hain
ya purani ZIP wale folder me? Fix sirf GitHub wale code me aata hai:
`git pull` karein, phir `rm -rf auth_info`, phir `npm start`. Purani ZIP wala
folder update nahi hota.

Phone on + internet on rehna chahiye; Termux band = agent band.

## Server / PC par run

```bash
node --version   # >= 20 chahiye
cd nomi-wa-agent
npm install
cp .env.example .env   # values bharein
npm start
```

Lamba chalane ke liye `pm2 start src/index.js --name nomi-wa-agent` ya
systemd service bana sakte hain (optional).

## Web Dashboard (phone se control)

Agent ke sath ek web dashboard bhi chalta hai — sirf black & white,
mobile-friendly. Koi extra install nahi: Node ke built-in server par hai.

**Chalana:**
1. `.env` me ek mazboot token rakhein: `DASHBOARD_TOKEN=kuch-bhi-lamba-secret`
   (aur chahein to `DASHBOARD_PORT=3100` — default bhi 3100 hai).
2. `npm start` karein — log me ayega: `Dashboard chalu hai: http://localhost:3100`
3. Browser me kholein:
   - **Usi phone par** (Termux usi phone me hai): `http://localhost:3100`
   - **Dusre device se, same Wi-Fi par:** `http://<phone-ka-IP>:3100`
4. Pehli dafa token mange ga — wahi `DASHBOARD_TOKEN` dein. Token browser me
   save ho jata hai, har dafa nahi likhna padta.

**Controls (sab asal hain, koi fake button nahi):**
- **Status** — connection (connected/connecting/disconnected), linked number,
  AI mode + model, allowlist
- **Pause / Resume** — bara button; pause par agent jawab dena band kar deta
  hai (WhatsApp wale `!pause`/`!resume` commands se bhi yahi hota hai)
- **Stats** — messages received, replies sent, calls rejected, uptime
- **Settings** — allowlist, agent instructions, Gemini model, calls reject
  on/off, groups me jawab on/off. **Save karte hi live apply** ho jata hai
  aur `settings.json` me mehfooz rehta hai (restart ke baad bhi rehta hai;
  `settings.json` ki values `.env` par override karti hain)
- **Live logs** — agent ke logs har 3 second me khud refresh

> ⚠️ **Security:** dashboard se poora agent control hota hai. Token kabhi
> kisi ko na dein, aur port ko **public internet par kabhi expose na karein**
> (port-forwarding waghera bilkul nahi). Sirf apne phone / apne Wi-Fi par
> istemal karein.

## .env — main settings

| Variable | Matlab |
|---|---|
| `PAIRING_NUMBER` | Khali = QR mode. Number likhein = pairing code mode |
| `ALLOWLIST` | Sirf in numbers ko jawab (comma-separated, sirf digits) |
| `OWNER_NUMBER` | `!pause`/`!resume`/`!status` sirf is number se |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | AI key — sirf `.env` me, code me kabhi nahi |
| `AGENT_INSTRUCTIONS` | Agent ki personality / business maloomat / zuban |
| `REJECT_CALLS` | `true` = aane wali call reject (default) |
| `REPLY_GROUPS` | `false` = groups me jawab nahi (default) |
| `DASHBOARD_TOKEN` | Web dashboard ka token — khali ho to dashboard band |
| `DASHBOARD_PORT` | Dashboard port (default 3100) |

## Verification status (2026-12-02, is VM par)

- ✅ `npm install` kamyab — 94 packages, Baileys resolved **6.7.24**
- ✅ `npm run check` — dono files ki syntax theek
- ✅ Process start hua aur **asal QR code generate hua** (WhatsApp server se
  connect ho kar) — 50 second tak chala, hum ne khud band kiya
- ✅ Local test mode ke jawab + voice transcription stub test ho gaye
- ✅ **2026-12-02 ~15:20 PKT — QR/pairing bugfix:** pairing code ab socket
  tayyar hotay hi manga jata hai (QR event ka intezar nahi), QR sirf QR mode
  me aur bara print hota hai, aur 408/timeout par tight reconnect loop khatam
  (pehle ~4 restart/second, ab 2s→12s backoff, link se pehle 6 nakam koshishon
  ke baad saaf message ke sath ruk jata hai). Is research run me VM ka wss
  block tha (408), is liye QR end-to-end dobara verify nahi ho saka — phone
  par link karke test hi asal check hai.
- ❌ **Live WhatsApp test NAHI hua** — kisi asal number se link karke message
  ka jawab check karna abhi baaki hai (wo aap ke number/scan se hoga)

## Files

- `src/index.js` — Baileys connection, messages, calls-log/reject, commands
- `src/ai.js` — AI layer (Gemini/OpenAI/local fallback) + voice transcription
- `src/state.js` — shared state (status, counters, logs, settings.json)
- `src/dashboard.js` — web dashboard server (built-in http, token auth)
- `public/index.html` — dashboard UI (Wapzen-style theme, mobile-first)
- `CALLING.md` — WhatsApp calling feasibility report + Phase 3 test plan
- `.env.example` — saari settings ki template
- `run.sh` — auto-restart loop (Termux me sirf `bash run.sh`)
- `Dockerfile` / `render.yaml` — cloud one-click deploy ke liye

## Hosting (dashboard se hi)

Dashboard ke **Hosting** section me dono tareeqay step-by-step diye hain:

- **Local (phone/Termux):** `bash run.sh` — agent crash/restart par khud
  dobara chalu ho jata hai; dashboard ka Restart button bhi isi loop se
  kaam karta hai.
- **Cloud (Render):** repo me Dockerfile + render.yaml tayyar hai —
  https://render.com/deploy?repo=https://github.com/techbotinc/nomi-wa-agent
  Env values (PAIRING_NUMBER, GEMINI_API_KEY, DASHBOARD_TOKEN, ALLOWLIST)
  deploy ke waqt bharne hain. Dashboard cloud ke `PORT` par khud sunta hai.
  Note: free cloud par restart se WhatsApp session reset ho sakta hai
  (dobara pairing lage gi) — roz ke istemal ke liye local behtar hai.
