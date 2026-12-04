'use strict';
// Casino-only backend (Cloudflare Worker + Express + D1).
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const db = require('./db');
const casino = require('./casino');
const casinoIntegration = require('./casinoIntegration');
const walletClient = require('./walletClient');
const userToken = require('./userToken');

const app = express();
app.use(cors());
app.use(express.json({ limit: '8mb' })); // artwork uploads arrive as base64

const OWN_KEY = 'own'; // single-site casino: one fixed "partner" id
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // players stay signed in for 30 days
const ownKey = (req, _res, next) => { req.apiKey = OWN_KEY; next(); };
const noCache = (_req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  next();
};

// ── Admin protection ──────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  const secret = process.env.ADMIN_SECRET || '';
  if (!secret) return res.status(503).json({ error: 'ADMIN_SECRET is not set — admin routes are disabled until it is.' });
  const provided = String(req.headers['x-admin-secret'] || '');
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Invalid or missing admin secret' });
  next();
}

// ── Health ────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, d1: db.getStatus().connected, sessionsConfigured: userToken.isConfigured() });
});

// ── Player session ────────────────────────────────────────────────────
// POST /api/session  body: { playerId? }
// Creates (or re-uses) a player and returns a signed token for the game pages.
app.post('/api/session', async (req, res) => {
  if (!userToken.isConfigured()) {
    return res.status(500).json({ success: false, message: 'JUANAI_USER_TOKEN_SECRET is not set on the server.' });
  }
  const given = String((req.body && req.body.playerId) || '');
  const playerId = /^[a-f0-9]{32}$/.test(given) ? given : crypto.randomBytes(16).toString('hex');
  const bal = await walletClient.getBalance(OWN_KEY, playerId);
  if (!bal.success) return res.status(502).json(bal);
  res.json({ success: true, playerId, utoken: userToken.sign(playerId, SESSION_TTL_MS), balance: bal.balance, currency: 'KES' });
});

function verifiedUserId(req, res) {
  const token = req.query.utoken || (req.body && req.body.utoken);
  const userId = userToken.verify(token);
  if (!userId) { res.status(401).json({ success: false, message: 'Missing or invalid session — reload the lobby.' }); return null; }
  return userId;
}

// ── Games catalogue + artwork ─────────────────────────────────────────
app.get('/api/games', async (_req, res) => {
  const games = casinoIntegration.listGames().map(g => ({ id: g.id, name: g.name, gameUrl: g.gameUrl, rtp: g.rtp, image: null }));
  for (const g of games) {
    try {
      const image = await db.getSetting(`casino_game_image_${g.id}`);
      if (image) g.image = `/api/casino/games/${g.id}/image?v=${image.length}`;
    } catch (_) { /* no artwork yet */ }
  }
  res.json({ success: true, data: games });
});

app.get('/api/casino/games/:gameId/image', async (req, res) => {
  const gameId = String(req.params.gameId || '').toLowerCase();
  if (!casino.GAME_IDS.includes(gameId)) return res.status(404).end();
  try {
    const image = await db.getSetting(`casino_game_image_${gameId}`);
    const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/i.exec(image || '');
    if (!m) return res.status(404).end();
    res.set({ 'Content-Type': m[1].toLowerCase().replace('jpg', 'jpeg'), 'Cache-Control': 'public, max-age=86400' });
    res.send(Buffer.from(m[2], 'base64'));
  } catch (e) {
    res.status(500).end();
  }
});

// ── Live round state (polled by the game pages) ───────────────────────
function tokenOf(req) { return req.query.utoken || req.headers['x-user-token'] || null; }
for (const gameId of casino.GAME_IDS) {
  app.get(`/api/${gameId}/state`, ownKey, noCache, (req, res) => {
    res.json({ success: true, data: casino.getPublicState(gameId, req.apiKey, tokenOf(req)) });
  });
  app.get(`/api/${gameId}/players`, ownKey, (_req, res) => {
    res.json({ success: true, data: casino.getPlayersView(gameId) });
  });
}

// ── Wallet + betting (used by the game pages) ─────────────────────────
app.get('/api/casino/play/balance', ownKey, async (req, res) => {
  const userId = verifiedUserId(req, res); if (!userId) return;
  const result = await walletClient.getBalance(OWN_KEY, userId);
  res.status(result.success ? 200 : 502).json(result);
});

app.post('/api/casino/play/bet', ownKey, async (req, res) => {
  const userId = verifiedUserId(req, res); if (!userId) return;
  const { gameId, slot, stake } = req.body || {};
  const result = await casinoIntegration.placeBet(req.apiKey, userId, gameId, slot, Number(stake));
  res.status(result.success ? 200 : 400).json(result);
});

app.get('/api/casino/play/bet/:betId', ownKey, async (req, res) => {
  const userId = verifiedUserId(req, res); if (!userId) return;
  const result = await casinoIntegration.getBetResult(req.apiKey, req.params.betId);
  if (result.success && result.userId && result.userId !== userId) return res.status(403).json({ success: false, message: 'Not your bet' });
  res.status(result.success ? 200 : 404).json(result);
});

app.post('/api/casino/play/bet/:betId/cashout', ownKey, async (req, res) => {
  const userId = verifiedUserId(req, res); if (!userId) return;
  const existing = await casinoIntegration.getBetResult(req.apiKey, req.params.betId);
  if (existing.success && existing.userId && existing.userId !== userId) return res.status(403).json({ success: false, message: 'Not your bet' });
  const result = await casinoIntegration.cashOut(req.apiKey, req.params.betId);
  res.status(result.success ? 200 : 400).json(result);
});

// ── Owner tools (need the x-admin-secret header) ──────────────────────
app.get('/internal/players', requireAdmin, async (_req, res) => {
  try {
    const rows = await db.listPlayers(100);
    res.json({ success: true, players: rows.map(r => ({ playerId: r.user_id, balance: r.balance_cents / 100, createdAt: r.created_at, updatedAt: r.updated_at })) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// body: { playerId, amount }  — positive adds KES, negative removes
app.post('/internal/wallet/adjust', requireAdmin, async (req, res) => {
  const { playerId, amount } = req.body || {};
  if (!/^[a-f0-9]{32}$/.test(String(playerId || ''))) return res.status(400).json({ success: false, message: 'playerId must be a 32-character id' });
  const r = await walletClient.adjust(playerId, Number(amount), crypto.randomBytes(8).toString('hex'));
  if (!r.success) return res.status(400).json(r);
  const bal = await walletClient.getBalance(OWN_KEY, playerId);
  res.json({ success: true, balance: bal.balance });
});

app.get('/internal/casino/exposure', requireAdmin, (_req, res) => {
  const byGame = {};
  casino.GAME_IDS.forEach(id => { byGame[id] = casino.getRoundExposure(id); });
  res.json({ success: true, data: byGame });
});

app.post('/internal/casino/images/:gameId', requireAdmin, async (req, res) => {
  const gameId = String(req.params.gameId || '').toLowerCase();
  if (!casino.GAME_IDS.includes(gameId)) return res.status(400).json({ success: false, message: 'Unknown game.' });
  const image = String((req.body && req.body.image) || '').trim();
  if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(image)) {
    return res.status(400).json({ success: false, message: 'Upload a PNG, JPG or WebP image.' });
  }
  const bytes = Buffer.byteLength(image.slice(image.indexOf(',') + 1), 'base64');
  if (!bytes || bytes > 4 * 1024 * 1024) return res.status(413).json({ success: false, message: 'Image must be under 4 MB.' });
  try {
    await db.setSetting(`casino_game_image_${gameId}`, image);
    res.json({ success: true, gameId, bytes });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Failed to save artwork: ' + e.message });
  }
});

module.exports = app;
