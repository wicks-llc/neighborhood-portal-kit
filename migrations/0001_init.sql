-- Neighborhood Portal: Private Resident Directory, Passwordless Auth & Low-Fatigue Alert Schema
-- Zero PII is committed to git. All resident records live exclusively in private Cloudflare D1.

CREATE TABLE IF NOT EXISTS households (
  id TEXT PRIMARY KEY,
  lot_number TEXT,
  street_number TEXT,
  street_name TEXT NOT NULL,
  address_line TEXT NOT NULL UNIQUE,
  lat REAL,
  lng REAL,
  display_name TEXT NOT NULL,
  committee_role TEXT NOT NULL DEFAULT '',
  bio_note TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  show_in_directory INTEGER NOT NULL DEFAULT 1,
  show_on_map INTEGER NOT NULL DEFAULT 1,
  show_phone INTEGER NOT NULL DEFAULT 0,
  show_email INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS residents (
  id TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'resident' CHECK (role IN ('resident', 'board', 'admin')),
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_residents_household ON residents(household_id);
CREATE INDEX IF NOT EXISTS idx_residents_email ON residents(email);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  link_token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_auth_tokens_email_created ON auth_tokens(email, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  resident_id TEXT NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_resident ON sessions(resident_id);

CREATE TABLE IF NOT EXISTS access_requests (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  address_line TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT,
  reviewed_by_resident_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_access_requests_status ON access_requests(status, created_at);

CREATE TABLE IF NOT EXISTS notification_prefs (
  resident_id TEXT PRIMARY KEY REFERENCES residents(id) ON DELETE CASCADE,
  preset TEXT NOT NULL DEFAULT 'balanced' CHECK (preset IN ('essentials', 'balanced', 'everything')),
  email_enabled INTEGER NOT NULL DEFAULT 1,
  push_enabled INTEGER NOT NULL DEFAULT 0,
  sms_enabled INTEGER NOT NULL DEFAULT 0,
  sms_phone TEXT NOT NULL DEFAULT '',
  sms_opted_in_at TEXT,
  quiet_start_hour INTEGER NOT NULL DEFAULT 21,
  quiet_end_hour INTEGER NOT NULL DEFAULT 7,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  resident_id TEXT NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_push_subs_resident ON push_subscriptions(resident_id);

CREATE TABLE IF NOT EXISTS updates (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('urgent', 'seasonal', 'community')),
  author_label TEXT NOT NULL,
  is_official INTEGER NOT NULL DEFAULT 0,
  ai_assisted INTEGER NOT NULL DEFAULT 0,
  audio_url TEXT,
  audio_duration TEXT,
  summary TEXT NOT NULL,
  body_paragraphs_json TEXT NOT NULL,
  published_at TEXT NOT NULL DEFAULT (datetime('now')),
  published_by_resident_id TEXT,
  notified_email_count INTEGER NOT NULL DEFAULT 0,
  notified_push_count INTEGER NOT NULL DEFAULT 0,
  notified_sms_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_updates_published ON updates(published_at DESC);

CREATE TABLE IF NOT EXISTS delivery_log (
  id TEXT PRIMARY KEY,
  update_id TEXT,
  resident_id TEXT,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'push', 'sms', 'auth_email')),
  status TEXT NOT NULL CHECK (status IN ('sent', 'simulated', 'skipped_quiet', 'failed')),
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_delivery_log_created ON delivery_log(created_at DESC);
