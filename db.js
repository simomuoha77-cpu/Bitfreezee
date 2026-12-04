// Cloudflare D1 adapter for the casino: wallet + settings (game artwork).
const now = () => new Date().toISOString();
function DB() {
  const d = globalThis.__BITFREEZE_D1;
  if (!d) throw new Error('Cloudflare D1 binding DB is not available');
  return d;
}
async function run(sql, ...args) { return DB().prepare(sql).bind(...args).run(); }
async function first(sql, ...args) { return DB().prepare(sql).bind(...args).first(); }
async function all(sql, ...args) { const r = await DB().prepare(sql).bind(...args).all(); return r.results || []; }
const parse = (s, fallback = null) => { try { return JSON.parse(s); } catch { return fallback; } };

function getStatus() {
  return { connected: !!globalThis.__BITFREEZE_D1 };
}

// ── Wallet ────────────────────────────────────────────────────────────
async function ensurePlayer(userId, startCents) {
  const t = now();
  await run('INSERT OR IGNORE INTO players(user_id,balance_cents,created_at,updated_at) VALUES(?,?,?,?)', userId, startCents, t, t);
}
async function getPlayer(userId) {
  return first('SELECT user_id,balance_cents,created_at,updated_at FROM players WHERE user_id=?', userId);
}
async function listPlayers(limit = 100) {
  return all('SELECT user_id,balance_cents,created_at,updated_at FROM players ORDER BY updated_at DESC LIMIT ?', Number(limit) || 100);
}
// Atomic: the balance change and its ledger row commit together in one D1
// batch. A repeated ref is ignored (idempotent), and a change that would take
// the balance below zero is rejected.
async function applyTx(userId, deltaCents, ref, kind, gameId) {
  const t = now();
  const res = await DB().batch([
    DB().prepare('UPDATE players SET balance_cents=balance_cents+?, updated_at=? WHERE user_id=? AND balance_cents+? >= 0 AND NOT EXISTS (SELECT 1 FROM wallet_tx WHERE ref=?)')
      .bind(deltaCents, t, userId, deltaCents, ref),
    DB().prepare('INSERT INTO wallet_tx(ref,user_id,kind,game_id,amount_cents,created_at) SELECT ?,?,?,?,?,? WHERE changes() > 0')
      .bind(ref, userId, kind, gameId || null, deltaCents, t),
  ]);
  if ((res[0]?.meta?.changes || 0) > 0) return { applied: true, duplicate: false };
  const dup = await first('SELECT 1 AS x FROM wallet_tx WHERE ref=?', ref);
  return { applied: false, duplicate: !!dup };
}

// ── Settings (casino artwork stored in small chunks) ──────────────────
const IMAGE_CHUNK_SIZE = 60000;
const imageChunkName = (name, index) => `${name}__chunk_${String(index).padStart(5, '0')}`;
async function getSetting(name) {
  const r = await first('SELECT value_json FROM settings WHERE name=?', name);
  if (!r) return null;
  const value = parse(r.value_json);
  if (value && value.__d1_chunks) {
    const prefix = `${name}__chunk_`;
    const chunks = await all('SELECT name,value_json FROM settings WHERE substr(name,1,?)=? ORDER BY name', prefix.length, prefix);
    const parts = chunks.map(x => parse(x.value_json, ''));
    if (parts.length !== Number(value.count)) throw new Error(`Stored image data is incomplete for ${name}`);
    return parts.join('');
  }
  if (value && value.__r2) throw new Error('This image was stored in the old R2 bucket. Upload it again.');
  return value;
}
async function setSetting(name, value) {
  const upsert = 'INSERT INTO settings(name,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at';
  if (String(name).startsWith('casino_game_image_') && typeof value === 'string' && value.startsWith('data:image/')) {
    if (!/^data:(image\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]+$/i.test(value)) throw new Error('Invalid casino artwork data URL');
    const previous = await first('SELECT value_json FROM settings WHERE name=?', name);
    const oldCount = Number(parse(previous?.value_json, {})?.count) || 0;
    const chunks = [];
    for (let i = 0; i < value.length; i += IMAGE_CHUNK_SIZE) chunks.push(value.slice(i, i + IMAGE_CHUNK_SIZE));
    const t = now();
    const stmts = [];
    for (let i = 0; i < Math.max(oldCount, chunks.length); i++) {
      const key = imageChunkName(name, i);
      if (i < chunks.length) stmts.push(DB().prepare(upsert).bind(key, JSON.stringify(chunks[i]), t));
      else stmts.push(DB().prepare('DELETE FROM settings WHERE name=?').bind(key));
    }
    stmts.push(DB().prepare(upsert).bind(name, JSON.stringify({ __d1_chunks: true, count: chunks.length }), t));
    await DB().batch(stmts);
    return;
  }
  await run(upsert, name, JSON.stringify(value), now());
}

module.exports = { getStatus, ensurePlayer, getPlayer, listPlayers, applyTx, getSetting, setSetting };
