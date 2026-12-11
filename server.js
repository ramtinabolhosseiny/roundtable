/**
 * Roundtable — server
 *
 * A small Express server that does two things:
 *   1. Serves the Roundtable frontend from ./public
 *   2. Proxies AI requests to Google Gemini and Groq, adding the API
 *      keys server-side.
 *
 * The API keys live ONLY in environment variables (GEMINI_API_KEY and
 * GROQ_API_KEY). They are never sent to the browser, never written
 * into the frontend, and never logged. The frontend calls
 * POST /api/gemini and POST /api/groq on this server instead of
 * calling Google / Groq directly.
 *
 * Run:  npm install && npm start   (see README.md)
 */

'use strict';

require('dotenv').config();

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('node:stream');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();

app.disable('x-powered-by');

// Minimal security headers for a small public app.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// The AI calls can carry a full chat transcript, and Gemini calls can
// carry attached images/PDFs as base64 data, so allow a generous but
// bounded JSON body. Anything bigger is rejected by Express.
app.use(express.json({ limit: '10mb' }));

/* ------------------------------------------------------------------ */
/* Basic abuse protection: a public site with no login can otherwise  */
/* burn through the owner's API quota in minutes. This is a simple    */
/* per-IP window (120 requests / minute). It is NOT a substitute for  */
/* real auth / per-user limits if the site gets busy — see README.    */
/* ------------------------------------------------------------------ */
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 120;
const rateBuckets = new Map(); // ip -> { count, resetAt }
function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_MAX) {
    res.setHeader('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
    return res.status(429).json({
      error: { message: 'Too many requests — please wait a moment and try again.', code: 'rate_limited' },
    });
  }
  next();
}

/* ------------------------------------------------------------------ */
/* Ideas feed — a shared, Reddit-style board that replaces the old   */
/* mailto Feedback. Ideas live on the server so every visitor sees   */
/* the same feed. Stored in memory and persisted to data/ideas.json  */
/* (the data/ folder is git-ignored — ideas are user content, not    */
/* code). Request bodies are never logged.                            */
/* ------------------------------------------------------------------ */
const IDEAS_FILE = path.join(__dirname, 'data', 'ideas.json');
const IDEAS_MAX = 200;

function ideaCounts(idea) {
  let likes = 0;
  let dislikes = 0;
  for (const v of Object.values(idea.votes || {})) {
    if (v === 1) likes += 1;
    else if (v === -1) dislikes += 1;
  }
  return { likes, dislikes };
}

function ideaScore(idea) {
  const { likes, dislikes } = ideaCounts(idea);
  return likes - dislikes;
}

function publicIdea(idea, voterId) {
  const { likes, dislikes } = ideaCounts(idea);
  return {
    id: idea.id,
    title: idea.title,
    text: idea.text,
    author: idea.author,
    createdAt: idea.createdAt,
    likes,
    dislikes,
    score: likes - dislikes,
    myVote: voterId && idea.votes ? (idea.votes[voterId] || 0) : 0,
    comments: (idea.comments || []).map((c) => ({ id: c.id, author: c.author, text: c.text, createdAt: c.createdAt })),
  };
}

let ideas = [];
try {
  const parsed = JSON.parse(fs.readFileSync(IDEAS_FILE, 'utf8'));
  if (Array.isArray(parsed)) {
    ideas = parsed.filter((i) => i && typeof i.id === 'string' && typeof i.title === 'string');
  }
} catch (e) { /* no saved ideas yet — start empty */ }

let ideasSave = Promise.resolve();
function saveIdeas() {
  const snapshot = JSON.stringify(ideas);
  ideasSave = ideasSave
    .then(() => fs.promises.mkdir(path.join(__dirname, 'data'), { recursive: true }))
    .then(() => fs.promises.writeFile(IDEAS_FILE, snapshot, 'utf8'))
    .catch(() => {});
  return ideasSave;
}

function cleanStr(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function newIdeaId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

app.get('/api/ideas', rateLimit, (req, res) => {
  const voterId = typeof req.query.voterId === 'string' ? req.query.voterId.slice(0, 100) : '';
  const sort = req.query.sort === 'new' ? 'new' : 'top';
  const list = ideas.map((i) => publicIdea(i, voterId));
  list.sort((a, b) => (sort === 'new' ? b.createdAt - a.createdAt : (b.score - a.score) || (b.createdAt - a.createdAt)));
  return res.json({ ideas: list });
});

app.post('/api/ideas', rateLimit, (req, res) => {
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  const author = cleanStr(req.body.author, 60) || 'Someone';
  if (!title || !text || title.length > 120 || text.length > 2000) {
    return res.status(400).json({ error: { message: 'An idea needs a title (1–120 chars) and text (1–2000 chars).', code: 'bad_request' } });
  }
  const idea = { id: newIdeaId(), title, text, author, createdAt: Date.now(), votes: {}, comments: [] };
  ideas.push(idea);
  while (ideas.length > IDEAS_MAX) {
    // Drop the lowest-scored, oldest idea first.
    let worst = 0;
    for (let i = 1; i < ideas.length; i += 1) {
      if (ideaScore(ideas[i]) < ideaScore(ideas[worst])
        || (ideaScore(ideas[i]) === ideaScore(ideas[worst]) && ideas[i].createdAt < ideas[worst].createdAt)) {
        worst = i;
      }
    }
    ideas.splice(worst, 1);
  }
  saveIdeas();
  return res.status(201).json({ idea: publicIdea(idea, '') });
});

app.post('/api/ideas/:id/vote', rateLimit, (req, res) => {
  const idea = ideas.find((i) => i.id === req.params.id);
  if (!idea) {
    return res.status(404).json({ error: { message: 'Idea not found.', code: 'not_found' } });
  }
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const voterId = cleanStr(req.body.voterId, 100);
  const vote = req.body.vote;
  if (!voterId || (vote !== 1 && vote !== -1 && vote !== 0)) {
    return res.status(400).json({ error: { message: 'Vote must be 1, -1 or 0, with a voter id.', code: 'bad_request' } });
  }
  idea.votes = idea.votes || {};
  // Voting the same way again removes the vote; the opposite switches it.
  if (vote === 0 || idea.votes[voterId] === vote) delete idea.votes[voterId];
  else idea.votes[voterId] = vote;
  saveIdeas();
  const { likes, dislikes } = ideaCounts(idea);
  return res.json({ id: idea.id, likes, dislikes, score: likes - dislikes, myVote: idea.votes[voterId] || 0 });
});

app.post('/api/ideas/:id/comments', rateLimit, (req, res) => {
  const idea = ideas.find((i) => i.id === req.params.id);
  if (!idea) {
    return res.status(404).json({ error: { message: 'Idea not found.', code: 'not_found' } });
  }
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  const author = cleanStr(req.body.author, 60) || 'Someone';
  if (!text || text.length > 1000) {
    return res.status(400).json({ error: { message: 'A comment needs text (1–1000 chars).', code: 'bad_request' } });
  }
  const comment = { id: newIdeaId(), author, text, createdAt: Date.now() };
  idea.comments = idea.comments || [];
  idea.comments.push(comment);
  saveIdeas();
  return res.status(201).json({ comment });
});

/* ------------------------------------------------------------------ */
/* Accounts — email + password sign up / log in                       */
/*                                                                     */
/* Users live on the server so a name and profile picture follow a    */
/* person across devices. Stored in memory and persisted to           */
/* data/users.json (same pattern as ideas; data/ is git-ignored).     */
/* Passwords are hashed with Node's built-in scrypt (random salt     */
/* per user) and are NEVER stored, logged, or returned. Sessions are  */
/* random tokens stored server-side, valid 30 days. Guests can still  */
/* use the whole site without an account — login is optional.         */
/*                                                                     */
/* NOTE: on Render's free plan the server filesystem is ephemeral —   */
/* data/users.json can be lost on a redeploy or instance restart,     */
/* which would delete accounts. A real database is needed before      */
/* accounts can be promised as permanent.                             */
/* ------------------------------------------------------------------ */
const USERS_FILE = path.join(__dirname, 'data', 'users.json');
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const PROFILE_PIC_MAX_CHARS = 700000; // ~500 KB image as a data URL

let users = [];
try {
  const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  if (Array.isArray(parsed)) {
    users = parsed.filter((u) => u && typeof u.id === 'string' && typeof u.email === 'string' && typeof u.passwordHash === 'string');
  }
} catch (e) { /* no saved users yet — start empty */ }

let usersSave = Promise.resolve();
function saveUsers() {
  const snapshot = JSON.stringify(users);
  usersSave = usersSave
    .then(() => fs.promises.mkdir(path.join(__dirname, 'data'), { recursive: true }))
    .then(() => fs.promises.writeFile(USERS_FILE, snapshot, 'utf8'))
    .catch(() => {});
  return usersSave;
}

// Sessions: token -> { userId, createdAt }. Tokens are random and
// only ever travel in an Authorization: Bearer header or a JSON body.
const sessions = new Map();
function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { userId, createdAt: Date.now() });
  return token;
}
function userForToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const sess = sessions.get(token);
  if (!sess) return null;
  if (Date.now() - sess.createdAt > SESSION_TTL_MS) { sessions.delete(token); return null; }
  return users.find((u) => u.id === sess.userId) || null;
}
function bearerToken(req) {
  const h = req.headers && req.headers.authorization;
  if (typeof h === 'string' && h.startsWith('Bearer ')) return h.slice(7).trim();
  return '';
}
function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, profilePicture: u.profilePicture || '', createdAt: u.createdAt };
}

// scrypt with a random salt per user: "scrypt:<saltHex>:<hashHex>".
function hashPassword(password) {
  const salt = crypto.randomBytes(32);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}
function checkPassword(password, stored) {
  try {
    const parts = String(stored).split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(password, salt, 64);
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch (e) { return false; }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function newUserId() {
  return 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

// Stricter abuse protection for auth: 10 attempts per 15 minutes per IP.
// Separate from the general 120/min limiter so a locked-out login
// never blocks the rest of the site.
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX = 10;
const authBuckets = new Map(); // ip -> { count, resetAt }
function authRateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = authBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + AUTH_WINDOW_MS };
    authBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > AUTH_MAX) {
    res.setHeader('Retry-After', Math.ceil((bucket.resetAt - now) / 1000));
    return res.status(429).json({
      error: { message: 'Too many sign-in attempts — please wait a while and try again.', code: 'rate_limited' },
    });
  }
  next();
}

app.post('/api/auth/signup', authRateLimit, (req, res) => {
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: { message: 'Enter a valid email address.', code: 'bad_email' } });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: { message: 'Password must be at least 8 characters.', code: 'bad_password' } });
  }
  if (!name || name.length > 60) {
    return res.status(400).json({ error: { message: 'Name must be 1–60 characters.', code: 'bad_name' } });
  }
  if (users.some((u) => u.email === email)) {
    return res.status(409).json({ error: { message: 'An account with that email already exists — try logging in.', code: 'email_taken' } });
  }
  const user = { id: newUserId(), email, name, passwordHash: hashPassword(password), profilePicture: '', createdAt: Date.now() };
  users.push(user);
  saveUsers();
  const token = newSession(user.id);
  return res.status(201).json({ token, user: publicUser(user) });
});

app.post('/api/auth/login', authRateLimit, (req, res) => {
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = users.find((u) => u.email === email);
  // Generic message on purpose — never say whether the email or the
  // password was the wrong one.
  if (!user || !checkPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: { message: 'Wrong email or password — try again.', code: 'bad_login' } });
  }
  const token = newSession(user.id);
  return res.json({ token, user: publicUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  const token = bearerToken(req) || (isObject(req.body) && typeof req.body.token === 'string' ? req.body.token : '');
  if (token) sessions.delete(token);
  return res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const user = userForToken(bearerToken(req));
  if (!user) {
    return res.status(401).json({ error: { message: 'Not signed in.', code: 'not_signed_in' } });
  }
  return res.json({ user: publicUser(user) });
});

app.post('/api/auth/profile', (req, res) => {
  const user = userForToken(bearerToken(req));
  if (!user) {
    return res.status(401).json({ error: { message: 'Not signed in.', code: 'not_signed_in' } });
  }
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  if (req.body.name !== undefined) {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 60) {
      return res.status(400).json({ error: { message: 'Name must be 1–60 characters.', code: 'bad_name' } });
    }
    user.name = name;
  }
  if (req.body.profilePicture !== undefined) {
    const pic = req.body.profilePicture;
    if (pic !== '' && (typeof pic !== 'string' || !/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(pic) || pic.length > PROFILE_PIC_MAX_CHARS)) {
      return res.status(400).json({ error: { message: 'Profile picture must be an image under 500 KB.', code: 'bad_picture' } });
    }
    user.profilePicture = pic === '' ? '' : pic;
  }
  saveUsers();
  return res.json({ user: publicUser(user) });
});

/* ------------------------------------------------------------------ */
/* Status / health                                                     */
/* ------------------------------------------------------------------ */
function keyStatus() {
  // Booleans only — key values are never exposed.
  return { geminiConfigured: Boolean(GEMINI_API_KEY), groqConfigured: Boolean(GROQ_API_KEY) };
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'roundtable', ...keyStatus() });
});

// The frontend asks this on load so it knows which seats are ready.
// It returns only "configured: yes/no" per provider — never a key.
app.get('/api/status', (req, res) => {
  res.json(keyStatus());
});

/* ------------------------------------------------------------------ */
/* Proxy helper                                                        */
/* ------------------------------------------------------------------ */
// Redact a key value if it ever shows up in an upstream error body
// (it should not — providers do not echo keys — but defence in depth).
function redact(text, key) {
  if (!key || typeof text !== 'string') return text;
  return text.split(key).join('[redacted]');
}

function missingKeyError(provider, envName) {
  const err = new Error(`${provider} API key is not configured on the server (${envName}).`);
  err.status = 503;
  err.code = 'server_key_missing';
  return err;
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Forward one request to an upstream AI API and pass the response back
 * to the browser unchanged (same status, same body). Streaming (SSE)
 * responses are piped through chunk-by-chunk so the frontend's
 * existing streaming UI keeps working exactly as before.
 */
const UPSTREAM_TIMEOUT_MS = 60 * 1000;

async function proxyUpstream(req, res, { upstreamUrl, headers, body, key }) {
  const controller = new AbortController();
  let finished = false;
  let timedOut = false;
  // The AI provider should start answering well within a minute.
  // Without this, a stalled upstream would hang the visitor's request
  // forever — the frontend's own timeouts do not cover it. The timer
  // only covers waiting for the first response (headers); once the
  // provider starts streaming, a long answer is allowed to finish.
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, UPSTREAM_TIMEOUT_MS);
  const finish = () => {
    finished = true;
    clearTimeout(timeout);
  };
  // NOTE: this must be res.on('close'), not req.on('close') — Node
  // fires the *request* 'close' as soon as its body has been read,
  // which would abort the upstream call before it even starts.
  // The *response* 'close' fires when the reply is done or the
  // visitor actually disconnects mid-reply.
  res.on('close', () => {
    // The visitor stopped / navigated away — stop the upstream call too.
    if (!finished) controller.abort();
  });

  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timeout); // first byte arrived — stop the timer
  } catch (err) {
    finish();
    if (err && err.name === 'AbortError') {
      if (timedOut) {
        return res.status(504).json({
          error: { message: 'The AI provider took too long to respond. Please try again.', code: 'upstream_timeout' },
        });
      }
      return; // visitor went away — nothing left to answer
    }
    return res.status(502).json({
      error: { message: 'Could not reach the AI provider. Please try again.', code: 'upstream_unreachable' },
    });
  }

  const contentType = upstream.headers.get('content-type') || 'application/json';

  if (!upstream.ok) {
    const text = await upstream.text().catch(() => '');
    finish();
    return res.status(upstream.status).set('Content-Type', 'application/json').send(
      redact(text, key) || JSON.stringify({ error: { message: 'The AI provider returned an error.', code: 'upstream_error' } }),
    );
  }

  if (contentType.includes('text/event-stream')) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    try {
      await Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      if (!res.writableEnded) res.end();
    }
    finish();
    return;
  }

  const text = await upstream.text().catch(() => '');
  finish();
  return res.status(upstream.status).set('Content-Type', contentType).send(redact(text, key));
}

/* ------------------------------------------------------------------ */
/* POST /api/gemini                                                    */
/* Frontend sends the same shape it used to send to Google, minus     */
/* the key: { model, stream, contents, systemInstruction,             */
/* generationConfig }. stream=true -> :streamGenerateContent (SSE);   */
/* stream=false -> :generateContent (single JSON reply, used by the   */
/* Settings "Test keys" check).                                        */
/* ------------------------------------------------------------------ */
const GEMINI_MODEL_RE = /^gemini-[A-Za-z0-9._-]{1,80}$/;

app.post('/api/gemini', rateLimit, async (req, res) => {
  if (!GEMINI_API_KEY) {
    const err = missingKeyError('Gemini', 'GEMINI_API_KEY');
    return res.status(err.status).json({ error: { message: err.message, code: err.code } });
  }
  const body = req.body;
  if (!isObject(body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const { model, stream, ...rest } = body;
  if (typeof model !== 'string' || !GEMINI_MODEL_RE.test(model)) {
    return res.status(400).json({ error: { message: 'Invalid Gemini model.', code: 'bad_model' } });
  }
  if (!Array.isArray(rest.contents)) {
    return res.status(400).json({ error: { message: 'contents must be an array.', code: 'bad_request' } });
  }
  const endpoint = stream ? ':streamGenerateContent?alt=sse' : ':generateContent';
  const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}${endpoint}`;
  return proxyUpstream(req, res, {
    upstreamUrl,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: rest,
    key: GEMINI_API_KEY,
  });
});

/* ------------------------------------------------------------------ */
/* POST /api/groq                                                      */
/* Frontend sends the same shape it used to send to Groq (OpenAI-    */
/* compatible chat completions), minus the key: { model, messages,    */
/* stream, temperature, max_tokens, top_p }. The upstream response    */
/* (SSE while streaming, JSON otherwise) is passed straight through.  */
/* ------------------------------------------------------------------ */
const GROQ_MODEL_RE = /^[\w/.:-]{1,100}$/;

app.post('/api/groq', rateLimit, async (req, res) => {
  if (!GROQ_API_KEY) {
    const err = missingKeyError('Groq', 'GROQ_API_KEY');
    return res.status(err.status).json({ error: { message: err.message, code: err.code } });
  }
  const body = req.body;
  if (!isObject(body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const { model, messages } = body;
  if (typeof model !== 'string' || !GROQ_MODEL_RE.test(model)) {
    return res.status(400).json({ error: { message: 'Invalid Groq model.', code: 'bad_model' } });
  }
  if (!Array.isArray(messages)) {
    return res.status(400).json({ error: { message: 'messages must be an array.', code: 'bad_request' } });
  }
  return proxyUpstream(req, res, {
    upstreamUrl: 'https://api.groq.com/openai/v1/chat/completions',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_API_KEY}` },
    body,
    key: GROQ_API_KEY,
  });
});

/* ------------------------------------------------------------------ */
/* Frontend                                                            */
/* ------------------------------------------------------------------ */
app.use(express.static(path.join(__dirname, 'public')));

// Any other path serves the app (single-page app fallback).
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Last-resort error handler — never leaks a key or a stack trace.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: { message: 'Request is too large.', code: 'too_large' } });
  }
  // eslint-disable-next-line no-console
  console.error(err && err.message ? err.message : err);
  return res.status(500).json({ error: { message: 'Something went wrong on the server.', code: 'server_error' } });
});

// Exported so serverless adapters (api/index.js for Vercel) can reuse
// this app without starting a second listener.
module.exports = app;

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    // eslint-disable-next-line no-console
    console.log(`Roundtable running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    // eslint-disable-next-line no-console
    console.log(`Gemini key: ${GEMINI_API_KEY ? 'configured' : 'MISSING — set GEMINI_API_KEY'}`);
    // eslint-disable-next-line no-console
    console.log(`Groq key:   ${GROQ_API_KEY ? 'configured' : 'MISSING — set GROQ_API_KEY'}`);
  });
}
