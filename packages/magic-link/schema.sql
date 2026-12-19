-- Tables for packages/magic-link. Rename the ml_ prefix together with `tablePrefix` if needed.
-- Apply with: npx wrangler d1 execute <DB> --file packages/magic-link/schema.sql (or copy into a numbered migration).

CREATE TABLE IF NOT EXISTS ml_tokens (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,          -- HMAC of email + code; the code itself is never stored
  link_token_hash TEXT NOT NULL,    -- SHA-256 of the 224-bit link token
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ml_tokens_email ON ml_tokens (email, consumed_at, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ml_tokens_link ON ml_tokens (link_token_hash);

CREATE TABLE IF NOT EXISTS ml_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,  -- SHA-256 of the cookie token; the cookie also carries an HMAC
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ml_sessions_user ON ml_sessions (user_id);

CREATE TABLE IF NOT EXISTS ml_rate_limits (
  bucket_key TEXT PRIMARY KEY,      -- keyed hashes only, never raw IPs or emails
  count INTEGER NOT NULL,
  window_start TEXT NOT NULL
);
