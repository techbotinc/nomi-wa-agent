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
Pairing code chahiye to `.env` me `PAIRING_NUMBER=923xxxxxxxxx` likhein, QR ki
jagah 8-harf ka code milega (Linked Devices → "Link with phone number instead").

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

## Verification status (2026-12-02, is VM par)

- ✅ `npm install` kamyab — 94 packages, Baileys resolved **6.7.24**
- ✅ `npm run check` — dono files ki syntax theek
- ✅ Process start hua aur **asal QR code generate hua** (WhatsApp server se
  connect ho kar) — 50 second tak chala, hum ne khud band kiya
- ✅ Local test mode ke jawab + voice transcription stub test ho gaye
- ❌ **Live WhatsApp test NAHI hua** — kisi asal number se link karke message
  ka jawab check karna abhi baaki hai (wo aap ke number/scan se hoga)

## Files

- `src/index.js` — Baileys connection, messages, calls-log/reject, commands
- `src/ai.js` — AI layer (Gemini/OpenAI/local fallback) + voice transcription
- `CALLING.md` — WhatsApp calling feasibility report + Phase 3 test plan
- `.env.example` — saari settings ki template
