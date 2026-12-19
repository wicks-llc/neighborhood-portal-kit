/**
 * Email sign-in for Cloudflare Workers: a 6-digit code plus a one-time link, D1 sessions,
 * and the send_email binding. No third-party auth service, no npm dependencies, no framework.
 *
 * Extracted from the neighborhood portal's resident sign-in. Copy this folder into a Worker
 * project, apply schema.sql to its D1 database, and wire the five routes shown in
 * example-worker.ts. Only erasable TypeScript syntax is used, so Node's type stripping,
 * wrangler and esbuild all run it as-is.
 */

export interface MagicLinkEmail {
  subject: string;
  text: string;
  html: string;
}

export interface SendOutcome {
  status: 'sent' | 'simulated' | 'failed';
  detail: string;
}

export interface MagicLinkUser {
  id: string;
}

export interface MagicLinkOptions {
  db: D1Database;
  /** HMAC key for codes, cookies and rate-limit buckets. At least 32 characters, kept in a Worker secret. */
  secret: string;
  /** Trusted public origin, e.g. https://example.org. Links in emails always use it, never the Host header. */
  origin: string;
  appName: string;
  /** Who may sign in. Return null for unknown emails; callers get the same neutral reply either way. */
  findUser: (email: string) => Promise<MagicLinkUser | null>;
  /** Deliver the email, usually through `env.EMAIL.send` (see sendWithBinding). */
  send: (to: string, email: MagicLinkEmail) => Promise<SendOutcome>;
  /** Defaults to `ml_`. Lets two apps share one database. */
  tablePrefix?: string;
  /** Cookie name without the `__Host-` prefix, which is added automatically on HTTPS. */
  cookieName?: string;
  /** Path that serves the confirm page and accepts the POST. Defaults to /auth/verify. */
  verifyPath?: string;
  /** Where a successful link sign-in redirects. Defaults to /. */
  afterSignInPath?: string;
  codeTtlMinutes?: number;
  sessionTtlDays?: number;
  maxCodeAttempts?: number;
  renderEmail?: (p: { appName: string; host: string; code: string; link: string; ttlMinutes: number }) => MagicLinkEmail;
  /** Called after each send so the app can log delivery (never log the code). */
  onSent?: (user: MagicLinkUser, outcome: SendOutcome) => Promise<void> | void;
}

export type RequestResult = { ok: true; message: string } | { ok: false; status: 400 | 429; error: string };
export type SignInResult = { ok: true; userId: string; setCookie: string } | { ok: false; status: 400 | 401 | 429; error: string };

export interface Session {
  userId: string;
  sessionId: string;
}

// ---------------------------------------------------------------------------
// Crypto helpers (Web Crypto only)
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

/** Uniform 6-digit code (rejection sampling, no modulo bias). */
export function randomCode(): string {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / 1_000_000) * 1_000_000;
  do crypto.getRandomValues(buf);
  while (buf[0] >= limit);
  return String(buf[0] % 1_000_000).padStart(6, '0');
}

export async function sha256Hex(input: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(input))));
}

export async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))));
}

export function timingSafeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

export function normalizeEmail(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 160) : '';
}

export function isValidEmail(email: string): boolean {
  return email.length >= 5 && email.length <= 160 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sqlTime(msFromNow: number): string {
  return new Date(Date.now() + msFromNow).toISOString().replace('T', ' ').slice(0, 19);
}

/** Same-origin check for state-changing requests (CSRF). Use it on every POST route. */
export function isSameOriginRequest(request: Request): boolean {
  const reqOrigin = new URL(request.url).origin;
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin && origin !== reqOrigin) return false;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

/** Adapter for the Cloudflare `send_email` binding (Workers Paid sends to any address). */
export function sendWithBinding(binding: SendEmail | undefined, from: { email: string; name: string }) {
  return async (to: string, email: MagicLinkEmail): Promise<SendOutcome> => {
    if (!binding) return { status: 'simulated', detail: 'No EMAIL binding (local dev)' };
    try {
      const res = await binding.send({ to, from, subject: email.subject.replace(/[\r\n]+/g, ' '), text: email.text, html: email.html });
      return { status: 'sent', detail: `Cloudflare Email Sending (${res?.messageId || 'accepted'})` };
    } catch (err) {
      return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
    }
  };
}

export function defaultEmail(p: { appName: string; host: string; code: string; link: string; ttlMinutes: number }): MagicLinkEmail {
  const subject = `${p.appName} sign-in code`;
  const text = [
    `Your ${p.appName} sign-in code is: ${p.code}`,
    '',
    'Or sign in on this device:',
    p.link,
    '',
    `Both expire in ${p.ttlMinutes} minutes. If you didn't ask for this, you can ignore it.`,
    '',
    p.host,
  ].join('\n');
  const html = `<!DOCTYPE html><html lang="en"><body style="margin:0;padding:24px;background:#F3F6FA;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#0B253C;"><div style="max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #D2DFEC;border-radius:10px;padding:28px;"><h1 style="margin:0 0 12px;font-size:20px;">Sign in to ${escapeHtml(p.appName)}</h1><p style="margin:0 0 16px;font-size:15px;line-height:1.55;">Enter this code, or use the button. Both expire in ${p.ttlMinutes} minutes.</p><p style="margin:0 0 20px;text-align:center;font-family:ui-monospace,Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:0.16em;">${escapeHtml(p.code)}</p><p style="margin:0 0 20px;text-align:center;"><a href="${escapeHtml(p.link)}" style="display:inline-block;background:#0C3B60;color:#FFFFFF;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:7px;">Sign in to ${escapeHtml(p.appName)}</a></p><p style="margin:0;font-size:13px;color:#4A6073;">Didn't ask for this? Ignore it and nothing changes.</p></div></body></html>`;
  return { subject, text, html };
}

// ---------------------------------------------------------------------------
// Magic link auth
// ---------------------------------------------------------------------------

export function createMagicLink(opts: MagicLinkOptions) {
  if (!opts.secret || opts.secret.trim().length < 32) {
    throw new Error('magic-link: secret must be at least 32 characters');
  }
  const p = (opts.tablePrefix ?? 'ml_').replace(/[^a-z0-9_]/gi, '');
  const T = { tokens: `${p}tokens`, sessions: `${p}sessions`, limits: `${p}rate_limits` };
  const secret = opts.secret.trim();
  const origin = opts.origin.replace(/\/+$/, '');
  const host = new URL(origin).host;
  const ttlMin = opts.codeTtlMinutes ?? 15;
  const sessionTtlSec = (opts.sessionTtlDays ?? 30) * 86400;
  const maxAttempts = opts.maxCodeAttempts ?? 5;
  const verifyPath = opts.verifyPath ?? '/auth/verify';
  const afterSignIn = opts.afterSignInPath ?? '/';
  const baseCookie = (opts.cookieName ?? 'session').replace(/[^A-Za-z0-9_-]/g, '');
  const render = opts.renderEmail ?? defaultEmail;
  const neutral = `If ${opts.appName} knows that address, a 6-digit code and a sign-in link are on the way. Check your inbox and spam folder.`;
  const db = opts.db;

  const cookieNameFor = (url: string) => (url.startsWith('https://') ? `__Host-${baseCookie}` : baseCookie);
  const keyed = (ns: string, v: string) => hmacHex(secret, `${ns}:${v}`);

  /** Fixed-window limiter in D1; returns true while under `limit`. */
  async function underLimit(bucket: string, limit: number, windowMinutes: number): Promise<boolean> {
    const mod = `-${windowMinutes} minutes`;
    const row = await db
      .prepare(
        `INSERT INTO ${T.limits} (bucket_key, count, window_start) VALUES (?, 1, datetime('now'))
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE WHEN window_start < datetime('now', ?) THEN 1 ELSE MIN(count + 1, ?) END,
           window_start = CASE WHEN window_start < datetime('now', ?) THEN datetime('now') ELSE window_start END
         RETURNING count`
      )
      .bind(bucket, mod, limit + 1, mod)
      .first<{ count: number }>();
    return (row?.count ?? limit + 1) <= limit;
  }

  async function startSession(userId: string, requestUrl: string, userAgent: string): Promise<string> {
    const raw = randomHex(32);
    await db
      .prepare(`INSERT INTO ${T.sessions} (id, user_id, token_hash, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)`)
      .bind(`ses_${randomHex(8)}`, userId, await sha256Hex(raw), sqlTime(sessionTtlSec * 1000), userAgent.slice(0, 220))
      .run();
    const value = `${raw}.${await hmacHex(secret, raw)}`;
    const secure = requestUrl.startsWith('https://');
    return `${cookieNameFor(requestUrl)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionTtlSec}${secure ? '; Secure' : ''}`;
  }

  function readCookie(request: Request): string | null {
    const name = cookieNameFor(request.url);
    for (const part of (request.headers.get('cookie') || '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=');
    }
    return null;
  }

  return {
    neutralMessage: neutral,

    /** POST handler body: always answers with the same neutral message for known and unknown emails. */
    async requestSignIn(rawEmail: unknown, clientKey: string): Promise<RequestResult> {
      if (!(await underLimit(`req_ip:${await keyed('ip', clientKey)}`, 10, 15))) {
        return { ok: false, status: 429, error: 'Too many sign-in attempts. Wait a few minutes and try again.' };
      }
      const email = normalizeEmail(rawEmail);
      if (!isValidEmail(email)) return { ok: false, status: 400, error: 'Enter a valid email address.' };
      // Limit by email before the lookup so known and unknown addresses behave the same.
      if (!(await underLimit(`req_email:${await keyed('email', email)}`, 5, 15))) {
        return { ok: false, status: 429, error: 'Too many sign-in attempts for this email. Wait a few minutes and try again.' };
      }
      const user = await opts.findUser(email);
      if (!user) return { ok: true, message: neutral };

      const code = randomCode();
      const linkToken = randomHex(28);
      await db.batch([
        // One live token per email bounds the guessing surface.
        db.prepare(`UPDATE ${T.tokens} SET consumed_at = datetime('now') WHERE email = ? AND consumed_at IS NULL`).bind(email),
        db
          .prepare(`INSERT INTO ${T.tokens} (id, email, code_hash, link_token_hash, expires_at) VALUES (?, ?, ?, ?, ?)`)
          .bind(`tok_${randomHex(8)}`, email, await keyed('otp', `${email}:${code}`), await sha256Hex(linkToken), sqlTime(ttlMin * 60_000)),
      ]);
      const link = `${origin}${verifyPath}?token=${linkToken}`;
      const outcome = await opts.send(email, render({ appName: opts.appName, host, code, link, ttlMinutes: ttlMin }));
      await opts.onSent?.(user, outcome);
      return { ok: true, message: neutral };
    },

    /** POST handler body for the 6-digit code. Returns a Set-Cookie value on success. */
    async verifyCode(rawEmail: unknown, rawCode: unknown, request: Request, clientKey: string): Promise<SignInResult> {
      const fail: SignInResult = { ok: false, status: 401, error: 'That code is invalid or expired. Request a new one.' };
      if (!(await underLimit(`verify_ip:${await keyed('ip', clientKey)}`, 15, 15))) {
        return { ok: false, status: 429, error: 'Too many attempts. Wait 15 minutes and request a new code.' };
      }
      const email = normalizeEmail(rawEmail);
      const code = typeof rawCode === 'string' ? rawCode.replace(/\D/g, '') : '';
      if (!isValidEmail(email) || code.length !== 6) return { ok: false, status: 400, error: 'Enter your email and the 6-digit code.' };
      if (!(await underLimit(`verify_email:${await keyed('email', email)}`, 10, 15))) {
        return { ok: false, status: 429, error: 'Too many attempts. Wait 15 minutes and request a new code.' };
      }
      // Count the attempt first so parallel guesses can't race past maxAttempts.
      const candidate = await db
        .prepare(
          `UPDATE ${T.tokens} SET attempts = attempts + 1
           WHERE id = (SELECT id FROM ${T.tokens} WHERE email = ? AND consumed_at IS NULL AND attempts < ? AND expires_at > datetime('now')
                       ORDER BY created_at DESC LIMIT 1)
             AND consumed_at IS NULL AND attempts < ?
           RETURNING id, code_hash`
        )
        .bind(email, maxAttempts, maxAttempts)
        .first<{ id: string; code_hash: string }>();
      if (!candidate) return fail;
      if (!timingSafeEqual(candidate.code_hash, await keyed('otp', `${email}:${code}`))) return fail;
      const consumed = await db
        .prepare(`UPDATE ${T.tokens} SET consumed_at = datetime('now') WHERE id = ? AND consumed_at IS NULL RETURNING id`)
        .bind(candidate.id)
        .first();
      if (!consumed) return fail;
      const user = await opts.findUser(email);
      if (!user) return fail;
      return { ok: true, userId: user.id, setCookie: await startSession(user.id, request.url, request.headers.get('user-agent') || '') };
    },

    /**
     * GET handler for the emailed link. It only renders a button that POSTs the token, so mail
     * scanners that prefetch links can't use up the sign-in.
     */
    confirmPage(request: Request): Response {
      const token = new URL(request.url).searchParams.get('token') || '';
      const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
      if (!/^[a-f0-9]{40,80}$/i.test(token)) {
        return new Response(expiredPage(opts.appName, ttlMin), { status: 400, headers });
      }
      return new Response(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Confirm sign-in</title></head><body style="font-family:-apple-system,sans-serif;max-width:460px;margin:64px auto;padding:24px;"><h1 style="font-size:22px;">Finish signing in to ${escapeHtml(opts.appName)}</h1><p>This extra click stops email scanners from using up your link.</p><form method="POST" action="${escapeHtml(verifyPath)}"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit" style="font-size:16px;padding:12px 20px;">Continue</button></form></body></html>`,
        { status: 200, headers }
      );
    },

    /** POST handler for the confirm form. Responds with a redirect and the session cookie. */
    async consumeLink(request: Request, clientKey: string): Promise<Response> {
      const expired = () =>
        new Response(expiredPage(opts.appName, ttlMin), { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
      if (!(await underLimit(`link_ip:${await keyed('ip', clientKey)}`, 30, 15))) return expired();
      const form = await request.formData().catch(() => null);
      const token = String(form?.get('token') || '');
      if (!/^[a-f0-9]{40,80}$/i.test(token)) return expired();
      const row = await db
        .prepare(
          `UPDATE ${T.tokens} SET consumed_at = datetime('now')
           WHERE link_token_hash = ? AND consumed_at IS NULL AND expires_at > datetime('now') RETURNING email`
        )
        .bind(await sha256Hex(token))
        .first<{ email: string }>();
      if (!row) return expired();
      const user = await opts.findUser(row.email);
      if (!user) return expired();
      const cookie = await startSession(user.id, request.url, request.headers.get('user-agent') || '');
      return new Response(null, { status: 303, headers: { Location: afterSignIn, 'Set-Cookie': cookie, 'Cache-Control': 'no-store' } });
    },

    /** Returns the signed-in user for a request, or null. Checks the HMAC before touching D1. */
    async getSession(request: Request): Promise<Session | null> {
      const value = readCookie(request);
      if (!value) return null;
      const [raw, sig] = value.split('.');
      if (!raw || !sig || raw.length !== 64 || sig.length !== 64) return null;
      if (!timingSafeEqual(sig, await hmacHex(secret, raw))) return null;
      const row = await db
        .prepare(`SELECT id, user_id FROM ${T.sessions} WHERE token_hash = ? AND expires_at > datetime('now') LIMIT 1`)
        .bind(await sha256Hex(raw))
        .first<{ id: string; user_id: string }>();
      if (!row) return null;
      // Callers must still confirm the user is allowed (e.g. not archived) for their own rules.
      return { userId: row.user_id, sessionId: row.id };
    },

    /** Deletes this browser's session. Returns a Set-Cookie value that clears the cookie. */
    async signOut(request: Request): Promise<string> {
      const value = readCookie(request);
      const raw = value?.split('.')[0];
      if (raw) await db.prepare(`DELETE FROM ${T.sessions} WHERE token_hash = ?`).bind(await sha256Hex(raw)).run();
      const secure = request.url.startsWith('https://');
      return `${cookieNameFor(request.url)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
    },

    /** Ends every session for a user (sign out everywhere, offboarding, role change). */
    async revokeAll(userId: string): Promise<number> {
      const res = await db.prepare(`DELETE FROM ${T.sessions} WHERE user_id = ?`).bind(userId).run();
      return res.meta?.changes ?? 0;
    },

    /** Prune expired rows; call from a daily cron. */
    async cleanup(): Promise<void> {
      await db.batch([
        db.prepare(`DELETE FROM ${T.tokens} WHERE expires_at < datetime('now', '-1 day') OR consumed_at < datetime('now', '-1 day')`),
        db.prepare(`DELETE FROM ${T.sessions} WHERE expires_at < datetime('now')`),
        db.prepare(`DELETE FROM ${T.limits} WHERE window_start < datetime('now', '-1 day')`),
      ]);
    },
  };
}

function expiredPage(appName: string, ttlMin: number): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign-in link expired</title></head><body style="font-family:-apple-system,sans-serif;max-width:480px;margin:48px auto;padding:20px;"><h1 style="font-size:22px;">That sign-in link has expired</h1><p>Links work once and expire after ${ttlMin} minutes. Go back to ${escapeHtml(appName)} and request a new one.</p><p><a href="/">Back to ${escapeHtml(appName)}</a></p></body></html>`;
}

export type MagicLink = ReturnType<typeof createMagicLink>;
