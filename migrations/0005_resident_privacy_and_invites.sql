-- Per-resident email/phone privacy switches and guarded household member invites
-- Zero PII is committed to git. All resident records live exclusively in private Cloudflare D1.

ALTER TABLE residents ADD COLUMN show_email INTEGER NOT NULL DEFAULT 0;
ALTER TABLE residents ADD COLUMN show_phone INTEGER NOT NULL DEFAULT 0;
ALTER TABLE residents ADD COLUMN invited_by_resident_id TEXT;

UPDATE residents
SET show_email = COALESCE((SELECT h.show_email FROM households h WHERE h.id = residents.household_id), 0),
    show_phone = COALESCE((SELECT h.show_phone FROM households h WHERE h.id = residents.household_id), 0)
WHERE status = 'active';
