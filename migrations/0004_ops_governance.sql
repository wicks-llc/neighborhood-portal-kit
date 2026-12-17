-- Long-term operations, resident lifecycle, and immutable governance audit log
-- Zero PII is committed to git. All resident records live exclusively in private Cloudflare D1.

ALTER TABLE households ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived'));
ALTER TABLE households ADD COLUMN archived_at TEXT;
ALTER TABLE households ADD COLUMN archived_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE households ADD COLUMN privacy_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE households ADD COLUMN privacy_override_note TEXT NOT NULL DEFAULT '';
ALTER TABLE households ADD COLUMN privacy_consented_at TEXT;
ALTER TABLE households ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE households ADD COLUMN last_synced_at TEXT;

CREATE INDEX IF NOT EXISTS idx_households_status ON households(status);

ALTER TABLE residents ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived'));
ALTER TABLE residents ADD COLUMN archived_at TEXT;
ALTER TABLE residents ADD COLUMN archived_by_resident_id TEXT;
ALTER TABLE residents ADD COLUMN archived_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE residents ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE residents ADD COLUMN last_synced_at TEXT;
ALTER TABLE residents ADD COLUMN role_updated_at TEXT;
ALTER TABLE residents ADD COLUMN role_updated_by_resident_id TEXT;

CREATE INDEX IF NOT EXISTS idx_residents_status_role ON residents(status, role);

ALTER TABLE updates ADD COLUMN audio_bytes INTEGER;

ALTER TABLE access_requests ADD COLUMN opt_in_directory INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  actor_resident_id TEXT,
  actor_email TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  target_label TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_audit_log_created ON admin_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_action ON admin_audit_log(action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_target ON admin_audit_log(target_type, target_id);

CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_update
BEFORE UPDATE ON admin_audit_log
BEGIN
  SELECT RAISE(ABORT, 'admin_audit_log is immutable and cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_log_no_delete
BEFORE DELETE ON admin_audit_log
BEGIN
  SELECT RAISE(ABORT, 'admin_audit_log is immutable and cannot be deleted');
END;
