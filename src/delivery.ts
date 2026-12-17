import type { SiteConfig } from './config-types';
import { randomHex, randomId } from './crypto';
import { SITE_CONFIG } from './generated/site-config';
import type { NotificationPreset, UpdateCategory, UpdateRecord, WorkerEnv } from './types';
import { importVapidPrivateKey, isAllowedPushEndpoint, sendWebPush } from './webpush';

export function sanitizeHeaderLine(str: string): string {
  return String(str ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export interface EmailMessageInput {
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
  headers?: Record<string, string>;
}

export interface DeliveryOutcome {
  status: 'sent' | 'simulated' | 'failed';
  detail: string;
}

export function shouldDeliverForPreset(preset: NotificationPreset, category: UpdateCategory): boolean {
  if (category === 'urgent') return true;
  if (category === 'seasonal') return preset === 'balanced' || preset === 'everything';
  return preset === 'everything';
}

export function isWithinQuietHours(
  now: Date,
  timeZone: string,
  startHour: number,
  endHour: number
): boolean {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '12';
    const hour = parseInt(hourStr, 10);
    if (startHour === endHour) return false;
    if (startHour > endHour) {
      return hour >= startHour || hour < endHour;
    }
    return hour >= startHour && hour < endHour;
  } catch {
    return false;
  }
}

export async function sendEmail(env: WorkerEnv, msg: EmailMessageInput): Promise<DeliveryOutcome> {
  const fromEmail = env.MAIL_FROM || SITE_CONFIG.mailFrom;
  const fromName = env.MAIL_FROM_NAME || SITE_CONFIG.mailFromName || SITE_CONFIG.name;

  // 1. Primary path: Native Cloudflare Email Sending binding
  if (env.EMAIL && typeof env.EMAIL.send === 'function') {
    try {
      const res = await env.EMAIL.send({
        to: msg.to,
        from: { email: fromEmail, name: sanitizeHeaderLine(fromName) },
        replyTo: msg.replyTo ? sanitizeHeaderLine(msg.replyTo) : { email: fromEmail, name: sanitizeHeaderLine(fromName) },
        subject: sanitizeHeaderLine(msg.subject),
        html: msg.html,
        text: msg.text,
        ...(msg.headers ? { headers: msg.headers } : {}),
      });
      return {
        status: 'sent',
        detail: `Cloudflare Email Sending (${res?.messageId || 'accepted'})`,
      };
    } catch (cfErr) {
      const cfMsg = cfErr instanceof Error ? cfErr.message : String(cfErr);
      if (!env.RESEND_API_KEY) {
        if (cfMsg.includes('local') || cfMsg.includes('not supported') || cfMsg.includes('mock')) {
          return { status: 'simulated', detail: `Local dev mode: ${cfMsg}` };
        }
        return { status: 'failed', detail: `Cloudflare Email: ${cfMsg}` };
      }
    }
  }

  // 2. Fallback path: Resend API (if operator provides RESEND_API_KEY)
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `${sanitizeHeaderLine(fromName)} <${fromEmail}>`,
          to: [msg.to],
          subject: sanitizeHeaderLine(msg.subject),
          html: msg.html,
          text: msg.text,
          reply_to: sanitizeHeaderLine(msg.replyTo || fromEmail),
          ...(msg.headers ? { headers: msg.headers } : {}),
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        return { status: 'sent', detail: 'Resend API accepted' };
      }
      const body = (await res.text().catch(() => '')).slice(0, 180);
      return { status: 'failed', detail: `Resend HTTP ${res.status}: ${body}` };
    } catch (err) {
      return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
    }
  }

  return { status: 'simulated', detail: 'Email binding unavailable in local preview' };
}

export async function sendSms(
  env: WorkerEnv,
  toPhone: string,
  body: string
): Promise<DeliveryOutcome> {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.TWILIO_FROM_NUMBER) {
    return {
      status: 'simulated',
      detail: 'SMS adapter ready; set Twilio secrets to activate live texts',
    };
  }
  try {
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID)}/Messages.json`;
    const auth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
    const form = new URLSearchParams({
      From: env.TWILIO_FROM_NUMBER,
      To: toPhone,
      Body: body,
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      return { status: 'sent', detail: 'Twilio SMS accepted' };
    }
    const errText = (await res.text().catch(() => '')).slice(0, 180);
    return { status: 'failed', detail: `Twilio HTTP ${res.status}: ${errText}` };
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

export function buildLoginEmail(
  origin: string,
  code: string,
  magicLink: string,
  config: SiteConfig = SITE_CONFIG
): {
  subject: string;
  text: string;
  html: string;
} {
  const siteName = config.name;
  const stateZip = config.stateZip || config.cityState;
  const hostLabel = (() => {
    try {
      return new URL(origin).host;
    } catch {
      return origin;
    }
  })();

  const palette = config.theme?.light || {};
  const bg = palette.bg || '#F3F6FA';
  const paper = palette.paper || '#FFFFFF';
  const tint = palette.tint || '#EDF4FB';
  const tintBorder = palette.tintBorder || '#C4DAF0';
  const line = palette.line || '#D2DFEC';
  const hair = palette.hair || '#E2E9EC';
  const ink = palette.ink || '#0B253C';
  const body = palette.body || '#23384A';
  const muted = palette.muted || '#4A6073';
  const primary = palette.navy || '#0C3B60';

  const subject = `${siteName} sign-in code`;
  const text = [
    'Hi neighbor,',
    '',
    `Your 6-digit sign-in code for ${siteName} is: ${code}`,
    '',
    `This code signs you in to ${hostLabel}, our neighbor-run guide and private resident directory (separate from ${config.officialPortal?.name || 'official HOA'} billing).`,
    '',
    'Or confirm sign-in on this device:',
    magicLink,
    '',
    'This code expires in 15 minutes. If you did not request it, you can safely ignore this message.',
    '',
    `${siteName} · ${stateZip}`,
    origin,
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:${bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:${ink};">
  <div style="max-width:540px;margin:0 auto;background:${paper};border:1px solid ${line};border-radius:10px;padding:28px;">
    <h1 style="margin:0 0 12px;font-size:20px;color:${primary};">Sign in to ${escapeHtml(siteName)}</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:${body};">Enter this 6-digit code in your browser, or use the button below. Both expire in 15 minutes. This signs you in to our neighbor-run site at ${escapeHtml(hostLabel)} (separate from ${escapeHtml(config.officialPortal?.name || 'official HOA')} billing).</p>
    <div style="background:${tint};border:1px solid ${tintBorder};border-radius:8px;padding:16px;text-align:center;margin:0 0 20px;">
      <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:0.16em;color:${primary};">${escapeHtml(code)}</span>
    </div>
    <p style="margin:0 0 22px;text-align:center;">
      <a href="${escapeHtml(magicLink)}" style="display:inline-block;background:${primary};color:#FFFFFF;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:7px;">Sign in to ${escapeHtml(siteName)}</a>
    </p>
    <p style="margin:0 0 14px;font-size:13px;line-height:1.5;color:${muted};">Didn't request this? You can ignore this message and nothing will change.</p>
    <hr style="border:0;border-top:1px solid ${hair};margin:16px 0 12px;">
    <p style="margin:0;font-size:12px;color:${muted};">${escapeHtml(siteName)} &middot; ${escapeHtml(stateZip)} &middot; <a href="${escapeHtml(origin)}" style="color:${primary};">${escapeHtml(hostLabel)}</a></p>
  </div>
</body>
</html>`.trim();

  return { subject, text, html };
}

export function buildHouseholdInviteEmail(
  origin: string,
  inviterName: string,
  addressLine: string,
  config: SiteConfig = SITE_CONFIG
): { subject: string; text: string; html: string } {
  const siteName = config.name;
  const stateZip = config.stateZip || config.cityState;
  const portalName = config.officialPortal?.name || 'official HOA';
  const hostLabel = (() => {
    try {
      return new URL(origin).host;
    } catch {
      return origin;
    }
  })();
  const palette = config.theme?.light || {};
  const bg = palette.bg || '#F3F6FA';
  const paper = palette.paper || '#FFFFFF';
  const line = palette.line || '#D2DFEC';
  const hair = palette.hair || '#E2E9EC';
  const ink = palette.ink || '#0B253C';
  const body = palette.body || '#23384A';
  const muted = palette.muted || '#4A6073';
  const primary = palette.navy || '#0C3B60';

  const subject = `${inviterName} added you to ${siteName}`;
  const text = [
    'Hi neighbor,',
    '',
    `${inviterName} added your email to your household (${addressLine}) on ${siteName} (${origin}), our neighbor-run guide and private directory (separate from ${portalName} billing).`,
    '',
    'Your email and phone number stay hidden from other neighbors by default until you sign in and choose to share them. You also get your own sign-in and alert preferences.',
    '',
    `Sign in anytime with your email at: ${origin}`,
    '',
    "If you weren't expecting this or want your email removed, reply to this message or contact a site steward.",
    '',
    `${siteName} · ${stateZip}`,
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:24px;background:${bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:${ink};">
  <div style="max-width:540px;margin:0 auto;background:${paper};border:1px solid ${line};border-radius:10px;padding:28px;">
    <h1 style="margin:0 0 12px;font-size:20px;color:${primary};">You've been added to ${escapeHtml(siteName)}</h1>
    <p style="margin:0 0 14px;font-size:15px;line-height:1.58;color:${body};"><strong>${escapeHtml(inviterName)}</strong> added your email to your household (<strong>${escapeHtml(addressLine)}</strong>) on our neighbor-run site at ${escapeHtml(hostLabel)} (separate from ${escapeHtml(portalName)} billing).</p>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.55;color:${body};">Your email and phone stay hidden from other neighbors until you sign in and opt in. You can pick your own alert pace and sign in anytime with a 6-digit email code.</p>
    <p style="margin:0 0 22px;text-align:center;">
      <a href="${escapeHtml(origin)}" style="display:inline-block;background:${primary};color:#FFFFFF;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:7px;">Open ${escapeHtml(siteName)}</a>
    </p>
    <p style="margin:0 0 14px;font-size:13px;line-height:1.5;color:${muted};">Didn't expect this or want your email removed? Reply to this email and a site steward will take care of it.</p>
    <hr style="border:0;border-top:1px solid ${hair};margin:16px 0 12px;">
    <p style="margin:0;font-size:12px;color:${muted};">${escapeHtml(siteName)} &middot; ${escapeHtml(stateZip)} &middot; <a href="${escapeHtml(origin)}" style="color:${primary};">${escapeHtml(hostLabel)}</a></p>
  </div>
</body>
</html>`.trim();

  return { subject, text, html };
}

export function buildUpdateEmail(
  origin: string,
  update: UpdateRecord,
  paragraphs: string[],
  unsubscribeUrl: string,
  config: SiteConfig = SITE_CONFIG
): { subject: string; text: string; html: string } {
  const siteName = config.name;
  const shortName = config.shortName;
  const portalName = config.officialPortal?.name || 'your official HOA portal';
  const palette = config.theme?.light || {};
  const bg = palette.bg || '#F3F6FA';
  const paper = palette.paper || '#FFFFFF';
  const line = palette.line || '#D2DFEC';
  const ink = palette.ink || '#0B253C';
  const body = palette.body || '#23384A';
  const muted = palette.muted || '#4A6073';
  const primary = palette.navy || '#0C3B60';

  const tagPrefix =
    update.category === 'urgent'
      ? '[Urgent] '
      : update.category === 'seasonal'
        ? '[Seasonal] '
        : '';
  const subject = `${tagPrefix}${update.title} (${siteName})`;
  const authorityNote = update.is_official
    ? `Published by ${update.author_label}`
    : `Neighbor update by ${update.author_label} (not an official Board notice; official rules stay in ${portalName})`;

  const text = [
    update.title,
    authorityNote,
    '',
    ...paragraphs,
    '',
    `Read on the neighborhood site: ${origin}/#season`,
    `Manage alert preferences: ${origin}/#alerts`,
    `One-click email unsubscribe: ${unsubscribeUrl}`,
  ].join('\n\n');

  const bodyHtml = paragraphs
    .map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.62;color:${body};">${escapeHtml(p)}</p>`)
    .join('');

  const html = `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:${bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:${ink};">
  <div style="max-width:580px;margin:0 auto;background:${paper};border:1px solid ${line};border-radius:10px;padding:28px;">
    <h1 style="margin:0 0 6px;font-size:22px;color:${primary};">${escapeHtml(update.title)}</h1>
    <p style="margin:0 0 18px;font-size:13px;color:${muted};">${escapeHtml(authorityNote)}${update.ai_assisted ? ' · AI-assisted summary' : ''}</p>
    ${bodyHtml}
    <p style="margin:22px 0 0;">
      <a href="${escapeHtml(origin)}/#season" style="display:inline-block;background:${primary};color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;padding:10px 18px;border-radius:7px;">Open ${escapeHtml(siteName)}</a>
    </p>
    <hr style="border:0;border-top:1px solid ${line};margin:24px 0 14px;">
    <p style="margin:0;font-size:12px;color:${muted};line-height:1.5;">
      You're receiving this because of your ${escapeHtml(shortName)} alert settings.
      <a href="${escapeHtml(origin)}/#alerts" style="color:${primary};">Change your frequency</a> or
      <a href="${escapeHtml(unsubscribeUrl)}" style="color:${primary};">unsubscribe from emails in one click</a>.
    </p>
  </div>
</body>
</html>`.trim();

  return { subject, text, html };
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export async function dispatchUpdateNotifications(
  env: WorkerEnv,
  update: UpdateRecord
): Promise<{ emailSent: number; pushSent: number; smsSent: number }> {
  const origin = (env.PUBLIC_ORIGIN || SITE_CONFIG.origin).replace(/\/+$/, '');
  const tz = env.TIMEZONE || SITE_CONFIG.timezone || 'America/New_York';
  const defaultQuietStart = SITE_CONFIG.notifications?.quietStartHour ?? 21;
  const defaultQuietEnd = SITE_CONFIG.notifications?.quietEndHour ?? 7;
  const now = new Date();

  let paragraphs: string[] = [];
  try {
    paragraphs = JSON.parse(update.body_paragraphs_json);
  } catch {
    paragraphs = [update.summary];
  }

  const [rows, allSubs] = await Promise.all([
    env.DB.prepare(
      `SELECT r.id AS resident_id, r.email, r.full_name,
              COALESCE(p.preset, 'balanced') AS preset,
              COALESCE(p.email_enabled, 1) AS email_enabled,
              COALESCE(p.push_enabled, 0) AS push_enabled,
              COALESCE(p.sms_enabled, 0) AS sms_enabled,
              COALESCE(p.sms_phone, '') AS sms_phone,
              COALESCE(p.quiet_start_hour, ?) AS quiet_start_hour,
              COALESCE(p.quiet_end_hour, ?) AS quiet_end_hour,
              p.unsubscribe_token
       FROM residents r
       LEFT JOIN notification_prefs p ON p.resident_id = r.id
       WHERE r.status = 'active'`
    )
      .bind(defaultQuietStart, defaultQuietEnd)
      .all<{
        resident_id: string;
        email: string;
        full_name: string;
        preset: NotificationPreset;
        email_enabled: number;
        push_enabled: number;
        sms_enabled: number;
        sms_phone: string;
        quiet_start_hour: number;
        quiet_end_hour: number;
        unsubscribe_token: string | null;
      }>(),
    env.DB.prepare(`SELECT id, resident_id, endpoint, p256dh, auth FROM push_subscriptions`).all<{
      id: string;
      resident_id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
    }>(),
  ]);

  const subsByResident = new Map<string, Array<{ id: string; endpoint: string; p256dh: string; auth: string }>>();
  for (const sub of allSubs.results) {
    const list = subsByResident.get(sub.resident_id) || [];
    list.push(sub);
    subsByResident.set(sub.resident_id, list);
  }

  const pushReady = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
  let vapidSigningKey: CryptoKey | undefined;
  if (pushReady && allSubs.results.length > 0) {
    try {
      vapidSigningKey = await importVapidPrivateKey(env.VAPID_PUBLIC_KEY!, env.VAPID_PRIVATE_KEY!);
    } catch {
      vapidSigningKey = undefined;
    }
  }

  let emailSent = 0;
  let pushSent = 0;
  let smsSent = 0;
  const dbStatements: D1PreparedStatement[] = [];
  const logInsertStmt = env.DB.prepare(
    `INSERT INTO delivery_log (id, update_id, resident_id, channel, status, detail) VALUES (?, ?, ?, ?, ?, ?)`
  );
  const subUsedStmt = env.DB.prepare(`UPDATE push_subscriptions SET last_used_at = datetime('now') WHERE id = ?`);
  const subDeleteStmt = env.DB.prepare(`DELETE FROM push_subscriptions WHERE id = ?`);

  const eligible = rows.results.filter((r) => shouldDeliverForPreset(r.preset, update.category));

  await runWithConcurrency(eligible, 6, async (r) => {
    const quiet =
      update.category !== 'urgent' &&
      isWithinQuietHours(now, tz, r.quiet_start_hour, r.quiet_end_hour);

    // Email channel
    if (r.email_enabled) {
      let unsubToken = r.unsubscribe_token;
      if (!unsubToken) {
        unsubToken = randomHex(18);
        dbStatements.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO notification_prefs (resident_id, preset, email_enabled, push_enabled, sms_enabled, unsubscribe_token)
             VALUES (?, 'balanced', 1, 0, 0, ?)`
          ).bind(r.resident_id, unsubToken)
        );
      }
      const unsubUrl = `${origin}/api/notifications/unsubscribe?token=${encodeURIComponent(unsubToken)}`;
      const emailMsg = buildUpdateEmail(origin, update, paragraphs, unsubUrl);
      const out = await sendEmail(env, {
        to: r.email,
        ...emailMsg,
        headers: {
          'List-Unsubscribe': `<${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      });
      if (out.status === 'sent') emailSent++;
      dbStatements.push(logInsertStmt.bind(randomId('dlv'), update.id, r.resident_id, 'email', out.status, out.detail));
    }

    // Desktop & Mobile Web Push channel
    if (r.push_enabled && pushReady) {
      if (quiet) {
        dbStatements.push(
          logInsertStmt.bind(randomId('dlv'), update.id, r.resident_id, 'push', 'skipped_quiet', 'Quiet hours active')
        );
      } else {
        const subs = (subsByResident.get(r.resident_id) || []).slice(0, 10);
        await Promise.all(
          subs.map(async (sub) => {
            if (!isAllowedPushEndpoint(sub.endpoint)) {
              dbStatements.push(
                logInsertStmt.bind(randomId('dlv'), update.id, r.resident_id, 'push', 'failed', 'Blocked push endpoint host')
              );
              return;
            }
            const pushRes = await sendWebPush(
              sub,
              {
                title: update.category === 'urgent' ? `${SITE_CONFIG.shortName} Alert: ${update.title}` : update.title,
                body: update.summary.slice(0, 180),
                url: `${origin}/#season`,
                tag: `${SITE_CONFIG.slug}-${update.id}`,
                urgency: update.category === 'urgent' ? 'high' : 'normal',
              },
              {
                subject: env.VAPID_SUBJECT || SITE_CONFIG.vapidSubject || `mailto:${env.MAIL_FROM || SITE_CONFIG.mailFrom}`,
                publicKey: env.VAPID_PUBLIC_KEY!,
                privateKey: env.VAPID_PRIVATE_KEY!,
                signingKey: vapidSigningKey,
              }
            );

            if (pushRes.ok) {
              pushSent++;
              dbStatements.push(subUsedStmt.bind(sub.id));
            } else if (pushRes.gone) {
              dbStatements.push(subDeleteStmt.bind(sub.id));
            }

            dbStatements.push(
              logInsertStmt.bind(randomId('dlv'), update.id, r.resident_id, 'push', pushRes.ok ? 'sent' : 'failed', pushRes.detail)
            );
          })
        );
      }
    }

    // SMS channel (urgent only by default unless preset is 'everything', Twilio-ready)
    if (r.sms_enabled && r.sms_phone && (update.category === 'urgent' || r.preset === 'everything')) {
      if (quiet) {
        dbStatements.push(
          logInsertStmt.bind(randomId('dlv'), update.id, r.resident_id, 'sms', 'skipped_quiet', 'Quiet hours active')
        );
      } else {
        const smsText = `${SITE_CONFIG.name}: ${update.title}. ${update.summary.slice(0, 100)} ${origin}/#season (Reply STOP to opt out)`;
        const out = await sendSms(env, r.sms_phone, smsText);
        if (out.status === 'sent') smsSent++;
        dbStatements.push(logInsertStmt.bind(randomId('dlv'), update.id, r.resident_id, 'sms', out.status, out.detail));
      }
    }
  });

  dbStatements.push(
    env.DB.prepare(
      `UPDATE updates SET notified_email_count = ?, notified_push_count = ?, notified_sms_count = ? WHERE id = ?`
    ).bind(emailSent, pushSent, smsSent, update.id)
  );

  for (let i = 0; i < dbStatements.length; i += 50) {
    await env.DB.batch(dbStatements.slice(i, i + 50));
  }

  return { emailSent, pushSent, smsSent };
}
