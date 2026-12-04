// Your own casino wallet, stored in Cloudflare D1. Balances are KES, kept as
// integer cents. Same interface casinoIntegration.js always used, so the game
// pages did not need to change.
//
// New players start with DEMO_START_BALANCE (default 1000) of PLAY MONEY.
// There are no real deposits or withdrawals here yet.
const db = require('./db');

function startCents() {
  const raw = process.env.DEMO_START_BALANCE;
  const v = raw === undefined || raw === '' ? 1000 : Number(raw);
  return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : 100000;
}
const toCents = x => Math.round(Number(x) * 100);
const toKes = c => Number(c) / 100;

async function getBalance(_apiKey, userId) {
  try {
    await db.ensurePlayer(String(userId), startCents());
    const p = await db.getPlayer(String(userId));
    return { success: true, balance: toKes(p.balance_cents), currency: 'KES' };
  } catch (e) {
    return { success: false, message: 'Wallet unavailable: ' + e.message };
  }
}

async function move(userId, signedCents, ref, kind, gameId) {
  try {
    await db.ensurePlayer(String(userId), startCents());
    const r = await db.applyTx(String(userId), signedCents, ref, kind, gameId);
    if (r.applied || r.duplicate) return { success: true, duplicate: r.duplicate };
    return { success: false, message: 'Insufficient balance' };
  } catch (e) {
    return { success: false, message: 'Wallet error: ' + e.message };
  }
}

async function debit(_apiKey, userId, amount, ref, gameId) {
  const c = toCents(amount);
  if (!Number.isFinite(c) || c <= 0) return { success: false, message: 'Invalid amount' };
  return move(userId, -c, 'debit:' + ref, 'bet', gameId);
}

async function credit(_apiKey, userId, amount, ref, gameId) {
  const c = toCents(amount);
  if (!Number.isFinite(c) || c <= 0) return { success: false, message: 'Invalid amount' };
  return move(userId, c, 'credit:' + ref, 'win', gameId);
}

// Owner adjustments (positive adds, negative removes).
async function adjust(userId, amount, ref) {
  const c = toCents(amount);
  if (!Number.isFinite(c) || c === 0) return { success: false, message: 'Invalid amount' };
  return move(userId, c, 'admin:' + ref, 'admin', null);
}

module.exports = { getBalance, debit, credit, adjust, startCents };
