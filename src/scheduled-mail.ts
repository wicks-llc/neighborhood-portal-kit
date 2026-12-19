import type { SiteConfig } from './config-types';
import { randomHex } from './crypto';
import { escapeHtml, sendEmail } from './delivery';
import { SITE_CONFIG } from './generated/site-config';
import type { UpdateCategory, WorkerEnv } from './types';

/** Saturday 14:00 UTC (9 AM Eastern in winter, 10 AM in summer). Must match `triggers.crons` in wrangler config. */
export const DIGEST_CRON = '0 14 * * 6';
/** Daily maintenance cron: D1 hygiene plus starting the next dues reminder Workflow when it is due. */
export const DAILY_CRON = '17 3 * * *';
/**
 * One cron that does both jobs, for accounts on the Workers Free plan (5 cron triggers per account).
 * Runs the daily work every day at 14:00 UTC and the weekly digest when that day is a Saturday.
 */
export const COMBINED_CRON = '0 14 * * *';

/** True when a cron firing should send the weekly digest. */
export function cronRunsDigest(cron: string, scheduledTime: number): boolean {
  if (cron === DIGEST_CRON) return true;
  return cron === COMBINED_CRON && new Date(scheduledTime).getUTCDay() === 6;
}

/** True when a cron firing should run daily maintenance and the dues check. */
export function cronRunsDaily(cron: string): boolean {
  return cron === DAILY_CRON || cron === COMBINED_CRON;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Time zone helpers (no dependencies: Intl only)
// ---------------------------------------------------------------------------

/** Calendar date (YYYY-MM-DD) of `now` in `timeZone`. */
export function localDateString(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function tzOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return asUtc - utcMs;
}

/** UTC epoch ms for `hour`:00 local time on `date` (YYYY-MM-DD) in `timeZone`, DST-aware. */
export function zonedTimeToUtcMs(date: string, hour: number, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, hour, 0, 0);
  const first = guess - tzOffsetMs(guess, timeZone);
  return guess - tzOffsetMs(first, timeZone);
}

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Shared email shell (matches the login and update emails)
// ---------------------------------------------------------------------------

function renderShell(config: SiteConfig, origin: string, heading: string, innerHtml: string, footerHtml: string): string {
  const p = config.theme?.light || {};
  const bg = p.bg || '#F3F6FA';
  const paper = p.paper || '#FFFFFF';
  const line = p.line || '#D2DFEC';
  const ink = p.ink || '#0B253C';
  const muted = p.muted || '#4A6073';
  const primary = p.navy || '#0C3B60';
  return `
<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:${bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:${ink};">
  <div style="max-width:580px;margin:0 auto;background:${paper};border:1px solid ${line};border-radius:10px;padding:28px;">
    <h1 style="margin:0 0 14px;font-size:21px;color:${primary};">${escapeHtml(heading)}</h1>
    ${innerHtml}
    <p style="margin:22px 0 0;">
      <a href="${escapeHtml(origin)}" style="display:inline-block;background:${primary};color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;padding:10px 18px;border-radius:7px;">Open ${escapeHtml(config.name)}</a>
    </p>
    <hr style="border:0;border-top:1px solid ${line};margin:24px 0 14px;">
    <p style="margin:0;font-size:12px;color:${muted};line-height:1.5;">${footerHtml}</p>
  </div>
</body>
</html>`.trim();
}

function para(config: SiteConfig, text: string): string {
  const body = config.theme?.light?.body || '#23384A';
  return `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${body};">${escapeHtml(text)}</p>`;
}

function unsubscribeFooter(config: SiteConfig, origin: string, unsubscribeUrl: string, why: string): string {
  const primary = config.theme?.light?.navy || '#0C3B60';
  return `${escapeHtml(why)} <a href="${escapeHtml(origin)}/#alerts" style="color:${primary};">Change your email settings</a> or <a href="${escapeHtml(unsubscribeUrl)}" style="color:${primary};">unsubscribe from all emails in one click</a>.`;
}

interface Recipient {
  resident_id: string;
  email: string;
  unsubscribe_token: string | null;
}

/** Makes sure each recipient has an unsubscribe token, returning the statements that create missing ones. */
function ensureUnsubTokens(env: WorkerEnv, rows: Recipient[]): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  for (const r of rows) {
    if (r.unsubscribe_token) continue;
    r.unsubscribe_token = randomHex(18);
    stmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO notification_prefs (resident_id, preset, email_enabled, push_enabled, sms_enabled, unsubscribe_token)
         VALUES (?, 'balanced', 1, 0, 0, ?)`
      ).bind(r.resident_id, r.unsubscribe_token)
    );
  }
  return stmts;
}

function listUnsubscribeHeaders(unsubUrl: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${unsubUrl}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

function originOf(env: WorkerEnv): string {
  return (env.PUBLIC_ORIGIN || SITE_CONFIG.origin).replace(/\/+$/, '');
}

function timeZoneOf(env: WorkerEnv, config: SiteConfig): string {
  return env.TIMEZONE || config.timezone || 'America/New_York';
}

// ---------------------------------------------------------------------------
// Weekly digest
// ---------------------------------------------------------------------------

export interface DigestUpdate {
  title: string;
  summary: string;
  category: UpdateCategory;
  published_at: string;
  is_official: number;
}

export function buildDigestEmail(
  origin: string,
  updates: DigestUpdate[],
  duesLine: string | null,
  unsubscribeUrl: string,
  config: SiteConfig = SITE_CONFIG
): { subject: string; text: string; html: string } {
  const count = updates.length;
  const subject = `${config.shortName} this week: ${count} ${count === 1 ? 'update' : 'updates'}`;
  const muted = config.theme?.light?.muted || '#4A6073';
  const ink = config.theme?.light?.ink || '#0B253C';
  const portalName = config.officialPortal?.name || 'your official HOA portal';
  const label = (u: DigestUpdate) =>
    u.category === 'urgent' ? 'Urgent' : u.category === 'seasonal' ? 'Seasonal' : u.is_official ? 'Board' : 'Neighbor';

  const textLines = [
    `Here's what went up on ${config.name} in the past week.`,
    '',
    ...updates.flatMap((u) => [`${label(u)}: ${u.title}`, u.summary, '']),
    ...(duesLine ? [duesLine, ''] : []),
    `Read everything: ${origin}/#season`,
    `Official rules and notices stay in ${portalName}.`,
    '',
    `Change email settings: ${origin}/#alerts`,
    `Unsubscribe from all emails: ${unsubscribeUrl}`,
  ];

  const items = updates
    .map(
      (u) =>
        `<div style="margin:0 0 16px;"><p style="margin:0 0 4px;font-size:12px;color:${muted};">${escapeHtml(label(u))}</p><p style="margin:0 0 4px;font-size:16px;font-weight:600;color:${ink};">${escapeHtml(u.title)}</p>${para(config, u.summary)}</div>`
    )
    .join('');
  const html = renderShell(
    config,
    origin,
    `${config.shortName} this week`,
    para(config, `Here's what went up on ${config.name} in the past week. Official rules and notices stay in ${portalName}.`) +
      items +
      (duesLine ? para(config, duesLine) : ''),
    unsubscribeFooter(config, origin, unsubscribeUrl, "You're getting this because you turned on the weekly digest.")
  );
  return { subject, text: textLines.join('\n'), html };
}

export interface DigestRunResult {
  weekKey: string;
  skipped: 'disabled' | 'already_sent' | 'no_updates' | null;
  updateCount: number;
  sent: number;
  failed: number;
}

export async function runWeeklyDigest(env: WorkerEnv, now = new Date(), config: SiteConfig = SITE_CONFIG): Promise<DigestRunResult> {
  const tz = timeZoneOf(env, config);
  const weekKey = localDateString(now, tz);
  const result: DigestRunResult = { weekKey, skipped: null, updateCount: 0, sent: 0, failed: 0 };
  if (!config.digest?.enabled) return { ...result, skipped: 'disabled' };

  const claimed = await env.DB.prepare(
    `INSERT INTO digest_runs (week_key) VALUES (?) ON CONFLICT(week_key) DO NOTHING RETURNING week_key`
  )
    .bind(weekKey)
    .first<{ week_key: string }>();
  if (!claimed) return { ...result, skipped: 'already_sent' };

  const since = new Date(now.getTime() - 7 * DAY_MS).toISOString().replace('T', ' ').slice(0, 19);
  const [updatesRes, recipientsRes] = await Promise.all([
    env.DB.prepare(
      `SELECT title, summary, category, published_at, is_official FROM updates
       WHERE published_at >= ? ORDER BY published_at DESC LIMIT 12`
    )
      .bind(since)
      .all<DigestUpdate>(),
    env.DB.prepare(
      `SELECT r.id AS resident_id, r.email, p.unsubscribe_token
       FROM residents r JOIN notification_prefs p ON p.resident_id = r.id
       WHERE r.status = 'active' AND p.email_enabled = 1 AND p.weekly_digest = 1`
    ).all<Recipient>(),
  ]);
  const updates = updatesRes.results;
  result.updateCount = updates.length;
  if (updates.length === 0) {
    // Quiet weeks send nothing: an empty digest is noise.
    await env.DB.prepare(`UPDATE digest_runs SET update_count = 0 WHERE week_key = ?`).bind(weekKey).run();
    return { ...result, skipped: 'no_updates' };
  }

  const origin = originOf(env);
  const duesLine = upcomingDuesLine(now, tz, config);
  const tokenStmts = ensureUnsubTokens(env, recipientsRes.results);
  if (tokenStmts.length) await env.DB.batch(tokenStmts);

  for (const r of recipientsRes.results) {
    const unsubUrl = `${origin}/api/notifications/unsubscribe?token=${encodeURIComponent(r.unsubscribe_token!)}`;
    const mail = buildDigestEmail(origin, updates, duesLine, unsubUrl, config);
    const out = await sendEmail(env, { to: r.email, ...mail, headers: listUnsubscribeHeaders(unsubUrl) });
    if (out.status === 'failed') result.failed++;
    else result.sent++;
  }
  await env.DB.prepare(`UPDATE digest_runs SET update_count = ?, sent_count = ?, failed_count = ? WHERE week_key = ?`)
    .bind(result.updateCount, result.sent, result.failed, weekKey)
    .run();
  return result;
}

// ---------------------------------------------------------------------------
// Dues reminders (scheduled by a Workflow; see src/dues-workflow.ts)
// ---------------------------------------------------------------------------

/** Next due date (YYYY-MM-DD) on or after today's local date for a recurring MM-DD. */
export function nextDueDate(now: Date, dueMonthDay: string, timeZone: string): string {
  const today = localDateString(now, timeZone);
  const year = Number(today.slice(0, 4));
  const thisYear = `${year}-${dueMonthDay}`;
  return thisYear >= today ? thisYear : `${year + 1}-${dueMonthDay}`;
}

export interface DuesReminderPlanItem {
  daysBefore: number;
  sendAtMs: number;
}

/** Reminder send times, earliest first. */
export function planDuesReminders(dueDate: string, daysBefore: number[], sendHourLocal: number, timeZone: string): DuesReminderPlanItem[] {
  const uniq = [...new Set(daysBefore.filter((d) => Number.isInteger(d) && d >= 0 && d <= 90))].sort((a, b) => b - a);
  return uniq.map((d) => ({ daysBefore: d, sendAtMs: zonedTimeToUtcMs(addDays(dueDate, -d), sendHourLocal, timeZone) }));
}

function formatDueDate(dueDate: string): string {
  const [y, m, d] = dueDate.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.UTC(y, m - 1, d))
  );
}

function upcomingDuesLine(now: Date, timeZone: string, config: SiteConfig): string | null {
  const dues = config.duesReminders;
  if (!dues?.enabled) return null;
  const due = nextDueDate(now, dues.dueMonthDay, timeZone);
  const daysLeft = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${localDateString(now, timeZone)}T00:00:00Z`)) / DAY_MS);
  if (daysLeft > 21) return null;
  return `${dues.label} are due ${formatDueDate(due)}. Check your balance in ${config.officialPortal?.name || 'the official portal'}.`;
}

export function buildDuesReminderEmail(
  origin: string,
  dueDate: string,
  daysBefore: number,
  unsubscribeUrl: string,
  config: SiteConfig = SITE_CONFIG
): { subject: string; text: string; html: string } {
  const dues = config.duesReminders!;
  const portalName = config.officialPortal?.name || 'the official HOA portal';
  const payUrl = dues.payUrl || config.officialPortal?.accountUrl || origin;
  const when = formatDueDate(dueDate);
  const lead = daysBefore === 0 ? `${dues.label} are due today, ${when}.` : `${dues.label} are due ${when}, ${daysBefore === 1 ? 'tomorrow' : `in ${daysBefore} days`}.`;
  const subject = `Reminder: ${dues.label} due ${when}`;
  const neighborNote = `This is a friendly reminder from your neighbor-run site. It doesn't know your balance. Your invoice and any official notices are in ${portalName}.`;
  const primary = config.theme?.light?.navy || '#0C3B60';

  const text = [
    lead,
    '',
    ...(dues.note ? [dues.note, ''] : []),
    `Check your balance or pay in ${portalName}: ${payUrl}`,
    '',
    neighborNote,
    '',
    `Change email settings: ${origin}/#alerts`,
    `Unsubscribe from all emails: ${unsubscribeUrl}`,
  ].join('\n');

  const html = renderShell(
    config,
    origin,
    subject,
    para(config, lead) +
      (dues.note ? para(config, dues.note) : '') +
      `<p style="margin:0 0 14px;font-size:15px;"><a href="${escapeHtml(payUrl)}" style="color:${primary};font-weight:600;">Check your balance in ${escapeHtml(portalName)}</a></p>` +
      para(config, neighborNote),
    unsubscribeFooter(config, origin, unsubscribeUrl, "You're getting this because email alerts are on.")
  );
  return { subject, text, html };
}

export interface DuesSendResult {
  sent: number;
  failed: number;
  alreadySent: number;
}

/**
 * Sends one reminder round. Each resident is claimed in `dues_reminder_sends` before the email
 * goes out, so a retried Workflow step skips anyone already handled.
 */
export async function sendDuesReminderRound(
  env: WorkerEnv,
  cycleId: string,
  dueDate: string,
  daysBefore: number,
  config: SiteConfig = SITE_CONFIG
): Promise<DuesSendResult> {
  const result: DuesSendResult = { sent: 0, failed: 0, alreadySent: 0 };
  if (!config.duesReminders?.enabled) return result;
  const origin = originOf(env);
  const recipients = await env.DB.prepare(
    `SELECT r.id AS resident_id, r.email, p.unsubscribe_token
     FROM residents r LEFT JOIN notification_prefs p ON p.resident_id = r.id
     WHERE r.status = 'active' AND COALESCE(p.email_enabled, 1) = 1`
  ).all<Recipient>();
  const tokenStmts = ensureUnsubTokens(env, recipients.results);
  if (tokenStmts.length) await env.DB.batch(tokenStmts);

  const claimStmt = env.DB.prepare(
    `INSERT INTO dues_reminder_sends (cycle_id, days_before, resident_id) VALUES (?, ?, ?)
     ON CONFLICT DO NOTHING RETURNING resident_id`
  );
  const doneStmt = env.DB.prepare(
    `UPDATE dues_reminder_sends SET status = ?, detail = ? WHERE cycle_id = ? AND days_before = ? AND resident_id = ?`
  );
  for (const r of recipients.results) {
    const claim = await claimStmt.bind(cycleId, daysBefore, r.resident_id).first<{ resident_id: string }>();
    if (!claim) {
      result.alreadySent++;
      continue;
    }
    const unsubUrl = `${origin}/api/notifications/unsubscribe?token=${encodeURIComponent(r.unsubscribe_token!)}`;
    const mail = buildDuesReminderEmail(origin, dueDate, daysBefore, unsubUrl, config);
    const out = await sendEmail(env, { to: r.email, ...mail, headers: listUnsubscribeHeaders(unsubUrl) });
    if (out.status === 'failed') result.failed++;
    else result.sent++;
    await doneStmt.bind(out.status, out.detail.slice(0, 200), cycleId, daysBefore, r.resident_id).run();
  }
  return result;
}

/** Workflows can start this many days before the first reminder; the sleep in between is free. */
const DUES_START_WINDOW_DAYS = 3;

export interface DuesCycleStart {
  started: boolean;
  cycleId: string | null;
  reason: string;
}

/**
 * Called from the daily cron. Claims the cycle in D1, then creates a Workflow instance with the
 * same id, so each due date gets exactly one Workflow even if the cron fires twice.
 */
export async function maybeStartDuesCycle(env: WorkerEnv, now = new Date(), config: SiteConfig = SITE_CONFIG): Promise<DuesCycleStart> {
  const dues = config.duesReminders;
  if (!dues?.enabled) return { started: false, cycleId: null, reason: 'disabled' };
  if (!env.DUES_WORKFLOW) return { started: false, cycleId: null, reason: 'no_workflow_binding' };
  const tz = timeZoneOf(env, config);
  const dueDate = nextDueDate(now, dues.dueMonthDay, tz);
  const plan = planDuesReminders(dueDate, dues.daysBefore, dues.sendHourLocal, tz);
  if (plan.length === 0) return { started: false, cycleId: null, reason: 'no_reminders_configured' };
  if (now.getTime() < plan[0].sendAtMs - DUES_START_WINDOW_DAYS * DAY_MS) {
    return { started: false, cycleId: null, reason: 'not_yet' };
  }
  const cycleId = `dues-${dueDate}`;
  const claimed = await env.DB.prepare(
    `INSERT INTO dues_cycles (cycle_id, due_date, workflow_instance_id) VALUES (?, ?, ?)
     ON CONFLICT(cycle_id) DO NOTHING RETURNING cycle_id`
  )
    .bind(cycleId, dueDate, cycleId)
    .first<{ cycle_id: string }>();
  if (!claimed) return { started: false, cycleId, reason: 'already_started' };
  try {
    await env.DUES_WORKFLOW.create({ id: cycleId, params: { cycleId, dueDate } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/already exists/i.test(msg)) {
      // Release the claim so tomorrow's cron tries again.
      await env.DB.prepare(`DELETE FROM dues_cycles WHERE cycle_id = ?`).bind(cycleId).run();
      throw err;
    }
  }
  return { started: true, cycleId, reason: 'created' };
}
