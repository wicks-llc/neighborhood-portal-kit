-- Weekly digest opt-in, dues reminder bookkeeping, and board@ inbox log.
-- Every table here stores the minimum needed for idempotent sends and an audit trail:
-- no message bodies and no outside sender addresses (only a keyed hash).

ALTER TABLE notification_prefs ADD COLUMN weekly_digest INTEGER NOT NULL DEFAULT 0;

-- One row per digest week; the primary key makes a retried cron a no-op.
CREATE TABLE IF NOT EXISTS digest_runs (
  week_key TEXT PRIMARY KEY,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  update_count INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0
);

-- One row per dues cycle (due date); claimed before the Workflow instance is created.
CREATE TABLE IF NOT EXISTS dues_cycles (
  cycle_id TEXT PRIMARY KEY,
  due_date TEXT NOT NULL,
  workflow_instance_id TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per resident per reminder, so a retried Workflow step never emails anyone twice.
CREATE TABLE IF NOT EXISTS dues_reminder_sends (
  cycle_id TEXT NOT NULL,
  days_before INTEGER NOT NULL,
  resident_id TEXT NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (cycle_id, days_before, resident_id)
);

CREATE TABLE IF NOT EXISTS board_inbox_log (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  sender_hash TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  raw_size INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  forwarded_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_board_inbox_sender ON board_inbox_log (sender_hash, received_at);
