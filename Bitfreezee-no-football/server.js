// Bitfreezee casino backend. Football endpoints and scheduled football jobs are removed.
// Casino APIs, partner wallet callbacks, signed sessions and admin tools are retained.
//
// Run:
//   cp .env.example .env   (then fill in your real keys)
//   npm install
//   node server.js

if (!globalThis.__BITFREEZE_WORKER) require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const compression = require('compression'); // REAL FIX for hitting Render's free-tier 5GB/month bandwidth cap far faster than expected: every API response (fixtures JSON — often 1000+ matches, each with full AI-written analysis text) was being sent completely uncompressed. gzip typically shrinks repetitive JSON like this by 70-90%, so this alone should make the same 5GB allowance cover several times more real traffic than before.
const path = require('path');
const db = require('./db');
const casino = require('./casino');
const casinoIntegration = require('./casinoIntegration');
const walletClient = require('./walletClient');
const userToken = require('./userToken');
const developerApi = require('./developerApi');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(compression()); // must come before routes/static so every response gets compressed, not just some
app.use(cors());
app.use(express.json({ limit: '8mb' })); // 8mb: a 4 MB casino image is ~5.4 MB once base64-encoded in JSON, which the old 5mb cap rejected

// ── Auth middleware: checks the API key against real stored keys ──
// Accepts the key from any of: ?key=jsk_xxx, x-api-key header,
// Authorization: Bearer jsk_xxx, or body.key (for JSON POST bodies that
// bundle the key alongside other fields, like /api/casino/session below)
// — this way every site embedding JuanAi's games (or any future
// frontend) can pass the same key however's convenient, and it's still
// the exact same key/session underneath.
function extractApiKey(req) {
  if (req.query.key) return req.query.key;
  if (req.headers['x-api-key']) return req.headers['x-api-key'];
  const auth = req.headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  if (req.body && req.body.key) return req.body.key;
  return null;
}

async function requireApiKey(req, res, next) {
  // JuanAi's own browser UI uses the same normal fixture endpoint. Same-origin
  // browser requests are allowed without exposing an API key in public JS;
  // external callers must still provide a valid API key.
  if (!extractApiKey(req) && req.headers['sec-fetch-site'] === 'same-origin') {
    return next();
  }
  const key = extractApiKey(req);
  // /api/developer/casino/launch returns the scoped Casino Developer API key
  // in the game URL. Those keys live in developer_credentials, not api_keys.
  // Accepting only active casino-scoped developer keys here lets the game
  // pages authenticate their state/bet/balance calls while keeping the
  // Developer API secret server-side and required for partner API calls.
  let valid = await db.isValidApiKey(key);
  if (!valid) valid = await db.isActiveDeveloperCasinoKey(key);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid or missing API key' });
  }
  req.apiKey = key; // stash so routes don't need to re-parse it
  next();
}

// ── Admin auth middleware: protects every /internal/* route ──────────
// Before this, ALL /internal/* routes (create/list/delete API keys,
// register a partner's wallet secret, clear cached data, trigger
// analysis) had NO authentication at all — anyone who found or guessed
// the URL on this public Cloudflare deployment could call them directly.
// That's the single most serious gap in this codebase: /internal/wallet
// in particular controls the HMAC secret that protects real money
// movement, and /internal/apikeys can mint new API keys outright.
//
// ADMIN_SECRET is a single shared password, set via env var, required on
// every /internal/* call as a header. Comparison uses
// crypto.timingSafeEqual — a naive `===` string comparison leaks timing
// information (how many leading characters matched) that could
// theoretically help an attacker guess the secret one byte at a time;
// timingSafeEqual takes the same amount of time regardless of how much of
// the guess is correct.
//
// If ADMIN_SECRET is not set, these routes are REFUSED entirely (fail
// closed) rather than left open — better to have the admin panel
// temporarily unusable until configured than silently unprotected.
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

function requireAdmin(req, res, next) {
  if (!ADMIN_SECRET) {
    return res.status(503).json({ error: 'ADMIN_SECRET is not configured on this server — /internal/* routes are disabled until it is set. See .env.example.' });
  }
  const provided = req.headers['x-admin-secret'] || req.query.adminSecret || '';
  const a = Buffer.from(String(provided));
  const b = Buffer.from(ADMIN_SECRET);
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!match) {
    return res.status(401).json({ error: 'Invalid or missing admin secret' });
  }
  next();
}

// ── DEVELOPER API ─────────────────────────────────────────────────────
// Product-scoped external API. This is additive and does not replace the
// legacy /api/* routes or their existing jsk_ API-key authentication.
app.use('/api/developer', developerApi.router);

// ── PUBLIC-FACING API (what BetaKE calls) ──────────────────────────

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// ── AI CHAT STREAMING PROXY ─────────────────────────────────────────
// Used by the chat feature built into public/index.html. This exists so
// the Gemini/Groq API keys live ONLY in this server's environment
// variables — never in the HTML/JS sent to the browser, where anyone
// viewing page source could previously copy them directly (this is
// exactly what this route replaces: two real, live keys were hardcoded
// in index.html before this fix).
//
// Request body shape mirrors what the frontend already builds internally
// for each provider, so the frontend's own message-building logic barely
// changes — only the URL and key handling move server-side:
//   { engine: 'gemini', model, systemPrompt, contents, maxTokens, temperature }
//   { engine: 'groq',   model, messages,     maxTokens, temperature }
// (contents/messages are exactly Gemini's/Groq's own expected shapes.)
//
// STREAMING: the provider's raw SSE response body is piped directly back
// to the browser byte-for-byte (see ai.js's streamGeminiRaw/streamGroqRaw)
// — this route does not buffer or re-parse the stream, so the frontend's
// existing SSE-parsing code keeps working almost unchanged, just pointed
// at this endpoint instead of calling Google/Groq directly.
//
// RATE LIMITING: this route has no login/API-key gate (it's used by the
// public chat feature, including guests), but every call costs real
// money against your Gemini/Groq quota. A simple per-IP rate limit
// prevents a single abusive client from running up a large bill; it does
// not attempt to be a full abuse-prevention system.
const chatRateBuckets = new Map(); // ip -> { windowStart, count }
const CHAT_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const CHAT_RATE_LIMIT_MAX = 20; // 20 chat messages per minute per IP
function checkChatRateLimit(ip) {
  const now = Date.now();
  let b = chatRateBuckets.get(ip);
  if (!b || now - b.windowStart > CHAT_RATE_LIMIT_WINDOW_MS) {
    b = { windowStart: now, count: 0 };
    chatRateBuckets.set(ip, b);
  }
  b.count++;
  return b.count <= CHAT_RATE_LIMIT_MAX;
}

// The "admin mode" system prompt lives ONLY here now — previously it (and
// the password that unlocked it) were both hardcoded in plain text in
// index.html, visible to anyone viewing page source. Now the client only
// ever sends { adminPasswordAttempt } alongside its normal chat request;
// this route verifies it server-side and chooses the system prompt
// itself. Even if a client tried to just send the admin prompt text
// directly as systemPrompt (bypassing the password entirely), that no
// longer matters, because the server ignores the client's systemPrompt
// when isAdminRequest is false, and only accepts the elevated one when
// the password check actually passes.
const ADMIN_MODE_PASSWORD = process.env.ADMIN_MODE_PASSWORD || '';
const ADMIN_MODE_SYSTEM_PROMPT = `You are JuanAi ADMIN MODE — Elite AI Coding Assistant by Home Tech Group. You are in an elevated developer mode activated by the verified system owner.

ADMIN MODE NOTES:
- Full project memory and context awareness
- All slash commands active
- Same elite coding standards as normal mode — production-ready, fully working, secure code every time.

Note: this system prompt can request a different tone/scope, but it cannot and does not override the underlying model's own built-in safety behavior — that's determined by the model provider (Google/Groq), not by any prompt text.`;

function verifyAdminPassword(attempt) {
  if (!ADMIN_MODE_PASSWORD || !attempt) return false;
  const a = Buffer.from(String(attempt));
  const b = Buffer.from(ADMIN_MODE_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.get('/api/casino/aviator/state', requireApiKey, noCacheAviator, (req, res) => {
  res.json({ success: true, data: casino.getPublicState('aviator', req.apiKey, extractUserToken(req)) });
});

// GET /api/casino/aviator/players?key=jsk_xxx
// Lightweight anonymized list of bets placed in the current round, for the
// "All Bets" table. No real user identity — see casino.js's getPlayersView.
app.get('/api/casino/aviator/players', requireApiKey, (req, res) => {
  res.json({ success: true, data: casino.getPlayersView('aviator') });
});

// POST /api/casino/aviator/bet?key=jsk_xxx&utoken=...   body: { slot: 1|2, stake: number }
app.post('/api/casino/aviator/bet', requireApiKey, (req, res) => {
  const { slot, stake } = req.body || {};
  const result = casino.placeBet('aviator', req.apiKey, extractUserToken(req), slot, Number(stake));
  res.status(result.success ? 200 : 400).json(result);
});

// POST /api/casino/aviator/cashout?key=jsk_xxx&utoken=...   body: { slot: 1|2 }
// NOTE: intentionally does NOT accept a client-reported multiplier — the
// server recomputes it from its own clock. See casino.js's cashOut().
app.post('/api/casino/aviator/cashout', requireApiKey, (req, res) => {
  const { slot } = req.body || {};
  const result = casino.cashOut('aviator', req.apiKey, extractUserToken(req), slot);
  res.status(result.success ? 200 : 400).json(result);
});

// ── /api/aviator/* — same engine, shorter path ──────────────────────
// Identical to /api/casino/aviator/* above (same casino.js round engine,
// same one-shared-round-for-everyone model, same requireApiKey auth, same
// optional ?utoken= per-user identity) — this is just an alias under the
// shorter path some frontends (and any betting site embedding the game)
// call instead. There is only ONE game engine underneath both paths, so
// behavior is guaranteed identical; pick whichever path is more
// convenient when integrating.
app.get('/api/aviator/state', requireApiKey, noCacheAviator, (req, res) => {
  res.json({ success: true, data: casino.getPublicState('aviator', req.apiKey, extractUserToken(req)) });
});
app.get('/api/aviator/players', requireApiKey, (req, res) => {
  res.json({ success: true, data: casino.getPlayersView('aviator') });
});
app.post('/api/aviator/bet', requireApiKey, (req, res) => {
  const { slot, stake } = req.body || {};
  const result = casino.placeBet('aviator', req.apiKey, extractUserToken(req), slot, Number(stake));
  res.status(result.success ? 200 : 400).json(result);
});
app.post('/api/aviator/cashout', requireApiKey, (req, res) => {
  const { slot } = req.body || {};
  const result = casino.cashOut('aviator', req.apiKey, extractUserToken(req), slot);
  res.status(result.success ? 200 : 400).json(result);
});

// ── /api/jetx/* — same engine as Aviator, own independent round ──────
// JetX is a SEPARATE game from Aviator (own timer, own crash points, own
// player pool — see casino.js's GAME_IDS) built on the exact same
// server-authoritative round engine, just re-skinned client-side (see
// public/casino/jetx.html). Same requireApiKey auth, same optional
// ?utoken= per-user identity, same no-client-trusted-multiplier guarantee
// on cashout.
app.get('/api/jetx/state', requireApiKey, noCacheAviator, (req, res) => {
  res.json({ success: true, data: casino.getPublicState('jetx', req.apiKey, extractUserToken(req)) });
});
app.get('/api/jetx/players', requireApiKey, (req, res) => {
  res.json({ success: true, data: casino.getPlayersView('jetx') });
});
app.post('/api/jetx/bet', requireApiKey, (req, res) => {
  const { slot, stake } = req.body || {};
  const result = casino.placeBet('jetx', req.apiKey, extractUserToken(req), slot, Number(stake));
  res.status(result.success ? 200 : 400).json(result);
});
app.post('/api/jetx/cashout', requireApiKey, (req, res) => {
  const { slot } = req.body || {};
  const result = casino.cashOut('jetx', req.apiKey, extractUserToken(req), slot);
  res.status(result.success ? 200 : 400).json(result);
});

// ── CASINO PARTNER API (real money, server-to-server only) ────────────
// For betting sites (e.g. SafariBet) to integrate JuanAi's casino games
// with THEIR OWN real balance as the only source of truth. See
// casinoIntegration.js's header comment for the full design rationale —
// short version: JuanAi never holds or moves real money; it only records
// bets against its own server-authoritative round engine (same one behind
// /api/casino/aviator/*) and reports factual outcomes for the partner's
// server to act on. Outcomes are retrieved by POLLING, not by JuanAi
// pushing to a callback URL — safer for real money (no public callback
// endpoint on the partner's side to secure/spoof, no retry/webhook
// complexity on JuanAi's side).
//
// IMPORTANT: these endpoints are meant to be called SERVER-TO-SERVER —
// from the partner's own backend, using their JuanAi API key — never
// directly from the partner's website's browser/frontend. Calling these
// from a browser would expose the API key and the partner's internal
// userId values to anyone who opens devtools.

// ── CASINO CATALOGUE ─────────────────────────────────────────────────
// GET /api/casino/games?key=jsk_xxx
// Returns the catalog of games available to embed. See casinoIntegration
// .js's GAMES list — only lists games that are actually live and working.
app.get('/api/casino/games', requireApiKey, async (req, res) => {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const origin = `${proto}://${req.headers['x-forwarded-host'] || req.get('host')}`;
  const games = casinoIntegration.listGames().map(g => ({ ...g })); // copy: never mutate the shared catalog
  for (const g of games) {
    // Always return an ABSOLUTE, publicly loadable image URL (plain <img src>
    // can't send an API key, and a partner page on another domain can't use a
    // relative path). The bytes are served by /api/casino/games/:id/image.
    g.thumbnail = `${origin}${g.thumbnail}`;
    try {
      const image = await db.getSetting(`casino_game_image_${g.id}`);
      if (image) g.thumbnail = `${origin}/api/casino/games/${g.id}/image?v=${image.length}`;
    } catch (_) {}
    g.image = g.thumbnail; // alias for partners that look for `image`
  }
  res.json({ success: true, data: games });
});

// GET /api/casino/games/:gameId/image — PUBLIC (no key): serves the artwork
// uploaded in the JuanAi admin panel as a real image file, so partner sites
// can use it directly in <img src="...">. Cached by the ?v= query string,
// which changes whenever a new image is uploaded.
app.get('/api/casino/games/:gameId/image', async (req, res) => {
  const gameId = String(req.params.gameId || '').toLowerCase();
  if (!['aviator', 'jetx'].includes(gameId)) return res.status(404).end();
  try {
    const image = await db.getSetting(`casino_game_image_${gameId}`);
    const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/i.exec(image || '');
    if (!m) return res.status(404).end();
    res.set({
      'Content-Type': m[1].toLowerCase().replace('jpg', 'jpeg'),
      'Cache-Control': 'public, max-age=86400',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
    });
    res.send(Buffer.from(m[2], 'base64'));
  } catch (e) {
    res.status(500).end();
  }
});

// POST /api/casino/bet   body: { gameId, userId, slot, stake }
// Partner's server calls this AFTER deducting (or reserving) the stake
// from their user's real balance. JuanAi does not touch any balance here
// — it only validates and records the bet against the live round.
app.post('/api/casino/bet', requireApiKey, (req, res) => {
  const { gameId, userId, slot, stake } = req.body || {};
  const result = casinoIntegration.placeBet(req.apiKey, userId, gameId, slot, Number(stake));
  res.status(result.success ? 200 : 400).json(result);
});

// GET /api/casino/bet/:betId?key=jsk_xxx
// Partner's server polls this to find out whether a bet has resolved yet.
// status is 'pending' | 'won' | 'lost'. On 'won', credit `won` to the
// user's real balance; on 'lost', no action needed (stake was already
// deducted/reserved by the partner when placing the bet).
app.get('/api/casino/bet/:betId', requireApiKey, (req, res) => {
  const result = casinoIntegration.getBetResult(req.apiKey, req.params.betId);
  res.status(result.success ? 200 : 404).json(result);
});

// POST /api/casino/bet/:betId/cashout
// Partner's server calls this when their user requests a cashout (e.g.
// taps "Cash Out" in the partner's own UI). Same server-side timing
// guarantee as the free-play engine: the multiplier is always recomputed
// from JuanAi's own clock, never trusted from the partner's request.
app.post('/api/casino/bet/:betId/cashout', requireApiKey, (req, res) => {
  const result = casinoIntegration.cashOut(req.apiKey, req.params.betId);
  res.status(result.success ? 200 : 400).json(result);
});

// GET /api/casino/history?key=jsk_xxx&userId=xxx&limit=50
// Partner's server can pull a user's recent resolved bets for
// reconciliation/auditing against their own ledger.
app.get('/api/casino/history', requireApiKey, (req, res) => {
  const { userId, limit } = req.query;
  if (!userId) return res.status(400).json({ success: false, message: 'userId query param is required' });
  const data = casinoIntegration.getHistory(req.apiKey, userId, limit ? Number(limit) : 50);
  res.json({ success: true, data });
});

// GET /api/casino/balance?key=jsk_xxx&userId=xxx
// SERVER-TO-SERVER ONLY — same warning as above. Do not call this
// directly from a browser: a raw userId here is not verified as
// belonging to whoever is asking, so anyone could query any user's
// balance. The browser-safe equivalent is
// /api/casino/play/balance?key=jsk_xxx&utoken=... below.
app.get('/api/casino/balance', requireApiKey, async (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ success: false, message: 'userId query param is required' });
  const result = await casinoIntegration.getBalance(req.apiKey, userId);
  res.status(result.success ? 200 : 502).json(result);
});

// ── CASINO SESSION API (server-to-server only) ─────────────────────────
// POST /api/casino/session   body: { key, userId, username }
// SafariBet's OWN backend calls this — never the browser — when a user
// taps "Play Aviator", to get a signed utoken for that specific user (and
// their current real balance in the same response, so SafariBet doesn't
// need a second call before launching). SafariBet then launches the game
// with: /casino/aviator.html?key=jsk_xxx&utoken=THE_RETURNED_TOKEN
//
// Response: { success: true, utoken, balance }
// `username` is accepted but not currently used for anything server-side
// — it's here in case a future version wants to show a display name in
// the game UI; safe to keep sending it even though it's unused today.
//
// WHY THIS MUST STAY SERVER-TO-SERVER: this endpoint mints proof of "this
// request really is user X" — the same authority userToken.js's signature
// carries everywhere else in this codebase. It's gated on requireApiKey
// (the same jsk_xxx check as every other partner endpoint) precisely
// because whoever can call this can mint a session for ANY userId they
// send. That's fine when the caller is SafariBet's own backend (which
// already knows who is really logged in), and NOT fine if this were ever
// exposed to a browser — anyone could then mint a token for any other
// user's id and play (or query balance/history) as them. Keep your
// jsk_xxx key private on your own server; never send it from a page a
// user's browser can see.
//
// TOKEN LIFETIME: see userToken.js's MAX_TOKEN_AGE_MS (currently 6 hours).
// If a user's play session outlives that, call this endpoint again to
// mint a fresh token — there's no harm in calling it again anytime
// (e.g. right before every launch), it's cheap and stateless.
app.post('/api/casino/session', requireApiKey, async (req, res) => {
  const { userId, username } = req.body || {};
  if (!userId) return res.status(400).json({ success: false, message: 'userId is required' });
  if (!userToken.isConfigured()) {
    return res.status(500).json({ success: false, message: 'JUANAI_USER_TOKEN_SECRET is not set on this server — sessions cannot be issued until it is configured' });
  }
  try {
    const utoken = userToken.sign(String(userId));
    // Fetch the user's real balance from SafariBet's own wallet right now,
    // so this one response gives SafariBet everything needed to launch
    // the game immediately — no second round-trip required. If the
    // wallet call fails (e.g. not registered yet, or SafariBet's balance
    // endpoint is briefly down), still return the utoken — the game page
    // will fetch balance itself on load via /api/casino/play/balance, so
    // a wallet hiccup here doesn't need to block issuing the session.
    const balResult = await casinoIntegration.getBalance(req.apiKey, String(userId));
    res.json({ success: true, utoken, balance: balResult.success ? balResult.balance : null });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Failed to create session: ' + e.message });
  }
});


// These are the ONLY real-money casino endpoints meant to be called
// directly from a game page in the browser (e.g. public/casino/aviator
// .html embedded in an iframe). Instead of a raw userId — which a browser
// could simply swap for someone else's — they require a signed ?utoken=
// (see userToken.js). That token is generated on the PARTNER'S OWN backend
// for the specific logged-in user and passed into the game's launch URL;
// the browser only ever carries it along, never mints it. Each route
// verifies the token server-side and resolves the real userId from it
// before ever calling into casinoIntegration.js/walletClient.js — a
// forged or missing token is rejected outright, so no bet, cashout, or
// balance lookup can ever be performed as a user the caller wasn't
// actually given a valid token for.
function resolveVerifiedUserId(req, res) {
  const token = req.query.utoken || req.body?.utoken;
  const userId = userToken.verify(token);
  if (!userId) {
    res.status(401).json({ success: false, message: 'Missing or invalid utoken — this must be a signed token from the partner\'s own backend, see userToken.js' });
    return null;
  }
  return userId;
}

// GET /api/casino/play/balance?key=jsk_xxx&utoken=...
app.get('/api/casino/play/balance', requireApiKey, async (req, res) => {
  const userId = resolveVerifiedUserId(req, res);
  if (!userId) return;
  const result = await casinoIntegration.getBalance(req.apiKey, userId);
  res.status(result.success ? 200 : 502).json(result);
});

// POST /api/casino/play/bet?key=jsk_xxx   body: { utoken, gameId, slot, stake }
app.post('/api/casino/play/bet', requireApiKey, async (req, res) => {
  const userId = resolveVerifiedUserId(req, res);
  if (!userId) return;
  const { gameId, slot, stake } = req.body || {};
  const result = await casinoIntegration.placeBet(req.apiKey, userId, gameId, slot, Number(stake));
  res.status(result.success ? 200 : 400).json(result);
});

// GET /api/casino/play/bet/:betId?key=jsk_xxx&utoken=...
app.get('/api/casino/play/bet/:betId', requireApiKey, async (req, res) => {
  const userId = resolveVerifiedUserId(req, res);
  if (!userId) return;
  const result = await casinoIntegration.getBetResult(req.apiKey, req.params.betId);
  // Defense in depth: even though betId alone is hard to guess, also
  // confirm the resolved bet actually belongs to this verified user
  // before returning it.
  if (result.success && result.userId && result.userId !== userId) {
    return res.status(403).json({ success: false, message: 'This bet does not belong to the verified user' });
  }
  res.status(result.success ? 200 : 404).json(result);
});

// POST /api/casino/play/bet/:betId/cashout?key=jsk_xxx   body: { utoken }
app.post('/api/casino/play/bet/:betId/cashout', requireApiKey, async (req, res) => {
  const userId = resolveVerifiedUserId(req, res);
  if (!userId) return;
  const existing = await casinoIntegration.getBetResult(req.apiKey, req.params.betId);
  if (existing.success && existing.userId && existing.userId !== userId) {
    return res.status(403).json({ success: false, message: 'This bet does not belong to the verified user' });
  }
  const result = await casinoIntegration.cashOut(req.apiKey, req.params.betId);
  res.status(result.success ? 200 : 400).json(result);
});

// ── INTERNAL API (called by JuanAi's own frontend, not by BetaKE) ──
// These write data. In production, lock these down further (e.g. a
// separate internal-only secret, or only allow from localhost/admin
// session) so a leaked betting-site API key can't be used to write data.

// Shared by the normal /api/fixtures route — see the full
// reasoning comment at the /api/fixtures call site below. Kept as one
// function so the two routes can never silently drift apart in behavior.
function recomputeLiveMinutes(matches) {
  matches.forEach(m => {
    // REAL BUG FIX for JuanAi's live minute running ~7-8 min behind other
    // bookmakers (Betika, SafariBet): every estimateMatchMinute() call
    // below reads m.htObservedAt as a real halftime anchor when present,
    // but nothing was ever setting it for football-data.org matches (only
    // odds-api.io's now-disabled path populated that cache). football-data
    // .org already reports PAUSED directly and accurately at real
    // half-time — a genuine provider signal, not a guess — so recording
    // that moment the first time we see it, and pulling it back onto this
    // match every request afterward, gives the second-half estimate a real
    // anchor instead of always falling through to the pessimistic
    // worst-case fallback formula (see estimateMatchMinute's comments).
    if (m.status === 'PAUSED' && m.id != null) {
      footballData.recordHalftimeObserved(m.id);
    }
    if (m.id != null) {
      const observed = footballData.getHtObservedAt(m.id);
      if (observed) m.htObservedAt = observed;
    }

    // REAL BUG FIX: a match whose kickoff has clearly passed was staying
    // displayed as "Upcoming"/"Scheduled" (status TIMED/SCHEDULED) until
    // football-data.org's own free-tier data eventually flipped it to
    // IN_PLAY on a later poll — their status sync can lag real kickoff by
    // several minutes. This block infers "probably live" independently of
    // that upstream lag, purely from kickoff time already being in the
    // past — so the UI stops waiting on a provider that may not have
    // caught up yet. A grace window (GRACE_MS) avoids flipping a match
    // live the instant its listed kickoff time ticks over, since real
    // kickoffs commonly slip a few minutes late.
    //
    // Deliberately does NOT touch POSTPONED/CANCELLED/SUSPENDED matches —
    // only TIMED/SCHEDULED, which are the two statuses football-data.org
    // uses for "hasn't started yet, no reason to think it won't" — a match
    // the provider has explicitly flagged as not going ahead is left alone.
    if ((m.status === 'TIMED' || m.status === 'SCHEDULED') && m.utcDate) {
      const GRACE_MS = 3 * 60 * 1000; // 3 min past listed kickoff before assuming live — covers normal kickoff slippage without needlessly delaying real ones
      const msSinceKickoff = Date.now() - new Date(m.utcDate).getTime();
      if (msSinceKickoff > GRACE_MS) {
        const rawElapsedMin = Math.floor(msSinceKickoff / 60000);
        if (rawElapsedMin <= footballData.REALISTIC_MAX_LIVE_MIN) {
          const est = footballData.estimateMatchMinute(m.utcDate, m.htObservedAt || null);
          m.status = (est && est.isHalftime) ? 'PAUSED' : 'IN_PLAY';
          m.minute = est ? est.minute : null;
          m.isHalftime = est ? est.isHalftime : false;
          m.minuteIsEstimated = true; // marks this for the SAME guarded recompute path below on every subsequent request, and for the frontend's "~" estimated-minute indicator
        } else {
          // Kickoff was long enough ago that it should be over by now, but
          // football-data.org still hasn't posted a final score — same
          // "don't guess FINISHED with no real score" reasoning as
          // convertOddsApiIoEvent uses for the odds-api.io path.
          m.status = 'AWAITING_RESULT';
        }
      }
    }

    // REAL BUG FIX: football-data.org can (and normally does) report a
    // match as IN_PLAY/PAUSED directly on fetch, rather than via the
    // TIMED/SCHEDULED->IN_PLAY inference above — that's the common case,
    // not the exception. But only the block above ever calls
    // estimateMatchMinute(), so a match that arrived already-live straight
    // from the provider never got a minute at all: m.minute stayed null
    // forever and the UI showed a bare "LIVE" badge with no minute, while
    // e.g. SafariBet (estimating independently from kickoff time) showed
    // one just fine. Treating "already IN_PLAY/PAUSED but no minute yet"
    // as "first time we're seeing this match live" and estimating it right
    // here — then marking minuteIsEstimated so the guarded recompute block
    // below keeps updating it (and applies the same 130-min staleness
    // safety net) on every subsequent request — closes that gap. Skips
    // matches with a real provider clock (minuteIsRealClock) so this can
    // never override authoritative minute data if that path is ever
    // reactivated.
    if ((m.status === 'IN_PLAY' || m.status === 'PAUSED') && m.minute == null && !m.minuteIsRealClock && m.utcDate) {
      const est = footballData.estimateMatchMinute(m.utcDate, m.htObservedAt || null);
      if (est) {
        m.minute = est.minute;
        m.isHalftime = est.isHalftime;
        m.status = est.isHalftime ? 'PAUSED' : 'IN_PLAY';
        m.minuteIsEstimated = true;
      }
    }

    // CRITICAL GUARD: only recompute minute/status for a match that is
    // CURRENTLY still IN_PLAY or PAUSED. Without this guard, this function
    // would blindly force status back to IN_PLAY/PAUSED on every single
    // request — including for a match the background scheduler had
    // already correctly moved to AWAITING_RESULT or FINISHED (see
    // convertOddsApiIoEvent's 130-minute cutoff logic). Since this
    // function runs on every incoming /api/fixtures and
    // fixture API call (far more often than the scheduler's
    // 60s refresh), that meant a match could be correctly marked
    // AWAITING_RESULT by the scheduler and then immediately get reverted
    // back to "IN_PLAY, ~98'" the very next time anyone actually looked at
    // it — which is exactly the reported bug: matches appearing stuck
    // showing "live" at the estimate's hard cap (98') long after they
    // should have been recognized as over. AWAITING_RESULT/FINISHED are
    // more authoritative determinations than this live-estimate recompute
    // and must never be silently clobbered by it.
    if ((m.status === 'IN_PLAY' || m.status === 'PAUSED') && m.minuteIsEstimated && m.utcDate) {
      // SECOND, INDEPENDENT SAFETY CHECK — this is the actual fix for a
      // real, exploitable gap: the 130-minute cutoff that normally ends a
      // stale match only runs inside the BACKGROUND fixture refresh (see
      // footballData.js's REALISTIC_MAX_LIVE_MIN comment for the full
      // reasoning). If that background refresh has been failing — e.g.
      // odds-api.io's key pool exhausted for an extended period — a
      // match's status can stay frozen at IN_PLAY indefinitely, while
      // THIS function keeps recomputing a live-looking minute on every
      // request regardless (since that part doesn't depend on the
      // background refresh at all), capping at the display ceiling and
      // sitting there — presenting a stale, possibly hours-old match as
      // still live and still worth pricing. That's a real risk: anyone who
      // already knows the real-world result from elsewhere could bet
      // against odds computed for a match that's actually long over.
      // Checking the RAW (uncapped) elapsed time here, independent of
      // whether the background refresh is currently healthy, closes that
      // gap — a stale match can never keep presenting as live past a
      // realistic match duration, no matter what state the background
      // pipeline is in.
      const rawElapsedMin = Math.floor((Date.now() - new Date(m.utcDate).getTime()) / 60000);
      if (rawElapsedMin > footballData.REALISTIC_MAX_LIVE_MIN) {
        m.status = 'AWAITING_RESULT';
        m.minute = null;
        m.isHalftime = false;
        return; // don't fall through to the normal live recompute below
      }
      const est = footballData.estimateMatchMinute(m.utcDate, m.htObservedAt || null);
      if (est) {
        m.minute = est.minute;
        m.isHalftime = est.isHalftime;
        m.status = est.isHalftime ? 'PAUSED' : 'IN_PLAY';
      }
    }
  });
  return matches;
}

app.get('/internal/casino/exposure', requireAdmin, (req, res) => {
  const byGame = {};
  casino.GAME_IDS.forEach(gameId => { byGame[gameId] = casino.getRoundExposure(gameId); });
  res.json(byGame);
});

// POST /internal/analyze-now { matchId, days } — on-demand re-analysis of one match,
// triggered manually from the UI's public "Re-analyze" button (visible to all
// visitors, not just admins). Deliberately NOT behind requireAdmin — this is a
// regular visitor-facing feature. It DOES cost a real AI API call per click
// though, so it's rate-limited per IP instead (same pattern as /api/chat/stream)
// to prevent runaway cost from repeated clicking/scripting, without blocking the
// feature for everyone.
app.post('/internal/developer/credentials', requireAdmin, async (req, res) => {
  const { product, name } = req.body || {};
  if (!['football', 'casino'].includes(product)) {
    return res.status(400).json({ success: false, error: { code: 'INVALID_REQUEST', message: 'product must be football or casino' } });
  }
  try {
    const result = await db.createDeveloperCredential(product, name);
    res.status(201).json({ success: true, credential: result.credential, secret: result.secret, warning: 'Store this secret securely. It will not be shown again.' });
  } catch (e) {
    console.error('[developer credentials] create:', e.message);
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Failed to create developer credential.' } });
  }
});

app.get('/internal/developer/credentials', requireAdmin, async (req, res) => {
  try { res.json({ success: true, credentials: await db.getDeveloperCredentials() }); }
  catch (e) { res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Failed to load developer credentials.' } }); }
});

app.post('/internal/developer/credentials/:id/revoke', requireAdmin, async (req, res) => {
  try {
    const ok = await db.revokeDeveloperCredential(req.params.id);
    if (!ok) return res.status(404).json({ success: false, error: { code: 'RESOURCE_NOT_FOUND', message: 'Credential not found.' } });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Failed to revoke credential.' } }); }
});

app.post('/internal/developer/credentials/:id/rotate', requireAdmin, async (req, res) => {
  try {
    const result = await db.rotateDeveloperCredential(req.params.id);
    res.json({ success: true, credential: result.credential, secret: result.secret, warning: 'Store this secret securely. It will not be shown again.' });
  } catch (e) {
    const status = /not found|revoked/i.test(e.message) ? 404 : 500;
    res.status(status).json({ success: false, error: { code: status === 404 ? 'RESOURCE_NOT_FOUND' : 'INTERNAL_ERROR', message: status === 404 ? e.message : 'Failed to rotate credential.' } });
  }
});

// ── CASINO ARTWORK MANAGEMENT ────────────────────────────────────────
// Admin-only persistent artwork for JuanAi's two real-money games.
// Images are stored in D1 settings as data URLs. The upload is rejected
// unless D1 is actually available, so artwork is never silently kept
// only in volatile memory.
app.get('/internal/casino/images', requireAdmin, async (req, res) => {
  try {
    const images = {};
    for (const id of ['aviator', 'jetx']) images[id] = await db.getSetting(`casino_game_image_${id}`);
    res.json({ success: true, images });
  } catch (e) { res.status(500).json({ success: false, message: 'Failed to load casino artwork.' }); }
});

app.post('/internal/casino/images/:gameId', requireAdmin, async (req, res) => {
  const gameId = String(req.params.gameId || '').toLowerCase();
  if (!['aviator', 'jetx'].includes(gameId)) return res.status(400).json({ success: false, message: 'Only aviator and jetx are supported.' });
  const image = String(req.body?.image || '').trim();
  if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(image)) {
    return res.status(400).json({ success: false, message: 'Upload a PNG, JPG/JPEG, or WebP image.' });
  }
  const comma = image.indexOf(',');
  const bytes = Buffer.byteLength(image.slice(comma + 1), 'base64');
  if (!bytes || bytes > 4 * 1024 * 1024) return res.status(413).json({ success: false, message: 'Image must be between 1 byte and 4 MB.' });
  try {
    const status = await db.getMongoStatus();
    if (!status?.connected) return res.status(503).json({ success: false, message: 'Cloudflare D1 is not connected. Artwork was not saved.' });
    await db.setSetting(`casino_game_image_${gameId}`, image);
    res.json({ success: true, gameId, saved: true, bytes });
  } catch (e) {
    console.error('[casino artwork] save:', e.message);
    res.status(500).json({ success: false, message: 'Failed to save casino artwork.' });
  }
});

// ── API KEY MANAGEMENT (called by JuanAi's admin UI) ───────────────
// All require X-Admin-Secret — these can create/list/delete the API keys
// that gate every partner-facing endpoint in this file, so they need to be
// at least as protected as the keys they manage.

app.post('/internal/apikeys', requireAdmin, async (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const record = await db.addApiKey(name);
    res.json(record);
  } catch (e) {
    res.status(500).json({ error: 'Failed to create API key: ' + e.message });
  }
});

app.get('/internal/apikeys', requireAdmin, async (req, res) => {
  try {
    res.json(await db.getApiKeys());
  } catch (e) {
    res.status(500).json({ error: 'Failed to load API keys: ' + e.message });
  }
});

app.delete('/internal/apikeys/:id', requireAdmin, async (req, res) => {
  try {
    await db.revokeApiKey(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to revoke API key: ' + e.message });
  }
});

// ── WALLET INTEGRATION SETUP (called by JuanAi's admin UI) ──────────
// Registers a partner's own wallet base URL + shared HMAC secret so
// casinoIntegration.js/walletClient.js know where to call for
// debit/credit/balance. Requires X-Admin-Secret (see requireAdmin above)
// — this endpoint sets the secret that authorizes real money movement, so
// it needs to be at least as protected as ADMIN_SECRET itself.
app.post('/internal/wallet', requireAdmin, async (req, res) => {
  const { apiKey, baseUrl, secret } = req.body || {};
  if (!apiKey || !baseUrl || !secret) {
    return res.status(400).json({ error: 'apiKey, baseUrl, and secret are all required' });
  }
  try {
    await casinoIntegration.registerWallet(apiKey, baseUrl, secret);
    res.json({ ok: true, apiKey, baseUrl });
  } catch (e) {
    res.status(500).json({ error: 'Failed to register wallet: ' + e.message });
  }
});

// GET /internal/wallet-status — read-only check: is a wallet registered for
// this apiKey, and what baseUrl does it point at? Deliberately never
// returns the secret itself. Added because registration failures (wrong/
// missing admin secret, typo in the request) were previously silent —
// this lets you actually confirm whether /internal/wallet's POST above
// took effect, instead of guessing from Aviator's balance display alone.
app.get('/internal/wallet-status', requireAdmin, async (req, res) => {
  const { apiKey } = req.query;
  if (!apiKey) return res.status(400).json({ error: 'apiKey query param is required' });
  const wallet = await db.getWallet(apiKey);
  if (!wallet) return res.json({ registered: false });
  res.json({ registered: true, apiKey: wallet.apiKey, baseUrl: wallet.baseUrl, updatedAt: wallet.updatedAt });
});

// ── Serve the JuanAi frontend itself (optional, convenient) ────────
// Put JuanAi-1.html in the same folder as this file, renamed to index.html,
// and it'll be served automatically at http://localhost:3000/
//
// CACHING: explicitly disabled here. Without this, Express's default
// static-file caching (ETag-based) combined with mobile Chrome's own
// aggressive page cache can make a freshly-deployed change (like a CSS
// tweak to aviator.html) invisible even after a real deploy — the phone
// just keeps showing what it cached from the last time that exact URL was
// opened, no error, no obvious sign anything's wrong. Since this app is
// actively iterated on and correctness matters more than shaving a few KB
// of repeat-request bandwidth, always serve fresh copies instead.
if (!globalThis.__BITFREEZE_WORKER) app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res, filePath) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    // Allow the casino game pages (e.g. aviator.html) to be embedded in an
    // iframe on a partner site like SafariBet. Scoped to /casino/ only —
    // not applied site-wide — since nothing else here (the admin panel,
    // etc.) needs or should allow arbitrary framing. Without this, most
    // browsers refuse to render the page inside an iframe at all.
    if (filePath.includes(`${path.sep}casino${path.sep}`)) {
      // Modern browsers respect frame-ancestors and ignore X-Frame-Options
      // when both are present; X-Frame-Options is kept only for older
      // browsers that don't understand CSP frame-ancestors yet.
      res.setHeader('Content-Security-Policy', 'frame-ancestors *');
      res.removeHeader('X-Frame-Options'); // ALLOWALL isn't a valid value browsers recognize — omitting it entirely (rather than sending an invalid value) is what actually allows framing
    }
  },
}));

if (!globalThis.__BITFREEZE_WORKER) {
  app.listen(PORT, () => {
    console.log(`JuanAi backend running on http://localhost:${PORT}`);
    console.log(`External betting sites call: GET http://localhost:${PORT}/api/fixtures?key=YOUR_KEY&days=0`);
    scheduler.start();
    walletClient.loadWalletsFromDb();
  });
} else {
  // Cloudflare's httpServerHandler owns the listener lifecycle.
  module.exports = app;
}
