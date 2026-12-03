# Nomi WA Agent — SaaS

Wapzen-style SaaS: landing page → signup/login → dashboard. User sirf form
bharta hai aur "Launch my agent" dabata hai — koi Termux, koi commands nahi.
Har user ka apna WhatsApp agent ek hi server par alag chalta hai (apna
number, apni allowlist, apni Gemini key, apna data).

## Do hisse hain

| Hisse | Kya hai | Kahan deploy |
|---|---|---|
| `web/` | Landing + login + dashboard (static) | **Vercel** (ya isi server se bhi serve hota hai) |
| `server/` | Multi-user agent server (Node + Baileys) | **Render** / koi Docker host — Vercel par NAHI chal sakta (serverless par lagatar WhatsApp connection mumkin nahi) |

Server website ko khud bhi serve karta hai, is liye sirf server deploy
karke bhi pura product chal jata hai. Vercel sirf website ke liye hai —
wahan lagana ho to `web/vercel.json` me `YOUR-RUNNER-URL` ki jagah server
ka asal URL likh dein (ek hi string badalni hai); dashboard phir Vercel se
khule ga aur andar se server ko call kare ga.

## Server chalana

```bash
cd server
npm install
npm start            # PORT env ya default 8080
```

Data `server/data/` me rehta hai (users, agents, WhatsApp sessions).
**Cloud par persistent disk isi folder par lagayein** warna restart par
har user ko WhatsApp dobara link karna pare ga.

## Render par deploy

1. New → Web Service → is repo ko connect karein, Root Directory: `saas`
   (Dockerfile khud mil jayega), ya blueprint ke tor par `saas/render.yaml`.
2. Deploy — live URL hi pura product hai (website + dashboard + agents).

## Vercel par website

1. New Project → is repo → Root Directory: `saas/web`
2. `web/vercel.json` me pehle se proxy rewrite hai — `YOUR-RUNNER-URL`
   badal kar server ka URL likhein, deploy karein.

## Test (2026-12-03, local)

Signup → agent create (number/allowlist auto-normalize) → asal pairing
code WhatsApp se aya aur dashboard status `awaiting_pairing` hua →
settings live update → pause → logs → delete → bina token 401. Sab pass.
Asal number se link + live message test user ke number par hoga.
