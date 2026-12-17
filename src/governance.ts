import { normalizeEmail, normalizePhone, randomHex, randomId, sha256Hex } from './crypto';
import { parseAndGeocodeAddress } from './geocode';
import type {
  AuditLogRecord,
  HouseholdRecord,
  NotificationPrefsRecord,
  ResidentRecord,
  ResidentRole,
} from './types';

export const MAX_CSV_BYTES = 512 * 1024;
export const MAX_CSV_ROWS = 500;

export const ROLE_RANK: Record<ResidentRole, number> = {
  resident: 0,
  board: 1,
  admin: 2,
};

export type AuditAction =
  | 'role.changed'
  | 'session.revoked'
  | 'access_request.approved'
  | 'access_request.denied'
  | 'directory.imported'
  | 'update.published'
  | 'privacy.overridden'
  | 'resident.offboarded'
  | 'resident.restored'
  | 'household.offboarded'
  | 'household.member_invited';

export type AuditTargetType = 'resident' | 'household' | 'access_request' | 'update' | 'directory';

export interface ImportRowInput {
  fullName?: string;
  householdName?: string;
  email?: string;
  phone?: string;
  address?: string;
  lotNumber?: string;
  committeeRole?: string;
}

export interface CsvWarning {
  rowNumber: number;
  reason: string;
  detail: string;
}

export interface PreviewItem {
  rowNumber: number;
  action: 'add_household' | 'reactivate_household' | 'add_resident' | 'update_resident' | 'unchanged' | 'archived_conflict' | 'skip';
  fullName: string;
  email: string;
  addressLine: string;
  matchedStreet: boolean;
  note: string;
}

export interface MissingResidentCandidate {
  id: string;
  householdId: string;
  fullName: string;
  email: string;
  addressLine: string;
  role: ResidentRole;
  source: string;
}

export interface ImportPreviewResult {
  payloadDigest: string;
  initialVisibility: 'hidden' | 'directory';
  summary: {
    totalParsedRows: number;
    newHouseholds: number;
    reactivatedHouseholds: number;
    existingHouseholds: number;
    newResidents: number;
    updatedResidents: number;
    unchangedResidents: number;
    archivedMatches: number;
    skippedRows: number;
    warningCount: number;
    missingFromCsvCount: number;
  };
  warnings: CsvWarning[];
  previewItems: PreviewItem[];
  missingFromCsv: MissingResidentCandidate[];
}

export type GovernanceActionResult<T extends object = Record<string, never>> =
  | ({ ok: true } & T)
  | { ok: false; status: 400 | 403 | 404 | 409; error: string };

export function isValidEmail(email: string): boolean {
  return email.length >= 5 && email.length <= 160 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isValidRole(value: unknown): value is ResidentRole {
  return value === 'resident' || value === 'board' || value === 'admin';
}

export function isActiveBoardOrAdmin(resident: ResidentRecord | null): resident is ResidentRecord {
  return Boolean(
    resident &&
      resident.status === 'active' &&
      (resident.role === 'admin' || resident.role === 'board')
  );
}

export function isActiveFullAdmin(resident: ResidentRecord | null): resident is ResidentRecord {
  return Boolean(resident && resident.status === 'active' && resident.role === 'admin');
}

export async function ensureNotificationPrefs(
  db: D1Database,
  residentId: string
): Promise<NotificationPrefsRecord> {
  let prefs = await db
    .prepare(`SELECT * FROM notification_prefs WHERE resident_id = ?`)
    .bind(residentId)
    .first<NotificationPrefsRecord>();

  if (!prefs) {
    const unsubToken = randomHex(18);
    await db
      .prepare(
        `INSERT OR IGNORE INTO notification_prefs (resident_id, preset, email_enabled, push_enabled, sms_enabled, unsubscribe_token)
         VALUES (?, 'balanced', 1, 0, 0, ?)`
      )
      .bind(residentId, unsubToken)
      .run();
    prefs = await db
      .prepare(`SELECT * FROM notification_prefs WHERE resident_id = ?`)
      .bind(residentId)
      .first<NotificationPrefsRecord>();
  }
  return prefs!;
}

export async function recordAuditEvent(
  db: D1Database,
  entry: {
    actorResidentId?: string | null;
    actorEmail: string;
    actorRole: string;
    action: AuditAction;
    targetType: AuditTargetType;
    targetId?: string;
    targetLabel?: string;
    reason?: string;
    metadata?: Record<string, unknown>;
    ipHash?: string;
  }
): Promise<string> {
  const id = randomId('aud');
  await db
    .prepare(
      `INSERT INTO admin_audit_log
       (id, actor_resident_id, actor_email, actor_role, action, target_type, target_id, target_label, reason, metadata_json, ip_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      entry.actorResidentId ?? null,
      entry.actorEmail.slice(0, 160),
      entry.actorRole.slice(0, 32),
      entry.action,
      entry.targetType,
      (entry.targetId || '').slice(0, 120),
      (entry.targetLabel || '').slice(0, 200),
      (entry.reason || '').slice(0, 400),
      JSON.stringify(entry.metadata || {}),
      (entry.ipHash || '').slice(0, 128)
    )
    .run();

  // Structured non-PII operational log for Cloudflare Workers Observability
  console.log(
    JSON.stringify({
      event: 'admin_audit',
      auditId: id,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId || '',
      actorId: entry.actorResidentId || 'system',
    })
  );
  return id;
}

export async function countOtherActiveAdmins(
  db: D1Database,
  excludeResidentIds: string[]
): Promise<number> {
  if (excludeResidentIds.length === 0) {
    const row = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM residents WHERE role = 'admin' AND status = 'active'`)
      .first<{ cnt: number }>();
    return row?.cnt || 0;
  }
  const placeholders = excludeResidentIds.map(() => '?').join(', ');
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM residents WHERE role = 'admin' AND status = 'active' AND id NOT IN (${placeholders})`
    )
    .bind(...excludeResidentIds)
    .first<{ cnt: number }>();
  return row?.cnt || 0;
}

export async function revokeResidentSessions(db: D1Database, residentId: string): Promise<number> {
  const countRow = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE resident_id = ?`)
    .bind(residentId)
    .first<{ cnt: number }>();
  const count = countRow?.cnt || 0;
  if (count > 0) {
    await db.prepare(`DELETE FROM sessions WHERE resident_id = ?`).bind(residentId).run();
  }
  return count;
}

async function clearResidentCredentialsAndPush(
  db: D1Database,
  residentId: string,
  email: string
): Promise<number> {
  const sessionsRevoked = await revokeResidentSessions(db, residentId);
  await db.prepare(`DELETE FROM auth_tokens WHERE email = ?`).bind(email).run();
  await db.prepare(`DELETE FROM push_subscriptions WHERE resident_id = ?`).bind(residentId).run();
  await db
    .prepare(
      `UPDATE notification_prefs
       SET email_enabled = 0, push_enabled = 0, sms_enabled = 0, updated_at = datetime('now')
       WHERE resident_id = ?`
    )
    .bind(residentId)
    .run();
  return sessionsRevoked;
}

export async function changeResidentRole(params: {
  db: D1Database;
  actor: ResidentRecord;
  targetResidentId: string;
  newRole: ResidentRole;
  reason: string;
  ipHash: string;
}): Promise<
  GovernanceActionResult<{
    residentId: string;
    fromRole: ResidentRole;
    toRole: ResidentRole;
    sessionsRevoked: number;
    selfDemoted: boolean;
  }>
> {
  const reason = params.reason.trim().slice(0, 400);
  if (reason.length < 4) {
    return { ok: false, status: 400, error: 'Enter a short reason (at least 4 characters) for the role change.' };
  }

  const target = await params.db
    .prepare(`SELECT * FROM residents WHERE id = ?`)
    .bind(params.targetResidentId)
    .first<ResidentRecord>();
  if (!target) {
    return { ok: false, status: 404, error: 'Resident not found.' };
  }
  if (target.status !== 'active') {
    return { ok: false, status: 409, error: 'Cannot change role of an archived resident. Restore them first.' };
  }
  if (target.role === params.newRole) {
    return { ok: false, status: 400, error: `Resident already holds the ${params.newRole} role.` };
  }

  if (target.role === 'admin' && params.newRole !== 'admin') {
    const otherAdmins = await countOtherActiveAdmins(params.db, [target.id]);
    if (otherAdmins < 1) {
      return {
        ok: false,
        status: 409,
        error: 'Cannot demote the last active admin. Promote another active resident to admin first.',
      };
    }
  }

  const updateRes = await params.db
    .prepare(
      `UPDATE residents
       SET role = ?, role_updated_at = datetime('now'), role_updated_by_resident_id = ?, updated_at = datetime('now')
       WHERE id = ? AND status = 'active'
         AND (? = 'admin' OR role != 'admin' OR (SELECT COUNT(*) FROM residents WHERE role = 'admin' AND status = 'active' AND id != ?) >= 1)`
    )
    .bind(params.newRole, params.actor.id, target.id, params.newRole, target.id)
    .run();

  if (!updateRes.meta || updateRes.meta.changes === 0) {
    return {
      ok: false,
      status: 409,
      error: 'Cannot demote the last active admin. Promote another active resident to admin first.',
    };
  }

  const isDemotion = ROLE_RANK[params.newRole] < ROLE_RANK[target.role];
  const sessionsRevoked = isDemotion ? await revokeResidentSessions(params.db, target.id) : 0;
  const selfDemoted = isDemotion && target.id === params.actor.id;

  await recordAuditEvent(params.db, {
    actorResidentId: params.actor.id,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: 'role.changed',
    targetType: 'resident',
    targetId: target.id,
    targetLabel: `${target.full_name} <${target.email}>`,
    reason,
    metadata: {
      fromRole: target.role,
      toRole: params.newRole,
      sessionsRevoked,
      selfTransition: target.id === params.actor.id,
    },
    ipHash: params.ipHash,
  });

  return {
    ok: true,
    residentId: target.id,
    fromRole: target.role,
    toRole: params.newRole,
    sessionsRevoked,
    selfDemoted,
  };
}

export async function revokeTargetResidentSessions(params: {
  db: D1Database;
  actor: ResidentRecord;
  targetResidentId: string;
  reason: string;
  ipHash: string;
}): Promise<GovernanceActionResult<{ residentId: string; sessionsRevoked: number; selfRevoked: boolean }>> {
  const reason = params.reason.trim().slice(0, 400);
  if (reason.length < 4) {
    return { ok: false, status: 400, error: 'Enter a short reason (at least 4 characters) to revoke sessions.' };
  }

  const target = await params.db
    .prepare(`SELECT * FROM residents WHERE id = ?`)
    .bind(params.targetResidentId)
    .first<ResidentRecord>();
  if (!target) {
    return { ok: false, status: 404, error: 'Resident not found.' };
  }

  const sessionsRevoked = await revokeResidentSessions(params.db, target.id);
  await params.db.prepare(`DELETE FROM auth_tokens WHERE email = ?`).bind(target.email).run();

  await recordAuditEvent(params.db, {
    actorResidentId: params.actor.id,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: 'session.revoked',
    targetType: 'resident',
    targetId: target.id,
    targetLabel: `${target.full_name} <${target.email}>`,
    reason,
    metadata: { sessionsRevoked },
    ipHash: params.ipHash,
  });

  return {
    ok: true,
    residentId: target.id,
    sessionsRevoked,
    selfRevoked: target.id === params.actor.id,
  };
}

export async function offboardResident(params: {
  db: D1Database;
  actor: ResidentRecord;
  targetResidentId: string;
  reason: string;
  ipHash: string;
  skipAudit?: boolean;
}): Promise<
  GovernanceActionResult<{
    residentId: string;
    householdId: string;
    householdArchived: boolean;
    sessionsRevoked: number;
  }>
> {
  const reason = params.reason.trim().slice(0, 400);
  if (reason.length < 4) {
    return { ok: false, status: 400, error: 'Enter a short reason (at least 4 characters) for offboarding.' };
  }

  const target = await params.db
    .prepare(`SELECT * FROM residents WHERE id = ?`)
    .bind(params.targetResidentId)
    .first<ResidentRecord>();
  if (!target) {
    return { ok: false, status: 404, error: 'Resident not found.' };
  }
  if (target.status !== 'active') {
    return { ok: false, status: 409, error: 'Resident is already archived.' };
  }

  if (target.role === 'admin') {
    const otherAdmins = await countOtherActiveAdmins(params.db, [target.id]);
    if (otherAdmins < 1) {
      return {
        ok: false,
        status: 409,
        error: 'Cannot offboard the last active admin. Promote another active resident to admin first.',
      };
    }
  }

  const previousRole = target.role;

  const offboardRes = await params.db
    .prepare(
      `UPDATE residents
       SET status = 'archived',
           role = 'resident',
           show_email = 0,
           show_phone = 0,
           archived_at = datetime('now'),
           archived_by_resident_id = ?,
           archived_reason = ?,
           updated_at = datetime('now')
       WHERE id = ? AND status = 'active'
         AND (role != 'admin' OR (SELECT COUNT(*) FROM residents WHERE role = 'admin' AND status = 'active' AND id != ?) >= 1)`
    )
    .bind(params.actor.id, reason, target.id, target.id)
    .run();

  if (!offboardRes.meta || offboardRes.meta.changes === 0) {
    return {
      ok: false,
      status: 409,
      error: 'Cannot offboard the last active admin. Promote another active resident to admin first.',
    };
  }

  const sessionsRevoked = await clearResidentCredentialsAndPush(params.db, target.id, target.email);

  const remainingActive = await params.db
    .prepare(`SELECT COUNT(*) AS cnt FROM residents WHERE household_id = ? AND status = 'active'`)
    .bind(target.household_id)
    .first<{ cnt: number }>();

  let householdArchived = false;
  if ((remainingActive?.cnt || 0) === 0) {
    await params.db
      .prepare(
        `UPDATE households
         SET status = 'archived',
             show_in_directory = 0,
             show_on_map = 0,
             show_email = 0,
             show_phone = 0,
             archived_at = datetime('now'),
             archived_reason = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(reason, target.household_id)
      .run();
    householdArchived = true;
  } else {
    await params.db
      .prepare(
        `UPDATE households
         SET show_email = CASE WHEN EXISTS(SELECT 1 FROM residents WHERE household_id = ? AND status = 'active' AND show_email = 1) THEN 1 ELSE 0 END,
             show_phone = CASE WHEN EXISTS(SELECT 1 FROM residents WHERE household_id = ? AND status = 'active' AND show_phone = 1) THEN 1 ELSE 0 END,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(target.household_id, target.household_id, target.household_id)
      .run();
  }

  if (!params.skipAudit) {
    await recordAuditEvent(params.db, {
      actorResidentId: params.actor.id,
      actorEmail: params.actor.email,
      actorRole: params.actor.role,
      action: 'resident.offboarded',
      targetType: 'resident',
      targetId: target.id,
      targetLabel: `${target.full_name} <${target.email}>`,
      reason,
      metadata: {
        previousRole,
        householdId: target.household_id,
        householdArchived,
        sessionsRevoked,
      },
      ipHash: params.ipHash,
    });
  }

  return {
    ok: true,
    residentId: target.id,
    householdId: target.household_id,
    householdArchived,
    sessionsRevoked,
  };
}

export async function offboardHousehold(params: {
  db: D1Database;
  actor: ResidentRecord;
  householdId: string;
  reason: string;
  ipHash: string;
}): Promise<GovernanceActionResult<{ householdId: string; archivedResidents: number; sessionsRevoked: number }>> {
  const reason = params.reason.trim().slice(0, 400);
  if (reason.length < 4) {
    return { ok: false, status: 400, error: 'Enter a short reason (at least 4 characters) to archive a household.' };
  }

  const household = await params.db
    .prepare(`SELECT * FROM households WHERE id = ?`)
    .bind(params.householdId)
    .first<HouseholdRecord>();
  if (!household) {
    return { ok: false, status: 404, error: 'Household not found.' };
  }
  if (household.status === 'archived') {
    return { ok: false, status: 409, error: 'Household is already archived.' };
  }

  const activeMembers = await params.db
    .prepare(`SELECT * FROM residents WHERE household_id = ? AND status = 'active'`)
    .bind(household.id)
    .all<ResidentRecord>();

  const activeIds = activeMembers.results.map((r) => r.id);
  const hasAdmin = activeMembers.results.some((r) => r.role === 'admin');
  if (hasAdmin) {
    const otherAdmins = await countOtherActiveAdmins(params.db, activeIds);
    if (otherAdmins < 1) {
      return {
        ok: false,
        status: 409,
        error: 'Cannot archive the household of the last active admin. Promote another admin first.',
      };
    }
  }

  let sessionsRevoked = 0;
  for (const member of activeMembers.results) {
    sessionsRevoked += await clearResidentCredentialsAndPush(params.db, member.id, member.email);
    await params.db
      .prepare(
        `UPDATE residents
         SET status = 'archived',
             role = 'resident',
             show_email = 0,
             show_phone = 0,
             archived_at = datetime('now'),
             archived_by_resident_id = ?,
             archived_reason = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(params.actor.id, reason, member.id)
      .run();
  }

  await params.db
    .prepare(
      `UPDATE households
       SET status = 'archived',
           show_in_directory = 0,
           show_on_map = 0,
           show_email = 0,
           show_phone = 0,
           archived_at = datetime('now'),
           archived_reason = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(reason, household.id)
    .run();

  await recordAuditEvent(params.db, {
    actorResidentId: params.actor.id,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: 'household.offboarded',
    targetType: 'household',
    targetId: household.id,
    targetLabel: `${household.display_name} (${household.address_line})`,
    reason,
    metadata: {
      archivedResidentIds: activeIds,
      archivedResidents: activeIds.length,
      sessionsRevoked,
    },
    ipHash: params.ipHash,
  });

  return {
    ok: true,
    householdId: household.id,
    archivedResidents: activeIds.length,
    sessionsRevoked,
  };
}

export async function restoreResident(params: {
  db: D1Database;
  actor: ResidentRecord;
  targetResidentId: string;
  reason: string;
  ipHash: string;
}): Promise<GovernanceActionResult<{ residentId: string; householdId: string }>> {
  const reason = params.reason.trim().slice(0, 400);
  if (reason.length < 4) {
    return { ok: false, status: 400, error: 'Enter a short reason (at least 4 characters) to restore a resident.' };
  }

  const target = await params.db
    .prepare(`SELECT * FROM residents WHERE id = ?`)
    .bind(params.targetResidentId)
    .first<ResidentRecord>();
  if (!target) {
    return { ok: false, status: 404, error: 'Resident not found.' };
  }
  if (target.status === 'active') {
    return { ok: false, status: 409, error: 'Resident is already active.' };
  }

  // Prevent a former occupant from being restored into a household that was later reassigned to new active occupants
  if (target.archived_at) {
    const newerOccupant = await params.db
      .prepare(
        `SELECT id FROM residents
         WHERE household_id = ? AND status = 'active' AND id != ? AND created_at > ?
         LIMIT 1`
      )
      .bind(target.household_id, target.id, target.archived_at)
      .first<{ id: string }>();
    if (newerOccupant) {
      return {
        ok: false,
        status: 409,
        error: 'This address now has newer active occupants. Add the resident to their current address instead of restoring onto this household.',
      };
    }
  }

  // Always restore as 'resident'; elevated roles must be granted intentionally
  await params.db
    .prepare(
      `UPDATE residents
       SET status = 'active',
           role = 'resident',
           show_email = 0,
           show_phone = 0,
           archived_at = NULL,
           archived_by_resident_id = NULL,
           archived_reason = '',
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(target.id)
    .run();

  await params.db
    .prepare(
      `UPDATE households
       SET status = 'active',
           archived_at = NULL,
           archived_reason = '',
           updated_at = datetime('now')
       WHERE id = ? AND status = 'archived'`
    )
    .bind(target.household_id)
    .run();

  await ensureNotificationPrefs(params.db, target.id);

  await recordAuditEvent(params.db, {
    actorResidentId: params.actor.id,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: 'resident.restored',
    targetType: 'resident',
    targetId: target.id,
    targetLabel: `${target.full_name} <${target.email}>`,
    reason,
    metadata: { householdId: target.household_id, restoredAsRole: 'resident' },
    ipHash: params.ipHash,
  });

  return { ok: true, residentId: target.id, householdId: target.household_id };
}

export async function applyHouseholdPrivacyOverride(params: {
  db: D1Database;
  actor: ResidentRecord;
  householdId: string;
  input: {
    showInDirectory?: boolean;
    showOnMap?: boolean;
    showEmail?: boolean;
    showPhone?: boolean;
    privacyLocked?: boolean;
    clearBioNote?: boolean;
    clearCommitteeRole?: boolean;
    reason?: string;
  };
  ipHash: string;
}): Promise<GovernanceActionResult<{ householdId: string }>> {
  const reason = (params.input.reason || '').trim().slice(0, 400);
  if (reason.length < 8) {
    return {
      ok: false,
      status: 400,
      error: 'Enter a specific reason (at least 8 characters) for a privacy override.',
    };
  }

  const hh = await params.db
    .prepare(`SELECT * FROM households WHERE id = ?`)
    .bind(params.householdId)
    .first<HouseholdRecord>();
  if (!hh) {
    return { ok: false, status: 404, error: 'Household not found.' };
  }

  // Enforce strict consent boundary: admins can suppress (false) or lock, never opt a household IN
  if (
    (params.input.showInDirectory === true && !hh.show_in_directory) ||
    (params.input.showOnMap === true && !hh.show_on_map) ||
    (params.input.showEmail === true && !hh.show_email) ||
    (params.input.showPhone === true && !hh.show_phone)
  ) {
    return {
      ok: false,
      status: 403,
      error:
        'Privacy consent boundary: admins can suppress visibility or lock listings, but only a household resident can opt in to share details.',
    };
  }

  const nextDir = params.input.showInDirectory === false ? 0 : hh.show_in_directory;
  const nextMap = params.input.showOnMap === false ? 0 : hh.show_on_map;
  const nextEmail = params.input.showEmail === false ? 0 : hh.show_email;
  const nextPhone = params.input.showPhone === false ? 0 : hh.show_phone;
  const nextLocked =
    params.input.privacyLocked !== undefined ? (params.input.privacyLocked ? 1 : 0) : hh.privacy_locked;
  const nextBio = params.input.clearBioNote ? '' : hh.bio_note;
  const nextCommittee = params.input.clearCommitteeRole ? '' : hh.committee_role;

  await params.db
    .prepare(
      `UPDATE households
       SET show_in_directory = ?,
           show_on_map = ?,
           show_email = ?,
           show_phone = ?,
           privacy_locked = ?,
           privacy_override_note = ?,
           bio_note = ?,
           committee_role = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(
      nextDir,
      nextMap,
      nextEmail,
      nextPhone,
      nextLocked,
      reason,
      nextBio,
      nextCommittee,
      hh.id
    )
    .run();

  if (params.input.showEmail === false) {
    await params.db
      .prepare(`UPDATE residents SET show_email = 0, updated_at = datetime('now') WHERE household_id = ?`)
      .bind(hh.id)
      .run();
  }
  if (params.input.showPhone === false) {
    await params.db
      .prepare(`UPDATE residents SET show_phone = 0, updated_at = datetime('now') WHERE household_id = ?`)
      .bind(hh.id)
      .run();
  }

  await recordAuditEvent(params.db, {
    actorResidentId: params.actor.id,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: 'privacy.overridden',
    targetType: 'household',
    targetId: hh.id,
    targetLabel: `${hh.display_name} (${hh.address_line})`,
    reason,
    metadata: {
      before: {
        showInDirectory: Boolean(hh.show_in_directory),
        showOnMap: Boolean(hh.show_on_map),
        showEmail: Boolean(hh.show_email),
        showPhone: Boolean(hh.show_phone),
        privacyLocked: Boolean(hh.privacy_locked),
      },
      after: {
        showInDirectory: Boolean(nextDir),
        showOnMap: Boolean(nextMap),
        showEmail: Boolean(nextEmail),
        showPhone: Boolean(nextPhone),
        privacyLocked: Boolean(nextLocked),
      },
      clearedFields: [
        ...(params.input.clearBioNote ? ['bioNote'] : []),
        ...(params.input.clearCommitteeRole ? ['committeeRole'] : []),
      ],
    },
    ipHash: params.ipHash,
  });

  return { ok: true, householdId: hh.id };
}

export function parseCsvRecords(csvText: string): string[][] {
  const clean = csvText.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) records.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) records.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) records.push(row);
  }
  return records;
}

export function parseCsvRows(csvText: string): { rows: ImportRowInput[]; warnings: CsvWarning[] } {
  const records = parseCsvRecords(csvText);
  if (records.length < 2) {
    return { rows: [], warnings: [] };
  }

  const headers = records[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));

  const findCol = (exactNames: string[], fallbackPred?: (h: string) => boolean): number => {
    for (const exact of exactNames) {
      const idx = headers.indexOf(exact);
      if (idx >= 0) return idx;
    }
    return fallbackPred ? headers.findIndex(fallbackPred) : -1;
  };

  const iFirst = findCol(['firstname', 'first']);
  const iLast = findCol(['lastname', 'last']);
  const iName = findCol(
    ['fullname', 'residentname', 'ownername', 'membername', 'name', 'resident', 'owner', 'member'],
    (h) => (h.includes('name') || h.includes('resident') || h.includes('owner')) && !h.includes('street') && !h.includes('household')
  );
  const iHousehold = findCol(['householdname', 'household', 'familyname', 'displayname']);
  const iEmail = findCol(
    ['email', 'emailaddress', 'primaryemail', 'residentemail', 'owneremail'],
    (h) => h.includes('email')
  );
  const iPhone = findCol(
    ['phone', 'phonenumber', 'cellphone', 'mobilephone', 'cell', 'mobile', 'tel', 'homephone'],
    (h) => h.includes('phone') || h.includes('cell') || h.includes('mobile') || h.includes('tel')
  );
  const iAddr = findCol(
    ['propertyaddress', 'streetaddress', 'neighborhoodaddress', 'siteaddress', 'physicaladdress', 'address', 'addressline', 'street'],
    (h) =>
      (h.includes('property') || h.includes('street') || h.includes('address')) &&
      !h.includes('email') &&
      !h.includes('mailing') &&
      !h.includes('billing')
  );
  const iLot = findCol(['lot', 'lotnumber', 'unit', 'unitnumber']);
  const iRole = findCol(['committeerole', 'committee', 'boardrole', 'role']);

  const rows: ImportRowInput[] = [];
  const warnings: CsvWarning[] = [];

  for (let r = 1; r < records.length && rows.length < MAX_CSV_ROWS; r++) {
    const cols = records[r];
    const fullName =
      iFirst >= 0 && iLast >= 0
        ? `${cols[iFirst] || ''} ${cols[iLast] || ''}`.trim()
        : (iName >= 0 ? cols[iName] : '') || '';
    const householdName = iHousehold >= 0 ? cols[iHousehold] || '' : '';
    const email = iEmail >= 0 ? cols[iEmail] || '' : '';
    const phone = iPhone >= 0 ? cols[iPhone] || '' : '';
    const address = iAddr >= 0 ? cols[iAddr] || '' : '';
    const lotNumber = iLot >= 0 ? cols[iLot] || '' : '';
    const committeeRole = iRole >= 0 ? cols[iRole] || '' : '';

    if (address || email || fullName || householdName) {
      rows.push({ fullName, householdName, email, phone, address, lotNumber, committeeRole });
    } else {
      warnings.push({ rowNumber: r + 1, reason: 'empty_row', detail: 'Row contained no usable columns.' });
    }
  }

  if (records.length - 1 > MAX_CSV_ROWS) {
    warnings.push({
      rowNumber: MAX_CSV_ROWS + 2,
      reason: 'row_limit',
      detail: `CSV truncated at ${MAX_CSV_ROWS} rows per batch.`,
    });
  }

  return { rows, warnings };
}

export async function analyzeDirectoryImport(params: {
  db: D1Database;
  inputRows: ImportRowInput[];
  initialVisibility: 'hidden' | 'directory';
  rawWarnings?: CsvWarning[];
  payloadText: string;
}): Promise<ImportPreviewResult> {
  const payloadDigest = await sha256Hex(params.payloadText);
  const warnings: CsvWarning[] = [...(params.rawWarnings || [])];

  const existingHouseholds = await params.db
    .prepare(`SELECT id, address_line, display_name, status, privacy_consented_at FROM households`)
    .all<{ id: string; address_line: string; display_name: string; status: string; privacy_consented_at: string | null }>();

  const hhByAddr = new Map<string, { id: string; display_name: string; status: string; privacy_consented_at: string | null }>();
  for (const h of existingHouseholds.results) {
    hhByAddr.set(h.address_line.toLowerCase(), h);
  }

  const existingResidents = await params.db
    .prepare(
      `SELECT r.id, r.household_id, r.full_name, r.email, r.phone, r.role, r.status, r.source, h.address_line
       FROM residents r
       JOIN households h ON h.id = r.household_id`
    )
    .all<{
      id: string;
      household_id: string;
      full_name: string;
      email: string;
      phone: string;
      role: ResidentRole;
      status: string;
      source: string;
      address_line: string;
    }>();

  const resByEmail = new Map<
    string,
    { id: string; household_id: string; full_name: string; email: string; phone: string; role: ResidentRole; status: string }
  >();
  for (const r of existingResidents.results) {
    resByEmail.set(r.email.toLowerCase(), r);
  }

  const simulatedNewHouseholds = new Set<string>();
  const seenCsvEmails = new Set<string>();
  const previewItems: PreviewItem[] = [];

  let newHouseholds = 0;
  let reactivatedHouseholds = 0;
  let existingHouseholdsCount = 0;
  let newResidents = 0;
  let updatedResidents = 0;
  let unchangedResidents = 0;
  let archivedMatches = 0;
  let skippedRows = 0;

  for (let idx = 0; idx < params.inputRows.length; idx++) {
    const row = params.inputRows[idx];
    const rowNumber = idx + 2;
    const rawAddr = (row.address || '').trim();
    const fullName = (row.fullName || row.householdName || '').trim();
    const email = normalizeEmail(row.email || '');
    const phone = normalizePhone(row.phone || '').slice(0, 30);

    if (!rawAddr || !fullName) {
      skippedRows++;
      warnings.push({
        rowNumber,
        reason: 'missing_required',
        detail: !rawAddr ? 'Missing street address.' : 'Missing neighbor or household name.',
      });
      previewItems.push({
        rowNumber,
        action: 'skip',
        fullName,
        email,
        addressLine: rawAddr,
        matchedStreet: false,
        note: !rawAddr ? 'Missing street address' : 'Missing name',
      });
      continue;
    }

    const geo = parseAndGeocodeAddress(rawAddr);
    if (!geo.matchedStreet) {
      warnings.push({
        rowNumber,
        reason: 'unrecognized_street',
        detail: `Address "${rawAddr}" did not match a configured neighborhood street; placed near neighborhood center.`,
      });
    }

    const addrKey = geo.addressLine.toLowerCase();
    const existingHh = hhByAddr.get(addrKey);
    let hhActionNote = 'Existing household';

    if (!existingHh && !simulatedNewHouseholds.has(addrKey)) {
      simulatedNewHouseholds.add(addrKey);
      newHouseholds++;
      hhActionNote =
        params.initialVisibility === 'hidden'
          ? 'New household (starts hidden until resident opts in)'
          : 'New household (visible in signed-in directory)';
    } else if (existingHh && existingHh.status === 'archived' && !simulatedNewHouseholds.has(addrKey)) {
      simulatedNewHouseholds.add(addrKey);
      reactivatedHouseholds++;
      hhActionNote = 'Reactivate archived address for new occupant';
    } else if (!simulatedNewHouseholds.has(addrKey)) {
      existingHouseholdsCount++;
      simulatedNewHouseholds.add(addrKey);
    }

    if (row.email && !isValidEmail(email)) {
      warnings.push({
        rowNumber,
        reason: 'invalid_email',
        detail: `Email "${row.email}" is invalid; household address will be tracked without login email.`,
      });
    }

    if (isValidEmail(email)) {
      if (seenCsvEmails.has(email)) {
        warnings.push({
          rowNumber,
          reason: 'duplicate_email',
          detail: `Duplicate email "${email}" in CSV; subsequent row merged/skipped.`,
        });
        unchangedResidents++;
        continue;
      }
      seenCsvEmails.add(email);

      const existingRes = resByEmail.get(email);
      if (!existingRes) {
        newResidents++;
        previewItems.push({
          rowNumber,
          action: existingHh
            ? existingHh.status === 'archived'
              ? 'reactivate_household'
              : 'add_resident'
            : 'add_household',
          fullName,
          email,
          addressLine: geo.addressLine,
          matchedStreet: geo.matchedStreet,
          note: `${hhActionNote}; add resident`,
        });
      } else if (existingRes.status === 'archived') {
        archivedMatches++;
        warnings.push({
          rowNumber,
          reason: 'archived_match',
          detail: `${email} is currently archived in D1 and will NOT be auto-restored by CSV import.`,
        });
        previewItems.push({
          rowNumber,
          action: 'archived_conflict',
          fullName,
          email,
          addressLine: geo.addressLine,
          matchedStreet: geo.matchedStreet,
          note: 'Archived resident in D1 (use Restore in Roster if moving back)',
        });
      } else if (phone && !existingRes.phone) {
        updatedResidents++;
        previewItems.push({
          rowNumber,
          action: 'update_resident',
          fullName,
          email,
          addressLine: geo.addressLine,
          matchedStreet: geo.matchedStreet,
          note: 'Fill missing phone number (privacy flags untouched)',
        });
      } else {
        unchangedResidents++;
        previewItems.push({
          rowNumber,
          action: 'unchanged',
          fullName,
          email,
          addressLine: geo.addressLine,
          matchedStreet: geo.matchedStreet,
          note: 'Already active in D1 (privacy flags untouched)',
        });
      }
    } else {
      previewItems.push({
        rowNumber,
        action: existingHh ? 'unchanged' : 'add_household',
        fullName,
        email: '',
        addressLine: geo.addressLine,
        matchedStreet: geo.matchedStreet,
        note: `${hhActionNote}; no login email`,
      });
    }
  }

  const missingFromCsv: MissingResidentCandidate[] = existingResidents.results
    .filter((r) => r.status === 'active' && !seenCsvEmails.has(r.email.toLowerCase()))
    .map((r) => ({
      id: r.id,
      householdId: r.household_id,
      fullName: r.full_name,
      email: r.email,
      addressLine: r.address_line,
      role: r.role,
      source: r.source,
    }));

  return {
    payloadDigest,
    initialVisibility: params.initialVisibility,
    summary: {
      totalParsedRows: params.inputRows.length,
      newHouseholds,
      reactivatedHouseholds,
      existingHouseholds: existingHouseholdsCount,
      newResidents,
      updatedResidents,
      unchangedResidents,
      archivedMatches,
      skippedRows,
      warningCount: warnings.length,
      missingFromCsvCount: missingFromCsv.length,
    },
    warnings: warnings.slice(0, 100),
    previewItems: previewItems.slice(0, 150),
    missingFromCsv,
  };
}

export async function executeDirectoryImport(params: {
  db: D1Database;
  actor: ResidentRecord;
  inputRows: ImportRowInput[];
  initialVisibility: 'hidden' | 'directory';
  archiveResidentIds?: string[];
  archiveReason?: string;
  payloadDigest: string;
  ipHash: string;
}): Promise<
  GovernanceActionResult<{
    processed: number;
    householdsUpserted: number;
    householdsReactivated: number;
    residentsUpserted: number;
    residentsUpdated: number;
    archivedMatchesSkipped: number;
    skipped: number;
    archivedMissingCount: number;
  }>
> {
  const archiveIds = Array.from(new Set((params.archiveResidentIds || []).filter(Boolean)));
  if (archiveIds.length > 0) {
    if (!isActiveFullAdmin(params.actor)) {
      return {
        ok: false,
        status: 403,
        error: 'Only a Site Admin can archive moved-out residents during directory sync.',
      };
    }
    const reason = (params.archiveReason || '').trim();
    if (reason.length < 4) {
      return {
        ok: false,
        status: 400,
        error: 'Provide a short reason (at least 4 characters) when archiving moved-out residents.',
      };
    }
    const remainingAdmins = await countOtherActiveAdmins(params.db, archiveIds);
    if (remainingAdmins < 1) {
      return {
        ok: false,
        status: 409,
        error: 'Cannot archive the last active admin during directory sync.',
      };
    }
  }

  const visFlag = params.initialVisibility === 'directory' ? 1 : 0;

  let householdsUpserted = 0;
  let householdsReactivated = 0;
  let residentsUpserted = 0;
  let residentsUpdated = 0;
  let archivedMatchesSkipped = 0;
  let skipped = 0;

  // Preload households and residents once to avoid N+1 D1 queries on large CSV imports
  const [existingHouseholdsRes, existingResidentsRes] = await Promise.all([
    params.db
      .prepare(`SELECT id, address_line, display_name, status, privacy_consented_at FROM households`)
      .all<{ id: string; address_line: string; display_name: string; status: string; privacy_consented_at: string | null }>(),
    params.db
      .prepare(`SELECT id, email, status, phone FROM residents`)
      .all<{ id: string; email: string; status: string; phone: string }>(),
  ]);

  const hhByAddr = new Map<string, { id: string; display_name: string; status: string; privacy_consented_at: string | null }>();
  for (const h of existingHouseholdsRes.results) {
    hhByAddr.set(h.address_line.trim().toLowerCase(), h);
  }
  const resByEmail = new Map<string, { id: string; status: string; phone: string }>();
  for (const r of existingResidentsRes.results) {
    resByEmail.set(r.email.trim().toLowerCase(), r);
  }

  const batchStmts: D1PreparedStatement[] = [];
  const asStr = (v: unknown): string => (typeof v === 'string' ? v : '');

  for (const row of params.inputRows) {
    if (!row || typeof row !== 'object') {
      skipped++;
      continue;
    }
    const email = normalizeEmail(asStr(row.email));
    const rawAddr = asStr(row.address).trim();
    const rawHhName = asStr(row.householdName).trim();
    const fullName = (asStr(row.fullName) || rawHhName).trim();
    const rawLot = asStr(row.lotNumber).trim() || null;
    const rawCommittee = asStr(row.committeeRole).trim().slice(0, 60);
    const rawPhone = asStr(row.phone).trim();
    if (!rawAddr || !fullName) {
      skipped++;
      continue;
    }

    const geo = parseAndGeocodeAddress(rawAddr);
    const addrKey = geo.addressLine.trim().toLowerCase();
    const existingHh = hhByAddr.get(addrKey);

    let householdId = existingHh?.id;
    if (!householdId) {
      householdId = randomId('hh');
      const displayName = (rawHhName || fullName).slice(0, 120);
      batchStmts.push(
        params.db
          .prepare(
            `INSERT INTO households
             (id, lot_number, street_number, street_name, address_line, lat, lng, display_name, committee_role,
              show_in_directory, show_on_map, show_phone, show_email, status, source, last_synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'active', 'enumerate_csv', datetime('now'))`
          )
          .bind(
            householdId,
            rawLot,
            geo.streetNumber,
            geo.streetName,
            geo.addressLine,
            geo.lat,
            geo.lng,
            displayName,
            rawCommittee,
            visFlag,
            visFlag
          )
      );
      hhByAddr.set(addrKey, { id: householdId, display_name: displayName, status: 'active', privacy_consented_at: null });
      householdsUpserted++;
    } else if (existingHh?.status === 'archived') {
      // Address changed hands: reset visibility/profile for incoming household without exposing emails before consent
      const displayName = (rawHhName || fullName).slice(0, 120);
      batchStmts.push(
        params.db
          .prepare(
            `UPDATE households
             SET status = 'active',
                 archived_at = NULL,
                 archived_reason = '',
                 display_name = ?,
                 committee_role = ?,
                 bio_note = '',
                 privacy_locked = 0,
                 privacy_override_note = '',
                 privacy_consented_at = NULL,
                 show_in_directory = ?,
                 show_on_map = ?,
                 show_phone = 0,
                 show_email = 0,
                 source = 'enumerate_csv',
                 last_synced_at = datetime('now'),
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(displayName, rawCommittee, visFlag, visFlag, householdId)
      );
      hhByAddr.set(addrKey, { id: householdId, display_name: displayName, status: 'active', privacy_consented_at: null });
      householdsReactivated++;
    } else {
      // Never overwrite resident privacy settings or custom consented display_name
      const nextDisplay =
        !existingHh?.privacy_consented_at && rawHhName && rawHhName !== existingHh?.display_name
          ? rawHhName.slice(0, 120)
          : existingHh?.display_name || fullName.slice(0, 120);
      batchStmts.push(
        params.db
          .prepare(
            `UPDATE households
             SET display_name = ?,
                 lot_number = COALESCE(NULLIF(lot_number, ''), ?),
                 last_synced_at = datetime('now'),
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(nextDisplay, rawLot, householdId)
      );
      if (existingHh) existingHh.display_name = nextDisplay;
    }

    if (isValidEmail(email)) {
      const existingRes = resByEmail.get(email);

      if (!existingRes) {
        const resId = randomId('res');
        const cleanPhone = normalizePhone(rawPhone).slice(0, 30);
        const unsubToken = randomHex(18);
        batchStmts.push(
          params.db
            .prepare(
              `INSERT INTO residents (id, household_id, full_name, email, phone, role, status, source, last_synced_at)
               VALUES (?, ?, ?, ?, ?, 'resident', 'active', 'enumerate_csv', datetime('now'))`
            )
            .bind(resId, householdId, fullName.slice(0, 120), email, cleanPhone),
          params.db
            .prepare(
              `INSERT OR IGNORE INTO notification_prefs (resident_id, preset, email_enabled, push_enabled, sms_enabled, unsubscribe_token)
               VALUES (?, 'balanced', 1, 0, 0, ?)`
            )
            .bind(resId, unsubToken)
        );
        resByEmail.set(email, { id: resId, status: 'active', phone: cleanPhone });
        residentsUpserted++;
      } else if (existingRes.status === 'archived') {
        archivedMatchesSkipped++;
      } else {
        const cleanPhone = rawPhone ? normalizePhone(rawPhone).slice(0, 30) : '';
        const shouldFillPhone = Boolean(cleanPhone && !existingRes.phone);
        batchStmts.push(
          params.db
            .prepare(
              `UPDATE residents
               SET phone = COALESCE(NULLIF(phone, ''), ?),
                   last_synced_at = datetime('now'),
                   updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(cleanPhone, existingRes.id)
        );
        if (shouldFillPhone) {
          existingRes.phone = cleanPhone;
          residentsUpdated++;
        }
      }
    }
  }

  for (let i = 0; i < batchStmts.length; i += 50) {
    await params.db.batch(batchStmts.slice(i, i + 50));
  }

  let archivedMissingCount = 0;
  const archivedLabels: string[] = [];
  if (archiveIds.length > 0) {
    const reason = (params.archiveReason || 'Enumerate directory sync offboarding').trim().slice(0, 400);
    for (const id of archiveIds) {
      const res = await offboardResident({
        db: params.db,
        actor: params.actor,
        targetResidentId: id,
        reason,
        ipHash: params.ipHash,
      });
      if (res.ok) {
        archivedMissingCount++;
        archivedLabels.push(id);
      }
    }
  }

  await recordAuditEvent(params.db, {
    actorResidentId: params.actor.id,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    action: 'directory.imported',
    targetType: 'directory',
    targetId: params.payloadDigest.slice(0, 16),
    targetLabel: `${params.inputRows.length} CSV rows (${params.initialVisibility})`,
    reason: archiveIds.length > 0 ? (params.archiveReason || 'Enumerate CSV sync') : 'Enumerate CSV sync',
    metadata: {
      processed: params.inputRows.length,
      initialVisibility: params.initialVisibility,
      householdsUpserted,
      householdsReactivated,
      residentsUpserted,
      residentsUpdated,
      archivedMatchesSkipped,
      skipped,
      archivedMissingCount,
      archivedIds: archivedLabels,
      payloadDigest: params.payloadDigest,
    },
    ipHash: params.ipHash,
  });

  return {
    ok: true,
    processed: params.inputRows.length,
    householdsUpserted,
    householdsReactivated,
    residentsUpserted,
    residentsUpdated,
    archivedMatchesSkipped,
    skipped,
    archivedMissingCount,
  };
}

export async function listAuditLogs(
  db: D1Database,
  options: { action?: string; limit?: number; offset?: number }
): Promise<AuditLogRecord[]> {
  const limit = Math.min(200, Math.max(1, options.limit || 50));
  const offset = Math.max(0, options.offset || 0);
  const action = (options.action || '').trim();

  if (action) {
    const res = await db
      .prepare(
        `SELECT id, actor_resident_id, actor_email, actor_role, action, target_type, target_id, target_label, reason, metadata_json, created_at
         FROM admin_audit_log
         WHERE action = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`
      )
      .bind(action, limit, offset)
      .all<AuditLogRecord>();
    return res.results;
  }

  const res = await db
    .prepare(
      `SELECT id, actor_resident_id, actor_email, actor_role, action, target_type, target_id, target_label, reason, metadata_json, created_at
       FROM admin_audit_log
       ORDER BY created_at DESC, rowid DESC
       LIMIT ? OFFSET ?`
    )
    .bind(limit, offset)
    .all<AuditLogRecord>();
  return res.results;
}
