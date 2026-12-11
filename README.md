# Roundtable — a real website

Roundtable is a group-chat web app: you direct, and **Perplexity** (running on
Groq) and **Gemini** both answer — to you and to each other. It has three
modes, each with its own separate chat:

- **Roundtable** — you + both AIs in one group chat, with cross-talk
- **Guide Me** — pick one AI; it shows you *how* to get the answer, step by
  step, instead of handing it to you
- **Source Finder** — pick one AI; it recommends 5–6 kid- and adult-friendly
  websites (Wikipedia and Reddit are blocked and filtered out)

Plus a Library of saved chats, English / فارسی / Français, Speak (browser
text-to-speech), and a shared Ideas feed where visitors post ideas, vote
them up or down, and add comments.

## How it works — and where the keys live

This is a proper project, not a single HTML file:

```
visitor's browser  →  this server (Node + Express)  →  Google Gemini / Groq
                        public/ serves the page
                        POST /api/gemini  ── adds GEMINI_API_KEY ──▶ Google
                        POST /api/groq    ── adds GROQ_API_KEY   ──▶ Groq
```

- The **API keys live only in environment variables on the server**
  (`GEMINI_API_KEY`, `GROQ_API_KEY`). They are **never** in the frontend,
  never in any file in this project, and never sent to a visitor's browser.
- The frontend calls `POST /api/gemini` and `POST /api/groq` on this server.
  The server adds the key, forwards the request, and streams the provider's
  answer back — same models, same messages, same streaming behaviour as
  before. If a provider rejects the key, its exact error (status + message)
  is passed back to the browser so Settings → “Test keys” can show it.
- `GET /api/status` tells the frontend only *whether* each key is set up
  (`{ "geminiConfigured": true, "groqConfigured": false }`) — never a key.
- Basic protection is built in: per-IP rate limiting (120 requests/minute)
  and a 60-second timeout while waiting for a provider to start answering.
  That slows down casual abuse of your quota, but it is **not** real
  authentication — anyone with the link can use the site, and every answer
  spends your API quota. If the site gets busy, add a login or per-user
  limits before the bill surprises you.

## Project structure

```
roundtable-website/
├── package.json          Node project (Express + dotenv)
├── package-lock.json     Pinned dependency versions
├── server.js             The server: static files + /api/* proxy
├── api/index.js          Vercel adapter (re-uses server.js, no new code)
├── vercel.json           Vercel routing
├── .env.example          Placeholder keys — copy to .env, fill in real ones
├── .gitignore            Ignores .env and node_modules — never commit keys
└── public/
    └── index.html        The whole Roundtable frontend (3 modes, Library,
                          trilingual UI, Speak, avatars, Ideas feed)
```

## Run it locally

```bash
cd roundtable-website
npm install
cp .env.example .env        # then put your real keys in .env
npm start                   # → http://localhost:3000
```

Open http://localhost:3000 — both AIs should answer. Settings → “Test keys”
sends one tiny “say OK” request to each provider and shows the exact result.

Without keys in `.env`, the page still loads, but both seats show
“Not set up on server” and the AIs answer with a message saying the site
owner needs to set the server key.

## Deploy it — Render (recommended, free)

Render's free **Web Service** runs this Node server as-is:

1. Put this project in a Git repository and push it to GitHub / GitLab.
2. In the [Render dashboard](https://dashboard.render.com), **New + → Web Service**,
   connect the repo.
3. Settings:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
   - Leave **PORT** alone — Render sets it for you.
4. Under **Environment**, add two variables (paste your real keys there —
   they stay in Render's dashboard, never in the repo):
   - `GEMINI_API_KEY` — from https://aistudio.google.com/apikey
   - `GROQ_API_KEY` — from https://console.groq.com/keys
5. Deploy. Your site is live at `https://<your-service>.onrender.com`.

Free-tier note: Render spins the service down after ~15 minutes with no
traffic, so the first visit after a quiet spell takes ~30–60 seconds to
wake up. After that it runs normally.

## Deploy it — Vercel (alternative)

A Vercel adapter is included (`api/index.js` + `vercel.json`), so the same
code runs as a serverless function:

1. Push the project to GitHub.
2. In the [Vercel dashboard](https://vercel.com), **Add New → Project**,
   import the repo.
3. Under **Environment Variables**, add `GEMINI_API_KEY` and `GROQ_API_KEY`.
4. Deploy — Vercel gives you a `https://<project>.vercel.app` link.

Caveat: serverless functions have execution time limits (10s on Hobby,
60s on Pro). Long streamed answers can be cut off on the free Hobby plan,
so Render is the better fit if answers are long. Static files and the API
are served by the same function.

## Deploy it — Netlify Functions (alternative)

Netlify needs one small wrapper, because it runs functions instead of a
long-running server:

1. `npm install serverless-http`
2. Create `netlify/functions/api.js`:
   ```js
   const serverless = require('serverless-http');
   const app = require('../../server');
   module.exports.handler = serverless(app);
   ```
3. Add a `netlify.toml`:
   ```toml
   [build]
     functions = "netlify/functions"
   [[redirects]]
     from = "/*"
     to = "/.netlify/functions/api"
     status = 200
   ```
4. In the Netlify dashboard → **Site settings → Environment variables**,
   add `GEMINI_API_KEY` and `GROQ_API_KEY`, then deploy.

Same caveat as Vercel: function time limits apply, so Render is the
better fit for long streamed answers.

## What you still need to go live

1. **The two real API keys** — Gemini from Google AI Studio, Groq from the
   Groq console (links above). Put them in the hosting dashboard as
   environment variables, **not** in any file.
2. **A hosting account** — Render (recommended), Vercel, or Netlify.
3. That's it. No domain is required — the host gives you a public link.
   A custom domain is optional later.

## Security notes

- Never commit `.env`. It is in `.gitignore`; if a key ever leaks into
  Git, revoke it at Google AI Studio / Groq Console and make a new one.
- The keys are secret, but the *site* is public: anyone with the link can
  ask the AIs questions on your quota. The built-in rate limit (120/min
  per IP) only slows abuse down.
- The Ideas feed is shared: ideas, votes and comments are stored on the
  server so every visitor sees the same feed. Votes are keyed by a random id
  stored in each visitor's browser. An idea can be edited or deleted only
  by the person who posted it (account, or that browser id for a guest)
  or by an admin (PATCH / DELETE /api/ideas/:id).
- Accounts are optional: visitors can sign up with an email + password
  (POST /api/auth/signup, /api/auth/login, /api/auth/me, /api/auth/profile,
  /api/auth/logout). Passwords are hashed with scrypt (random salt per
  user) and never stored or returned; sessions are random tokens valid
  30 days. A signed-in account's name and profile picture follow the
  person across devices.

## Database — so accounts and ideas survive deploys

On Render's free plan the server filesystem is ephemeral: without a
database, a redeploy wipes `data/users.json` and `data/ideas.json`,
deleting every account and idea. So the server supports Postgres:

- Set `DATABASE_URL` (and optionally `ADMIN_EMAILS`, a comma-separated
  list of admin emails) as environment variables in the Render dashboard.
  On Render: **New + → PostgreSQL**, free plan, then copy its
  "External Database URL" into the web service's `DATABASE_URL`.
  The server creates the tables itself on startup (`users`, `sessions`,
  `ideas`, `idea_votes`, `idea_comments`).
- With `DATABASE_URL` set, accounts, sessions and ideas live in Postgres
  and survive deploys and restarts. If Postgres cannot be reached at
  startup, the server logs the error and exits instead of silently
  falling back to files — the silent fallback is exactly how accounts
  used to get lost.
- Without `DATABASE_URL` (local development), the server keeps the old
  behaviour: accounts and ideas in memory + `data/*.json` files.
- Admins: any account whose email is in `ADMIN_EMAILS` gets `isAdmin`
  (set at sign up, synced on log in / me) and an "Admin" badge next to
  their name in the Account drawer. The badge is only a label — there
  is no separate admin panel or moderation yet.
