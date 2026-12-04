-- Bitfreezee D1 schema. Additive only: no DROP TABLE / destructive resets.
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS fixtures (
  match_id TEXT NOT NULL,
  bucket TEXT NOT NULL,
  sport TEXT NOT NULL DEFAULT 'football',
  match_json TEXT NOT NULL,
  odds_json TEXT,
  live_json TEXT,
  fetched_at INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (match_id, bucket)
);
CREATE INDEX IF NOT EXISTS idx_fixtures_bucket ON fixtures(bucket);
CREATE INDEX IF NOT EXISTS idx_fixtures_sport ON fixtures(sport);
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS developer_credentials (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  product TEXT NOT NULL,
  api_key TEXT NOT NULL UNIQUE,
  secret_hash TEXT NOT NULL,
  secret_salt TEXT NOT NULL,
  status TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  request_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_developer_product_status ON developer_credentials(product,status);
CREATE TABLE IF NOT EXISTS partner_wallets (
  api_key TEXT PRIMARY KEY,
  base_url TEXT NOT NULL,
  secret TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  name TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
