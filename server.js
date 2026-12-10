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
