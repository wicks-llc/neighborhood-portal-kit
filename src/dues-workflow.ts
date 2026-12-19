import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { SITE_CONFIG } from './generated/site-config';
import { planDuesReminders, sendDuesReminderRound } from './scheduled-mail';
import type { DuesWorkflowParams, WorkerEnv } from './types';

/** A reminder whose send time passed more than this long ago is skipped instead of sent late. */
const LATE_GRACE_MS = 12 * 60 * 60 * 1000;

/**
 * One instance per dues cycle (id `dues-YYYY-MM-DD`). It sleeps until each reminder time and
 * sends one round per step. Sleeping Workflows are not billed for wall time, and each step's
 * result is persisted, so a deploy or restart mid-cycle resumes where it left off.
 */
export class DuesReminderWorkflow extends WorkflowEntrypoint<WorkerEnv, DuesWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<DuesWorkflowParams>>, step: WorkflowStep) {
    const { cycleId, dueDate } = event.payload;
    const dues = SITE_CONFIG.duesReminders;
    if (!dues?.enabled) return { cycleId, rounds: [] };
    const tz = this.env.TIMEZONE || SITE_CONFIG.timezone || 'America/New_York';
    const plan = planDuesReminders(dueDate, dues.daysBefore, dues.sendHourLocal, tz);
    const rounds: Array<{ daysBefore: number; sent: number; failed: number; skipped?: string }> = [];

    for (const item of plan) {
      const startedAt = await step.do(`check ${item.daysBefore}d`, async () => Date.now());
      if (startedAt > item.sendAtMs + LATE_GRACE_MS) {
        rounds.push({ daysBefore: item.daysBefore, sent: 0, failed: 0, skipped: 'past' });
        continue;
      }
      if (startedAt < item.sendAtMs) {
        await step.sleepUntil(`wait until ${item.daysBefore}d before`, item.sendAtMs);
      }
      const out = await step.do(
        `send ${item.daysBefore}d reminder`,
        { retries: { limit: 3, delay: '5 minutes', backoff: 'exponential' }, timeout: '10 minutes' },
        async () => sendDuesReminderRound(this.env, cycleId, dueDate, item.daysBefore)
      );
      rounds.push({ daysBefore: item.daysBefore, sent: out.sent, failed: out.failed });
    }
    return { cycleId, rounds };
  }
}
