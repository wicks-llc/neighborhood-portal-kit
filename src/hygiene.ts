import type { WorkerEnv } from './types';

export interface CleanupStats {
  authTokensDeleted: number;
  sessionsDeleted: number;
  rateLimitsDeleted: number;
  deliveryLogsDeleted: number;
  boardInboxLogsDeleted: number;
  durationMs: number;
}

/**
 * Prunes expired auth tokens, expired sessions, stale rate-limit buckets,
 * and delivery logs older than 90 days in a single D1 batch.
 */
export async function cleanupDatabase(env: WorkerEnv): Promise<CleanupStats> {
  const startedAt = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM auth_tokens
       WHERE expires_at < datetime('now', '-1 day')
          OR (consumed_at IS NOT NULL AND consumed_at < datetime('now', '-1 day'))`
    ),
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < datetime('now')`),
    env.DB.prepare(`DELETE FROM rate_limits WHERE window_start < datetime('now', '-1 day')`),
    env.DB.prepare(`DELETE FROM delivery_log WHERE created_at < datetime('now', '-90 days')`),
    env.DB.prepare(`DELETE FROM board_inbox_log WHERE received_at < datetime('now', '-90 days')`),
    env.DB.prepare(`DELETE FROM dues_reminder_sends WHERE created_at < datetime('now', '-400 days')`),
  ]);

  return {
    authTokensDeleted: results[0]?.meta?.changes ?? 0,
    sessionsDeleted: results[1]?.meta?.changes ?? 0,
    rateLimitsDeleted: results[2]?.meta?.changes ?? 0,
    deliveryLogsDeleted: results[3]?.meta?.changes ?? 0,
    boardInboxLogsDeleted: results[4]?.meta?.changes ?? 0,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Non-blocking opportunistic cleanup triggered during login flows so hygiene
 * still runs even before a scheduled cron invocation.
 */
export async function opportunisticAuthCleanup(env: WorkerEnv): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM auth_tokens WHERE expires_at < datetime('now', '-1 day')`),
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < datetime('now')`),
    env.DB.prepare(`DELETE FROM rate_limits WHERE window_start < datetime('now', '-1 day')`),
  ]);
}
