import { hmacSha256Hex, randomId, sha256Hex } from './crypto';
import { escapeHtml, sanitizeHeaderLine, sendEmail } from './delivery';
import type { WorkerEnv } from './types';

/** Header stamped on forwarded copies; a message that already carries it is a loop and is refused. */
export const BOARD_INBOX_HEADER = 'X-Portal-Board-Inbox';
export const BOARD_INBOX_MAX_BYTES = 15 * 1024 * 1024;
/** Most messages one sender can push through the inbox per hour. */
export const BOARD_INBOX_SENDER_LIMIT_PER_HOUR = 10;

/** The subset of Cloudflare's ForwardableEmailMessage this handler uses (keeps tests simple). */
export interface InboundEmail {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
}

export interface BoardInboxOutcome {
  outcome: 'forwarded' | 'partial' | 'rejected';
  reason: string;
  forwarded: number;
  failed: number;
}

async function senderHash(env: WorkerEnv, from: string): Promise<string> {
  const value = `board_inbox:${from.trim().toLowerCase()}`;
  const secret = (env.SESSION_SECRET || '').trim();
  return secret.length >= 32 ? hmacSha256Hex(secret, value) : sha256Hex(value);
}

/**
 * Email Routing sends mail for BOARD_INBOX_ADDRESS to this Worker, which forwards it to every
 * active board member and admin on the roster. Changing someone's role or offboarding them
 * changes who gets board mail, with no separate forwarding list to keep in sync.
 *
 * Cloudflare only forwards to destination addresses verified in Email Routing. Anyone whose
 * forward fails gets a short notice through the send_email binding instead, so a missing
 * verification shows up right away rather than as silently lost mail.
 */
export async function handleBoardInboxEmail(message: InboundEmail, env: WorkerEnv): Promise<BoardInboxOutcome> {
  const inbox = (env.BOARD_INBOX_ADDRESS || '').trim().toLowerCase();
  const reject = async (reason: string, publicReason: string): Promise<BoardInboxOutcome> => {
    message.setReject(publicReason);
    await logInbox(env, message, 'rejected:' + reason, 0, 0);
    return { outcome: 'rejected', reason, forwarded: 0, failed: 0 };
  };

  if (!inbox) return reject('inbox_disabled', 'This address is not accepting mail.');
  if (message.to.trim().toLowerCase() !== inbox) return reject('unknown_address', 'No such mailbox here.');
  if (message.headers.has(BOARD_INBOX_HEADER)) return reject('loop', 'Mail loop detected.');
  if (message.rawSize > BOARD_INBOX_MAX_BYTES) return reject('too_large', 'Message is too large. Please send files as links.');

  const hash = await senderHash(env, message.from);
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM board_inbox_log WHERE sender_hash = ? AND received_at > datetime('now', '-1 hour')`
  )
    .bind(hash)
    .first<{ cnt: number }>();
  if ((recent?.cnt ?? 0) >= BOARD_INBOX_SENDER_LIMIT_PER_HOUR) {
    return reject('rate_limited', 'Too many messages from this sender. Please try again later.');
  }

  const board = await env.DB.prepare(
    `SELECT email FROM residents WHERE role IN ('admin', 'board') AND status = 'active' ORDER BY role, email`
  ).all<{ email: string }>();
  const recipients = [...new Set(board.results.map((r) => r.email.trim().toLowerCase()))].filter((e) => e && e !== inbox);
  if (recipients.length === 0) return reject('no_board_members', 'This mailbox is temporarily unavailable.');

  let forwarded = 0;
  const failedRecipients: string[] = [];
  for (const rcpt of recipients) {
    try {
      await message.forward(rcpt, new Headers({ [BOARD_INBOX_HEADER]: '1' }));
      forwarded++;
    } catch {
      failedRecipients.push(rcpt);
    }
  }

  if (forwarded === 0) {
    // Bounce so the sender knows it didn't land, instead of dropping it.
    message.setReject('This mailbox is temporarily unavailable. Please try again later.');
  }

  const subject = sanitizeHeaderLine(message.headers.get('subject') || '').slice(0, 160);
  const inboxLabel = env.BOARD_INBOX_ADDRESS || inbox;
  const deliveryNote =
    forwarded > 0
      ? `${forwarded} other board ${forwarded === 1 ? 'member' : 'members'} received it.`
      : 'No board member received it, so the sender got a bounce.';
  for (const rcpt of failedRecipients) {
    await sendEmail(env, {
      to: rcpt,
      subject: `A message to ${inboxLabel} couldn't be forwarded to you`,
      text: [
        `Someone wrote to ${inboxLabel}${subject ? ` with the subject "${subject}"` : ''}, but Cloudflare wouldn't forward it to this address.`,
        '',
        `Cloudflare only forwards to addresses verified in Email Routing. Ask a site admin to add ${rcpt} under Email Routing > Destination addresses, then click the confirmation link Cloudflare sends you.`,
        '',
        deliveryNote,
      ].join('\n'),
      html: `<p>Someone wrote to ${escapeHtml(inboxLabel)}${subject ? ` with the subject &ldquo;${escapeHtml(subject)}&rdquo;` : ''}, but Cloudflare wouldn't forward it to this address.</p><p>Cloudflare only forwards to addresses verified in Email Routing. Ask a site admin to add this address under Email Routing &gt; Destination addresses, then click the confirmation link Cloudflare sends you.</p><p>${escapeHtml(deliveryNote)}</p>`,
    });
  }

  const outcome: BoardInboxOutcome['outcome'] = forwarded === 0 ? 'rejected' : failedRecipients.length ? 'partial' : 'forwarded';
  await logInbox(env, message, outcome, forwarded, failedRecipients.length, hash);
  return { outcome, reason: outcome, forwarded, failed: failedRecipients.length };
}

async function logInbox(env: WorkerEnv, message: InboundEmail, outcome: string, forwarded: number, failed: number, hash?: string) {
  try {
    await env.DB.prepare(
      `INSERT INTO board_inbox_log (id, sender_hash, subject, raw_size, outcome, forwarded_count, failed_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        randomId('inb'),
        hash ?? (await senderHash(env, message.from)),
        sanitizeHeaderLine(message.headers.get('subject') || '').slice(0, 160),
        Math.max(0, Math.floor(message.rawSize || 0)),
        outcome.slice(0, 40),
        forwarded,
        failed
      )
      .run();
  } catch (err) {
    console.error(JSON.stringify({ event: 'board_inbox_log_error', error: err instanceof Error ? err.message : String(err) }));
  }
}
