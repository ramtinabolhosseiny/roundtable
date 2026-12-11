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
/* Storage — Postgres when DATABASE_URL is set, files otherwise       */
/*                                                                     */
/* On Render's free plan the server filesystem is ephemeral, so a     */
/* redeploy wipes data/*.json — accounts (and their sessions) and     */
/* ideas disappear. With DATABASE_URL set (e.g. a Render Postgres    */
/* database), accounts, sessions and ideas live in Postgres instead   */
/* and survive deploys and restarts. Without DATABASE_URL the old     */
/* file behaviour is kept exactly as before, so local development     */
/* still works with no database at all.                                */
/*                                                                     */
/* ADMIN_EMAILS is a comma-separated list of emails (lowercased).     */
/* Any user whose email is in that list is an admin: is_admin is     */
/* set when they sign up and synced on log in / me, so an existing    */
/* account becomes an admin as soon as the env var is added.          */
/*                                                                     */
/* If DATABASE_URL is set but Postgres cannot be reached at startup, */
/* the server logs the error and exits non-zero — it never silently   */
/* falls back to files, because that fallback is exactly how          */
/* accounts would get lost again.                                      */
/* ------------------------------------------------------------------ */
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);
function isAdminEmail(email) {
  return ADMIN_EMAILS.has(String(email || '').trim().toLowerCase());
}

let pool = null;
if (DATABASE_URL) {
  const { Pool } = require('pg');
  // Render Postgres requires TLS; a local Postgres usually does not.
  // TLS is used when explicitly asked for, or when the host looks
  // like a Render database. The connection string itself is never
  // logged.
  let ssl = false;
  if (process.env.DATABASE_SSL === 'true' || process.env.PGSSLMODE === 'require') {
    ssl = { rejectUnauthorized: false };
  } else if (process.env.DATABASE_SSL !== 'false' && process.env.PGSSLMODE !== 'disable') {
    try {
      const dbUrl = new URL(DATABASE_URL);
      if (dbUrl.searchParams.get('sslmode') === 'require' || dbUrl.hostname.endsWith('render.com')) {
        ssl = { rejectUnauthorized: false };
      }
    } catch (e) { /* leave TLS off for an unparseable URL — connect will fail loudly */ }
  }
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  });
}
const useDb = !!pool;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      profile_picture TEXT DEFAULT '',
      is_admin BOOLEAN DEFAULT FALSE,
      banned BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Existing databases (created before banning existed) gain the
    -- column without losing any accounts.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS banned BOOLEAN DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ideas (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      author TEXT NOT NULL,
      owner_id TEXT NOT NULL DEFAULT '',
      owner_voter_id TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    -- Existing databases (created before idea editing existed) gain
    -- the owner columns without losing any ideas.
    ALTER TABLE ideas ADD COLUMN IF NOT EXISTS owner_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE ideas ADD COLUMN IF NOT EXISTS owner_voter_id TEXT NOT NULL DEFAULT '';
    CREATE TABLE IF NOT EXISTS idea_votes (
      idea_id TEXT NOT NULL,
      voter_id TEXT NOT NULL,
      vote INT NOT NULL,
      PRIMARY KEY (idea_id, voter_id)
    );
    CREATE TABLE IF NOT EXISTS idea_comments (
      id TEXT PRIMARY KEY,
      idea_id TEXT NOT NULL,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

// The one place that makes sure the tables exist. Startup (below)
// awaits it and exits if it fails; serverless use (api/index.js)
// awaits it on the first request that needs the database instead.
let dbReady = null;
function ensureDb() {
  if (!pool) return Promise.resolve();
  if (!dbReady) {
    dbReady = initDb().catch((err) => { dbReady = null; throw err; });
  }
  return dbReady;
}

// Express 4 does not catch rejected promises from async handlers,
// so every async route is wrapped in this and failures reach the
// error handler at the bottom instead of hanging the request.
function asyncHandler(fn) {
  return (req, res, next) => { Promise.resolve(fn(req, res, next)).catch(next); };
}

/* ---- Users ---- */
function rowToUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    passwordHash: row.password_hash,
    profilePicture: row.profile_picture || '',
    isAdmin: !!row.is_admin,
    banned: !!row.banned,
    createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
  };
}
async function findUserByEmail(email) {
  if (useDb) {
    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    return rowToUser(rows[0]);
  }
  return users.find((u) => u.email === email) || null;
}
async function findUserById(id) {
  if (useDb) {
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return rowToUser(rows[0]);
  }
  return users.find((u) => u.id === id) || null;
}
async function createUser(user) {
  if (useDb) {
    await pool.query(
      'INSERT INTO users (id, email, name, password_hash, profile_picture, is_admin, banned, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [user.id, user.email, user.name, user.passwordHash, user.profilePicture || '', !!user.isAdmin, !!user.banned, new Date(user.createdAt)],
    );
    return user;
  }
  users.push(user);
  // Awaited on purpose: the reply must only go out once the account
  // is actually on disk, or a restart in the next second could lose it.
  await saveUsers();
  return user;
}
async function updateUser(user) {
  if (useDb) {
    await pool.query(
      'UPDATE users SET name = $2, profile_picture = $3, is_admin = $4, banned = $5 WHERE id = $1',
      [user.id, user.name, user.profilePicture || '', !!user.isAdmin, !!user.banned],
    );
    return user;
  }
  await saveUsers();
  return user;
}
// Promote an account whose email is on the admin list, and keep the
// flag stored, so it survives the next login too.
async function syncAdmin(user) {
  if (!user) return user;
  if (isAdminEmail(user.email) && !user.isAdmin) {
    user.isAdmin = true;
    await updateUser(user);
  }
  return user;
}

/* ---- Sessions (also in Postgres when DATABASE_URL is set, so a   */
/* restart no longer logs everyone out) ---- */
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  if (useDb) {
    await pool.query(
      'INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)',
      [token, userId, new Date(Date.now() + SESSION_TTL_MS)],
    );
    return token;
  }
  return newSession(userId);
}
async function userForTokenAsync(token) {
  if (typeof token !== 'string' || !token) return null;
  if (useDb) {
    const { rows } = await pool.query(
      'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1 AND s.expires_at > now()',
      [token],
    );
    return rowToUser(rows[0]);
  }
  return userForToken(token);
}
async function deleteSession(token) {
  if (!token) return;
  if (useDb) {
    await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
    return;
  }
  sessions.delete(token);
}
// Log a user out everywhere at once — used when they are banned,
// so a ban takes effect immediately instead of at the next login.
async function deleteSessionsForUser(userId) {
  if (useDb) {
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    return;
  }
  for (const [token, sess] of sessions) {
    if (sess.userId === userId) sessions.delete(token);
  }
}
async function listUsers() {
  if (useDb) {
    const { rows } = await pool.query('SELECT * FROM users ORDER BY created_at ASC');
    return rows.map(rowToUser);
  }
  return users.slice();
}

/* ---- Ideas ---- */
async function listIdeas() {
  if (!useDb) return ideas;
  const { rows: ideaRows } = await pool.query('SELECT * FROM ideas');
  const { rows: voteRows } = await pool.query('SELECT * FROM idea_votes');
  const { rows: commentRows } = await pool.query('SELECT * FROM idea_comments ORDER BY created_at ASC');
  const votesByIdea = {};
  for (const v of voteRows) {
    (votesByIdea[v.idea_id] = votesByIdea[v.idea_id] || {})[v.voter_id] = v.vote;
  }
  const commentsByIdea = {};
  for (const c of commentRows) {
    (commentsByIdea[c.idea_id] = commentsByIdea[c.idea_id] || []).push({
      id: c.id, author: c.author, text: c.text, createdAt: new Date(c.created_at).getTime(),
    });
  }
  return ideaRows.map((r) => ({
    id: r.id,
    title: r.title,
    text: r.text,
    author: r.author,
    ownerId: r.owner_id || '',
    ownerVoterId: r.owner_voter_id || '',
    createdAt: new Date(r.created_at).getTime(),
    votes: votesByIdea[r.id] || {},
    comments: commentsByIdea[r.id] || [],
  }));
}
async function getIdea(id) {
  if (!useDb) return ideas.find((i) => i.id === id) || null;
  const all = await listIdeas();
  return all.find((i) => i.id === id) || null;
}
async function deleteIdea(id) {
  if (!useDb) {
    const ix = ideas.findIndex((i) => i.id === id);
    if (ix >= 0) ideas.splice(ix, 1);
    await saveIdeas();
    return;
  }
  await pool.query('DELETE FROM idea_votes WHERE idea_id = $1', [id]);
  await pool.query('DELETE FROM idea_comments WHERE idea_id = $1', [id]);
  await pool.query('DELETE FROM ideas WHERE id = $1', [id]);
}
async function insertIdea(idea) {
  if (!useDb) {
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
    await saveIdeas();
    return idea;
  }
  await pool.query(
    'INSERT INTO ideas (id, title, text, author, owner_id, owner_voter_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [idea.id, idea.title, idea.text, idea.author, idea.ownerId || '', idea.ownerVoterId || '', new Date(idea.createdAt)],
  );
  const all = await listIdeas();
  while (all.length > IDEAS_MAX) {
    let worst = 0;
    for (let i = 1; i < all.length; i += 1) {
      if (ideaScore(all[i]) < ideaScore(all[worst])
        || (ideaScore(all[i]) === ideaScore(all[worst]) && all[i].createdAt < all[worst].createdAt)) {
        worst = i;
      }
    }
    await deleteIdea(all[worst].id);
    all.splice(worst, 1);
  }
  return idea;
}
async function setVote(ideaId, voterId, vote) {
  // vote is 1 / -1 to store, or 0 to remove the vote.
  if (!useDb) return;
  if (vote === 0) {
    await pool.query('DELETE FROM idea_votes WHERE idea_id = $1 AND voter_id = $2', [ideaId, voterId]);
  } else {
    await pool.query(
      'INSERT INTO idea_votes (idea_id, voter_id, vote) VALUES ($1, $2, $3) ON CONFLICT (idea_id, voter_id) DO UPDATE SET vote = EXCLUDED.vote',
      [ideaId, voterId, vote],
    );
  }
}
async function insertComment(ideaId, comment) {
  if (!useDb) {
    const idea = ideas.find((i) => i.id === ideaId);
    if (idea) {
      idea.comments = idea.comments || [];
      idea.comments.push(comment);
      await saveIdeas();
    }
    return comment;
  }
  await pool.query(
    'INSERT INTO idea_comments (id, idea_id, author, text, created_at) VALUES ($1, $2, $3, $4, $5)',
    [comment.id, ideaId, comment.author, comment.text, new Date(comment.createdAt)],
  );
  return comment;
}

/* ------------------------------------------------------------------ */
/* Ideas feed — a shared, Reddit-style board that replaces the old   */
/* mailto Feedback. Ideas live on the server so every visitor sees   */
/* the same feed. Stored in Postgres when DATABASE_URL is set, else   */
/* in memory and persisted to data/ideas.json (the data/ folder is   */
/* git-ignored — ideas are user content, not code). Request bodies    */
/* are never logged.                                                  */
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

/* Who may edit or delete an idea: the person who made it (their
   logged-in account, or their browser's voter id for a guest), or
   an admin. Ideas made before ownership was recorded have no owner
   at all — only an admin may change those. Owner ids are NEVER
   sent to the client; only the canEdit / canDelete flags are. */
function canManageIdea(idea, user, voterId) {
  if (user && user.isAdmin) return true;
  if (user && idea.ownerId && user.id === idea.ownerId) return true;
  if (voterId && idea.ownerVoterId && voterId === idea.ownerVoterId) return true;
  return false;
}

function publicIdea(idea, voterId, user) {
  const { likes, dislikes } = ideaCounts(idea);
  const can = canManageIdea(idea, user || null, voterId || '');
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
    canEdit: can,
    canDelete: can,
    comments: (idea.comments || []).map((c) => ({ id: c.id, author: c.author, text: c.text, createdAt: c.createdAt })),
  };
}

async function updateIdea(id, title, text) {
  if (!useDb) {
    const idea = ideas.find((i) => i.id === id);
    if (!idea) return null;
    idea.title = title;
    idea.text = text;
    await saveIdeas();
    return idea;
  }
  await pool.query('UPDATE ideas SET title = $2, text = $3 WHERE id = $1', [id, title, text]);
  return getIdea(id);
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

// Ideas are open to guests, so this only applies when a request
// carries a signed-in user's token: a banned account cannot post,
// vote or comment, even though guests still can.
async function rejectBannedToken(req, res) {
  const token = bearerToken(req);
  if (!token) return false;
  const user = await userForTokenAsync(token);
  if (user && user.banned) {
    res.status(403).json({ error: { message: 'This account has been banned.', code: 'account_banned' } });
    return true;
  }
  return false;
}

app.get('/api/ideas', rateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
  const voterId = typeof req.query.voterId === 'string' ? req.query.voterId.slice(0, 100) : '';
  const sort = req.query.sort === 'new' ? 'new' : 'top';
  const caller = await userForTokenAsync(bearerToken(req));
  const list = (await listIdeas()).map((i) => publicIdea(i, voterId, caller));
  list.sort((a, b) => (sort === 'new' ? b.createdAt - a.createdAt : (b.score - a.score) || (b.createdAt - a.createdAt)));
  return res.json({ ideas: list });
}));

app.post('/api/ideas', rateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
  if (await rejectBannedToken(req, res)) return;
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  const author = cleanStr(req.body.author, 60) || 'Someone';
  if (!title || !text || title.length > 120 || text.length > 2000) {
    return res.status(400).json({ error: { message: 'An idea needs a title (1–120 chars) and text (1–2000 chars).', code: 'bad_request' } });
  }
  // Record who made it, so only they (or an admin) can edit/delete
  // it later: the logged-in account when signed in, otherwise the
  // browser's voter id for a guest.
  const creator = await userForTokenAsync(bearerToken(req));
  const voterId = cleanStr(req.body.voterId, 100);
  const idea = {
    id: newIdeaId(), title, text, author, createdAt: Date.now(), votes: {}, comments: [],
    ownerId: creator ? creator.id : '', ownerVoterId: creator ? '' : voterId,
  };
  await insertIdea(idea);
  return res.status(201).json({ idea: publicIdea(idea, voterId, creator) });
}));

/* Edit / delete an idea — only its owner (account or voter id) or
   an admin. Banned accounts cannot edit or delete either. */
app.patch('/api/ideas/:id', rateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
  if (await rejectBannedToken(req, res)) return;
  const idea = await getIdea(req.params.id);
  if (!idea) {
    return res.status(404).json({ error: { message: 'Idea not found.', code: 'not_found' } });
  }
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!title || !text || title.length > 120 || text.length > 2000) {
    return res.status(400).json({ error: { message: 'An idea needs a title (1–120 chars) and text (1–2000 chars).', code: 'bad_request' } });
  }
  const caller = await userForTokenAsync(bearerToken(req));
  const voterId = cleanStr(req.body.voterId, 100);
  if (!canManageIdea(idea, caller, voterId)) {
    return res.status(403).json({ error: { message: 'Only the person who posted this idea (or an admin) can edit it.', code: 'not_owner' } });
  }
  const updated = await updateIdea(idea.id, title, text);
  return res.json({ idea: publicIdea(updated, voterId, caller) });
}));

app.delete('/api/ideas/:id', rateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
  if (await rejectBannedToken(req, res)) return;
  const idea = await getIdea(req.params.id);
  if (!idea) {
    return res.status(404).json({ error: { message: 'Idea not found.', code: 'not_found' } });
  }
  const voterId = cleanStr(isObject(req.body) ? req.body.voterId : req.query.voterId, 100);
  const caller = await userForTokenAsync(bearerToken(req));
  if (!canManageIdea(idea, caller, voterId)) {
    return res.status(403).json({ error: { message: 'Only the person who posted this idea (or an admin) can delete it.', code: 'not_owner' } });
  }
  await deleteIdea(idea.id);
  return res.json({ ok: true });
}));

app.post('/api/ideas/:id/vote', rateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
  if (await rejectBannedToken(req, res)) return;
  const idea = await getIdea(req.params.id);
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
  // Voting the same way again removes the vote; the opposite switches it.
  const current = (idea.votes || {})[voterId] || 0;
  const next = (vote === 0 || current === vote) ? 0 : vote;
  if (useDb) {
    await setVote(idea.id, voterId, next);
  } else {
    idea.votes = idea.votes || {};
    if (next === 0) delete idea.votes[voterId];
    else idea.votes[voterId] = next;
    await saveIdeas();
  }
  const updated = await getIdea(idea.id);
  const { likes, dislikes } = ideaCounts(updated);
  return res.json({ id: updated.id, likes, dislikes, score: likes - dislikes, myVote: (updated.votes || {})[voterId] || 0 });
}));

app.post('/api/ideas/:id/comments', rateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
  if (await rejectBannedToken(req, res)) return;
  const idea = await getIdea(req.params.id);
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
  await insertComment(idea.id, comment);
  return res.status(201).json({ comment });
}));

/* ------------------------------------------------------------------ */
/* Accounts — email + password sign up / log in                       */
/*                                                                     */
/* Users live on the server so a name and profile picture follow a    */
/* person across devices. Stored in Postgres when DATABASE_URL is     */
/* set — accounts and sessions then survive deploys and restarts —    */
/* otherwise in memory and persisted to data/users.json (same         */
/* pattern as ideas; data/ is git-ignored). Passwords are hashed     */
/* with Node's built-in scrypt (random salt per user) and are NEVER   */
/* stored, logged, or returned. Sessions are random tokens stored     */
/* server-side, valid 30 days. Guests can still use the whole site    */
/* without an account — login is optional.                            */
/*                                                                     */
/* Admins: any account whose email is in ADMIN_EMAILS (comma-         */
/* separated env var) has isAdmin true — set at sign up and synced    */
/* on log in / me. The frontend shows an "Admin" badge for them.      */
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
  return { id: u.id, email: u.email, name: u.name, profilePicture: u.profilePicture || '', isAdmin: !!u.isAdmin, banned: !!u.banned, createdAt: u.createdAt };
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

app.post('/api/auth/signup', authRateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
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
  if (await findUserByEmail(email)) {
    return res.status(409).json({ error: { message: 'An account with that email already exists — try logging in.', code: 'email_taken' } });
  }
  const user = { id: newUserId(), email, name, passwordHash: hashPassword(password), profilePicture: '', isAdmin: isAdminEmail(email), banned: false, createdAt: Date.now() };
  await createUser(user);
  const token = await createSession(user.id);
  return res.status(201).json({ token, user: publicUser(user) });
}));

app.post('/api/auth/login', authRateLimit, asyncHandler(async (req, res) => {
  await ensureDb();
  if (!isObject(req.body)) {
    return res.status(400).json({ error: { message: 'Request body must be a JSON object.', code: 'bad_request' } });
  }
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = await findUserByEmail(email);
  // Generic message on purpose — never say whether the email or the
  // password was the wrong one.
  if (!user || !checkPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: { message: 'Wrong email or password — try again.', code: 'bad_login' } });
  }
  if (user.banned) {
    return res.status(403).json({ error: { message: 'This account has been banned.', code: 'account_banned' } });
  }
  await syncAdmin(user);
  const token = await createSession(user.id);
  return res.json({ token, user: publicUser(user) });
}));

app.post('/api/auth/logout', asyncHandler(async (req, res) => {
  await ensureDb();
  const token = bearerToken(req) || (isObject(req.body) && typeof req.body.token === 'string' ? req.body.token : '');
  if (token) await deleteSession(token);
  return res.json({ ok: true });
}));

app.get('/api/auth/me', asyncHandler(async (req, res) => {
  await ensureDb();
  const user = await userForTokenAsync(bearerToken(req));
  if (!user) {
    return res.status(401).json({ error: { message: 'Not signed in.', code: 'not_signed_in' } });
  }
  if (user.banned) {
    return res.status(403).json({ error: { message: 'This account has been banned.', code: 'account_banned' } });
  }
  await syncAdmin(user);
  return res.json({ user: publicUser(user) });
}));

app.post('/api/auth/profile', asyncHandler(async (req, res) => {
  await ensureDb();
  const user = await userForTokenAsync(bearerToken(req));
  if (!user) {
    return res.status(401).json({ error: { message: 'Not signed in.', code: 'not_signed_in' } });
  }
  if (user.banned) {
    return res.status(403).json({ error: { message: 'This account has been banned.', code: 'account_banned' } });
  }
  await syncAdmin(user);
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
  await updateUser(user);
  return res.json({ user: publicUser(user) });
}));

/* ------------------------------------------------------------------ */
/* Admin — manage accounts (ban / unban)                              */
/*                                                                     */
/* Admin-only: every route here checks the Bearer token and requires  */
/* isAdmin. Banning logs the person out immediately (all their        */
/* sessions are deleted) and they can no longer log in. An admin      */
/* can never ban themselves or another admin. Password hashes are     */
/* never returned.                                                     */
/* ------------------------------------------------------------------ */
async function requireAdmin(req, res) {
  const user = await userForTokenAsync(bearerToken(req));
  if (!user) {
    res.status(401).json({ error: { message: 'Not signed in.', code: 'not_signed_in' } });
    return null;
  }
  if (user.banned) {
    res.status(403).json({ error: { message: 'This account has been banned.', code: 'account_banned' } });
    return null;
  }
  if (!user.isAdmin) {
    res.status(403).json({ error: { message: 'Admins only.', code: 'not_admin' } });
    return null;
  }
  return user;
}

app.get('/api/admin/users', asyncHandler(async (req, res) => {
  await ensureDb();
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const all = await listUsers();
  return res.json({ users: all.map(publicUser) });
}));

app.post('/api/admin/users/:id/ban', asyncHandler(async (req, res) => {
  await ensureDb();
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  if (!isObject(req.body) || typeof req.body.banned !== 'boolean') {
    return res.status(400).json({ error: { message: 'Send { banned: true } or { banned: false }.', code: 'bad_request' } });
  }
  const target = await findUserById(req.params.id);
  if (!target) {
    return res.status(404).json({ error: { message: 'Account not found.', code: 'not_found' } });
  }
  if (target.id === admin.id) {
    return res.status(400).json({ error: { message: 'You cannot ban your own account.', code: 'cannot_ban_self' } });
  }
  if (target.isAdmin) {
    return res.status(400).json({ error: { message: 'Admin accounts cannot be banned.', code: 'cannot_ban_admin' } });
  }
  target.banned = req.body.banned;
  await updateUser(target);
  if (target.banned) {
    // Banning logs them out everywhere, right now.
    await deleteSessionsForUser(target.id);
  }
  return res.json({ user: publicUser(target) });
}));

/* Admin backup: a downloadable copy of every account and idea, so
   nothing is ever lost for good — e.g. if the free database expires.
   Backup only; there is no restore endpoint. Password hashes,
   session tokens and voterIds are NEVER included. */
app.get('/api/admin/backup', asyncHandler(async (req, res) => {
  await ensureDb();
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const allUsers = await listUsers();
  const allIdeas = await listIdeas();
  const backup = {
    exportedAt: new Date().toISOString(),
    users: allUsers.map(publicUser),
    ideas: allIdeas.map((idea) => {
      const { likes, dislikes } = ideaCounts(idea);
      return {
        id: idea.id,
        title: idea.title,
        text: idea.text,
        author: idea.author,
        createdAt: idea.createdAt,
        likes,
        dislikes,
        comments: (idea.comments || []).map((c) => ({ id: c.id, author: c.author, text: c.text, createdAt: c.createdAt })),
      };
    }),
  };
  const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="roundtable-backup-${date}.json"`);
  return res.send(JSON.stringify(backup, null, 2));
}));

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
  (async () => {
    if (pool) {
      try {
        await ensureDb();
        // eslint-disable-next-line no-console
        console.log('Database: Postgres connected, tables ready — accounts and ideas will survive deploys.');
      } catch (err) {
        // Never silently fall back to files here: that is exactly how
        // accounts would get lost again after a deploy.
        // eslint-disable-next-line no-console
        console.error('Database unavailable — cannot start with DATABASE_URL set:', err && err.message ? err.message : err);
        process.exit(1);
      }
    } else {
      // eslint-disable-next-line no-console
      console.log('Database: no DATABASE_URL — using local files (data/*.json). Accounts and ideas will NOT survive a redeploy.');
    }
    app.listen(PORT, HOST, () => {
      // eslint-disable-next-line no-console
      console.log(`Roundtable running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
      // eslint-disable-next-line no-console
      console.log(`Gemini key: ${GEMINI_API_KEY ? 'configured' : 'MISSING — set GEMINI_API_KEY'}`);
      // eslint-disable-next-line no-console
      console.log(`Groq key:   ${GROQ_API_KEY ? 'configured' : 'MISSING — set GROQ_API_KEY'}`);
    });
  })();
}
