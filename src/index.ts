import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  CONTENT_SIGNAL_VALUE,
  acceptsMarkdown,
  buildAgentLinkHeader,
  buildAgentSkillsIndex,
  buildApiCatalog,
  buildKnowledgeBaseFromConfig,
  buildMcpServerCard,
  estimateTokens,
  handleMcpRequest,
  normalizeDbUpdates,
  renderAgentSkillMarkdown,
  renderFullMarkdown,
  renderLlmsTxt,
  type LiveTelemetrySummary,
  type PublicUpdateSummary,
} from './agent';
import {
  formatPhoneDisplay,
  hmacSha256Hex,
  makeInitials,
  normalizeEmail,
  normalizePhone,
  randomHex,
  randomId,
  randomSixDigitCode,
  sha256Hex,
  slugify,
  timingSafeEqual,
} from './crypto';
import {
  buildHouseholdInviteEmail,
  buildLoginEmail,
  dispatchUpdateNotifications,
  escapeHtml,
  sendEmail,
  shouldDeliverForPreset,
} from './delivery';
import { parseAndGeocodeAddress } from './geocode';
import { SITE_CONFIG } from './generated/site-config';
import { cleanupDatabase, opportunisticAuthCleanup } from './hygiene';
import { serveRangeAsset } from './media';
import { handleBoardInboxEmail } from './board-inbox';
import { cronRunsDaily, cronRunsDigest, maybeStartDuesCycle, runWeeklyDigest } from './scheduled-mail';
import { handleTelemetryRequest } from './telemetry';
import {
  MAX_CSV_BYTES,
  MAX_CSV_ROWS,
  analyzeDirectoryImport,
  applyHouseholdPrivacyOverride,
  changeResidentRole,
  ensureNotificationPrefs,
  executeDirectoryImport,
  isActiveBoardOrAdmin,
  isActiveFullAdmin,
  isValidEmail,
  isValidRole,
  listAuditLogs,
  offboardHousehold,
  offboardResident,
  parseCsvRows,
  recordAuditEvent,
  restoreResident,
  revokeResidentSessions,
  revokeTargetResidentSessions,
  type ImportRowInput,
} from './governance';
import type {
  HouseholdRecord,
  NotificationPreset,
  ResidentRecord,
  UpdateCategory,
  UpdateRecord,
  WorkerEnv,
} from './types';
import { isAllowedPushEndpoint, sendWebPush } from './webpush';

const COOKIE_PREFIX = (SITE_CONFIG.cookiePrefix || 'hoa').replace(/[^a-z0-9_-]/gi, '') || 'hoa';
const SESSION_COOKIE_HTTPS = `__Host-${COOKIE_PREFIX}_session`;
const SESSION_COOKIE_DEV = `${COOKIE_PREFIX}_session`;
const SESSION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
const AUTH_CODE_TTL_MINUTES = 15;
const MAX_OTP_ATTEMPTS = 5;
const MAX_PUSH_SUBS_PER_RESIDENT = 10;

const STRICT_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://server.arcgisonline.com https://tiles.openfreemap.org; connect-src 'self' https://tiles.openfreemap.org https://server.arcgisonline.com https://api.open-meteo.com https://air-quality-api.open-meteo.com https://api.weather.gov; media-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const NEUTRAL_LOGIN_MSG =
  `If your email is on the ${SITE_CONFIG.shortName} resident roster, a 6-digit code and sign-in link are on the way. Check your inbox (and spam folder), or use "Request resident access" below if you are not listed yet.`;
const NEUTRAL_ACCESS_MSG =
  `Request received. If your address is not already active, a ${SITE_CONFIG.shortName} admin will verify it and email your sign-in instructions.`;

type AppContext = {
  Bindings: WorkerEnv;
  Variables: {
    resident: ResidentRecord | null;
  };
};

const app = new Hono<AppContext>();

function asStr(v: unknown, maxLen = 400): string {
  return typeof v === 'string' ? v.trim().slice(0, maxLen) : '';
}

async function safeJson<T extends object>(
  req: { text: () => Promise<string>; header?: (name: string) => string | undefined },
  maxBytes = 65536
): Promise<Partial<T>> {
  try {
    const lenHdr = req.header ? req.header('content-length') : undefined;
    if (lenHdr && Number.parseInt(lenHdr, 10) > maxBytes) {
      return {};
    }
    // Enforce the cap on the bytes actually received too, since chunked bodies carry no Content-Length
    const raw = await req.text();
    if (raw.length > maxBytes) {
      return {};
    }
    const val: unknown = JSON.parse(raw);
    return val && typeof val === 'object' && !Array.isArray(val) ? (val as Partial<T>) : {};
  } catch {
    return {};
  }
}

function getSessionSecret(env: WorkerEnv): string {
  const secret = (env.SESSION_SECRET || '').trim();
  if (secret.length < 32) {
    throw new Error('SESSION_SECRET is missing or too short (minimum 32 characters)');
  }
  return secret;
}

function getTrustedOrigin(env: WorkerEnv, reqUrl: string): string {
  const parsed = new URL(reqUrl);
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
    return parsed.origin;
  }
  return (env.PUBLIC_ORIGIN || SITE_CONFIG.origin).replace(/\/+$/, '');
}

function normalizeClientIp(raw: string | undefined): string {
  const ip = (raw || 'local').trim().toLowerCase();
  if (ip.includes(':')) {
    // Truncate IPv6 to /64 prefix so one residential allocation cannot fan out rate-limit buckets
    const parts = ip.split(':').filter((p, idx, arr) => !(p === '' && idx > 0 && arr[idx - 1] === ''));
    return `${parts.slice(0, 4).join(':')}::/64`;
  }
  return ip;
}

async function hashIdentifier(env: WorkerEnv, namespace: string, value: string): Promise<string> {
  const payload = `${namespace}:${value}`;
  try {
    const secret = getSessionSecret(env);
    return hmacSha256Hex(secret, payload);
  } catch {
    return sha256Hex(payload);
  }
}

async function getClientIpHash(c: { env: WorkerEnv; req: { header: (name: string) => string | undefined } }): Promise<string> {
  return hashIdentifier(c.env, 'ip', normalizeClientIp(c.req.header('cf-connecting-ip')));
}

const PUBLIC_STATELESS_PATHS = new Set([
  '/api/health',
  '/api/notifications/config',
  '/api/updates',
  '/api/telemetry',
  '/api/auth/request',
  '/api/auth/verify-code',
  '/api/auth/verify',
  '/api/auth/request-access',
  '/api/notifications/unsubscribe',
]);

function getDefaultCache(): Cache | null {
  try {
    return (globalThis as { caches?: { default?: Cache } }).caches?.default ?? null;
  } catch {
    return null;
  }
}

function safeWaitUntil(c: { executionCtx?: { waitUntil?: (p: Promise<unknown>) => void } }, promise: Promise<unknown>): void {
  try {
    const ctx = c.executionCtx;
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise.catch((err) => console.error(JSON.stringify({ event: 'waitUntil_error', error: err instanceof Error ? err.message : String(err) }))));
      return;
    }
  } catch {
    // No ExecutionContext in synthetic unit test invocations
  }
  void promise.catch(() => {});
}
async function checkRateLimit(
  env: WorkerEnv,
  bucketKey: string,
  limit: number,
  windowMinutes: number
): Promise<boolean> {
  const windowModifier = `-${Math.max(1, Math.floor(windowMinutes))} minutes`;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket_key, count, window_start)
     VALUES (?, 1, datetime('now'))
     ON CONFLICT(bucket_key) DO UPDATE SET
       count = CASE
         WHEN window_start < datetime('now', ?) THEN 1
         ELSE MIN(count + 1, ?)
       END,
       window_start = CASE
         WHEN window_start < datetime('now', ?) THEN datetime('now')
         ELSE window_start
       END
     RETURNING count`
  )
    .bind(bucketKey, windowModifier, limit + 1, windowModifier)
    .first<{ count: number }>();

  return (row?.count ?? limit + 1) <= limit;
}

function getSessionCookieName(reqUrl: string): string {
  return reqUrl.startsWith('https://') ? SESSION_COOKIE_HTTPS : SESSION_COOKIE_DEV;
}

const SESSION_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

async function resolveSessionResident(
  env: WorkerEnv,
  cookieVal: string | undefined,
  scheduleBackground?: (p: Promise<unknown>) => void
): Promise<ResidentRecord | null> {
  if (!cookieVal) return null;
  const parts = cookieVal.split('.');
  if (parts.length !== 2) return null;
  const [rawToken, sig] = parts;
  if (!rawToken || !sig || rawToken.length !== 64 || sig.length !== 64) return null;

  let secret: string;
  try {
    secret = getSessionSecret(env);
  } catch {
    return null;
  }

  const expectedSig = await hmacSha256Hex(secret, rawToken);
  if (!timingSafeEqual(sig, expectedSig)) return null;

  const tokenHash = await sha256Hex(rawToken);
  const row = await env.DB.prepare(
    `SELECT r.id, r.household_id, r.full_name, r.email, r.phone, r.role, r.status,
            r.show_email, r.show_phone, r.verified_at,
            s.id AS session_id, s.last_seen_at
     FROM sessions s
     JOIN residents r ON r.id = s.resident_id
     WHERE s.token_hash = ? AND s.expires_at > datetime('now') AND r.status = 'active'
     LIMIT 1`
  )
    .bind(tokenHash)
    .first<ResidentRecord & { session_id: string; last_seen_at: string }>();

  if (!row) return null;

  const lastSeenMs = Date.parse((row.last_seen_at || '').replace(' ', 'T') + 'Z');
  if (!Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs > SESSION_TOUCH_INTERVAL_MS) {
    const touchPromise = env.DB.prepare(`UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?`)
      .bind(row.session_id)
      .run();
    if (scheduleBackground) {
      scheduleBackground(touchPromise);
    } else {
      await touchPromise;
    }
  }

  return {
    id: row.id,
    household_id: row.household_id,
    full_name: row.full_name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    status: row.status,
    show_email: Number(row.show_email || 0),
    show_phone: Number(row.show_phone || 0),
    verified_at: row.verified_at,
  };
}

async function createSessionForResident(
  c: { env: WorkerEnv; req: { header: (name: string) => string | undefined; url: string }; executionCtx?: { waitUntil?: (p: Promise<unknown>) => void } },
  residentId: string
): Promise<string> {
  const secret = getSessionSecret(c.env);
  const rawToken = randomHex(32);
  const tokenHash = await sha256Hex(rawToken);
  const sig = await hmacSha256Hex(secret, rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString().replace('T', ' ').slice(0, 19);
  const ua = (c.req.header('user-agent') || '').slice(0, 220);

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO sessions (id, resident_id, token_hash, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)`
    ).bind(randomId('ses'), residentId, tokenHash, expiresAt, ua),
    c.env.DB.prepare(
      `UPDATE residents SET verified_at = COALESCE(verified_at, datetime('now')), updated_at = datetime('now') WHERE id = ?`
    ).bind(residentId),
  ]);

  // Opportunistic expired record cleanup in background so sign-in response stays fast
  safeWaitUntil(c, opportunisticAuthCleanup(c.env));

  await ensureNotificationPrefs(c.env.DB, residentId);
  return `${rawToken}.${sig}`;
}

function setSessionCookieHeader(c: Parameters<typeof setCookie>[0], signedCookie: string) {
  const isHttps = c.req.url.startsWith('https://');
  setCookie(c, getSessionCookieName(c.req.url), signedCookie, {
    httpOnly: true,
    secure: isHttps,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

function applySecurityHeaders(headers: Headers, env: WorkerEnv, isApi: boolean) {
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set('Content-Security-Policy', STRICT_CSP);
  headers.set('X-Frame-Options', 'DENY');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  headers.set('Content-Signal', CONTENT_SIGNAL_VALUE);
  if (isApi && !headers.has('Cache-Control')) {
    headers.set('Cache-Control', 'no-store');
  }
  if (env.ROBOTS_NOINDEX === 'true') {
    headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
}

// Global error handler (never leak internal stack traces)
app.onError((err, c) => {
  console.error(JSON.stringify({ event: 'worker_error', error: err.message }));
  return c.json({ error: 'Internal server error.' }, 500);
});

// Canonical hostname redirect (keeps cookies, push subscriptions, and PWA origin unified on PUBLIC_ORIGIN)
app.use('*', async (c, next) => {
  const reqUrl = new URL(c.req.url);
  const host = reqUrl.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1' && !host.endsWith('.workers.dev')) {
    const canonical = new URL((c.env.PUBLIC_ORIGIN || SITE_CONFIG.origin).replace(/\/+$/, ''));
    if (host !== canonical.hostname.toLowerCase()) {
      const target = new URL(reqUrl.pathname + reqUrl.search, canonical.origin);
      const status = c.req.method === 'GET' || c.req.method === 'HEAD' ? 301 : 308;
      return new Response(null, {
        status,
        headers: {
          Location: target.toString(),
          'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }
  }
  await next();
});

// Security headers, CSRF origin check, and session loading for /api/*
app.use('/api/*', async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const reqOrigin = new URL(c.req.url).origin;
    const originHdr = c.req.header('origin');
    const fetchSite = c.req.header('sec-fetch-site');

    // Enforce strict same-origin on browser state-changing requests
    if (originHdr && originHdr !== reqOrigin) {
      return c.json({ error: 'Cross-origin request blocked.' }, 403);
    }
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return c.json({ error: 'Cross-site request blocked.' }, 403);
    }
  }

  const pathname = new URL(c.req.url).pathname;
  if (PUBLIC_STATELESS_PATHS.has(pathname)) {
    c.set('resident', null);
  } else {
    const isHttps = c.req.url.startsWith('https://');
    const cookieVal = isHttps
      ? getCookie(c, SESSION_COOKIE_HTTPS)
      : getCookie(c, SESSION_COOKIE_DEV);
    const resident = await resolveSessionResident(c.env, cookieVal, (p) => safeWaitUntil(c, p));
    c.set('resident', resident);
  }

  await next();
  applySecurityHeaders(c.res.headers, c.env, true);
});

// ---------------------------------------------------------------------------
// HEALTH & PUBLIC CONFIG
// ---------------------------------------------------------------------------
app.get('/api/health', async (c) => {
  const startedAt = Date.now();
  let dbOk = false;
  try {
    const dbCheck = await c.env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    dbOk = dbCheck?.ok === 1;
  } catch {
    dbOk = false;
  }
  const dbLatencyMs = Date.now() - startedAt;
  return c.json(
    {
      ok: dbOk,
      status: dbOk ? 'ok' : 'degraded',
      db: dbOk ? 'ok' : 'error',
      dbLatencyMs,
      site: c.env.SITE_NAME || SITE_CONFIG.name,
      pushConfigured: Boolean(c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_KEY),
    },
    dbOk ? 200 : 503
  );
});

app.get('/api/notifications/config', (c) => {
  return c.json(
    {
      vapidPublicKey: c.env.VAPID_PUBLIC_KEY || null,
      pushSupported: Boolean(c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_KEY),
      emailSupported: true,
    },
    200,
    { 'Cache-Control': 'public, max-age=300, s-maxage=3600' }
  );
});

app.get('/api/telemetry', async (c) => {
  return handleTelemetryRequest(c.req.url, getDefaultCache(), (p) => safeWaitUntil(c, p));
});

// ---------------------------------------------------------------------------
// AUTHENTICATION (PASSWORDLESS EMAIL MAGIC LINK + 6-DIGIT CODE)
// ---------------------------------------------------------------------------
app.get('/api/auth/me', async (c) => {
  const resident = c.get('resident');
  if (!resident) {
    return c.json({ authenticated: false });
  }
  const prefs = await ensureNotificationPrefs(c.env.DB, resident.id);
  // One D1 round trip for the remaining independent reads
  const [householdRes, countsRes, membersRows] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT * FROM households WHERE id = ?`).bind(resident.household_id),
    c.env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM push_subscriptions WHERE resident_id = ?1) AS push_cnt,
              (SELECT COUNT(*) FROM sessions WHERE resident_id = ?1 AND expires_at > datetime('now')) AS session_cnt`
    ).bind(resident.id),
    c.env.DB.prepare(
      `SELECT id, full_name, email, show_email, show_phone
       FROM residents
       WHERE household_id = ? AND status = 'active'
       ORDER BY created_at ASC, full_name ASC`
    ).bind(resident.household_id),
  ]) as [
    D1Result<HouseholdRecord>,
    D1Result<{ push_cnt: number; session_cnt: number }>,
    D1Result<{ id: string; full_name: string; email: string; show_email: number; show_phone: number }>,
  ];
  const household = householdRes.results[0] ?? null;
  const counts = countsRes.results[0];

  return c.json({
    authenticated: true,
    resident: {
      id: resident.id,
      fullName: resident.full_name,
      email: resident.email,
      phone: resident.phone,
      role: resident.role,
      showEmail: Boolean(resident.show_email),
      showPhone: Boolean(resident.show_phone),
      activeSessionCount: counts?.session_cnt || 1,
    },
    household: household
      ? {
          id: household.id,
          addressLine: household.address_line.startsWith('Address private')
            ? 'Address kept private'
            : household.address_line,
          streetName: household.street_name,
          displayName: household.display_name,
          committeeRole: household.committee_role,
          bioNote: household.bio_note,
          showInDirectory: Boolean(household.show_in_directory),
          showOnMap: Boolean(household.show_on_map),
          showPhone: Boolean(resident.show_phone),
          showEmail: Boolean(resident.show_email),
          privacyLocked: Boolean(household.privacy_locked),
          privacyConsentedAt: household.privacy_consented_at,
          lat: household.lat,
          lng: household.lng,
          members: (membersRows.results || []).map((m) => ({
            id: m.id,
            fullName: m.full_name,
            email: m.email,
            isYou: m.id === resident.id,
            showEmail: Boolean(m.show_email),
            showPhone: Boolean(m.show_phone),
          })),
        }
      : null,
    prefs: {
      preset: prefs.preset,
      emailEnabled: Boolean(prefs.email_enabled),
      pushEnabled: Boolean(prefs.push_enabled),
      weeklyDigest: Boolean(prefs.weekly_digest),
      quietStartHour: prefs.quiet_start_hour,
      quietEndHour: prefs.quiet_end_hour,
      pushDeviceCount: counts?.push_cnt || 0,
    },
  });
});

app.post('/api/auth/request', async (c) => {
  const ipHash = await getClientIpHash(c);
  const ipOk = await checkRateLimit(c.env, `auth_req_ip:${ipHash}`, 10, 15);
  if (!ipOk) {
    return c.json({ error: 'Too many sign-in attempts. Wait a few minutes and try again.' }, 429);
  }

  const body = await safeJson<{ email: string }>(c.req);
  const email = normalizeEmail(asStr(body.email, 160));
  if (!isValidEmail(email)) {
    return c.json({ error: 'Enter a valid email address.' }, 400);
  }

  // Rate limit by email hash BEFORE checking membership so roster vs non-roster emails behave identically
  const emailHash = await hashIdentifier(c.env, 'auth_email', email);
  const emailOk = await checkRateLimit(c.env, `auth_req_email:${emailHash}`, 5, 15);
  if (!emailOk) {
    return c.json({ error: 'Too many sign-in attempts for this email. Wait a few minutes and try again.' }, 429);
  }

  const resident = await c.env.DB.prepare(`SELECT id, full_name, email FROM residents WHERE email = ? AND status = 'active'`)
    .bind(email)
    .first<{ id: string; full_name: string; email: string }>();

  // Byte-for-byte identical neutral message to prevent email enumeration
  if (!resident) {
    return c.json({ ok: true, message: NEUTRAL_LOGIN_MSG });
  }

  const code = randomSixDigitCode();
  const linkToken = randomHex(28);
  const codeHash = await hashIdentifier(c.env, 'otp', `${email}:${code}`);
  const linkTokenHash = await sha256Hex(linkToken);
  const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_MINUTES * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  // Keep only one live auth token per email at a time to bound OTP guessing surface
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE auth_tokens SET consumed_at = datetime('now') WHERE email = ? AND consumed_at IS NULL`).bind(email),
    c.env.DB.prepare(
      `INSERT INTO auth_tokens (id, email, code_hash, link_token_hash, expires_at, ip_hash, attempts)
       VALUES (?, ?, ?, ?, ?, ?, 0)`
    ).bind(randomId('tok'), email, codeHash, linkTokenHash, expiresAt, ipHash),
  ]);

  const origin = getTrustedOrigin(c.env, c.req.url);
  const magicLink = `${origin}/api/auth/verify?token=${encodeURIComponent(linkToken)}`;
  const emailPayload = buildLoginEmail(origin, code, magicLink);
  safeWaitUntil(
    c,
    (async () => {
      const outcome = await sendEmail(c.env, { to: resident.email, ...emailPayload });
      await c.env.DB.prepare(
        `INSERT INTO delivery_log (id, resident_id, channel, status, detail) VALUES (?, ?, 'auth_email', ?, ?)`
      )
        .bind(randomId('dlv'), resident.id, outcome.status, outcome.detail)
        .run();
    })()
  );

  return c.json({ ok: true, message: NEUTRAL_LOGIN_MSG });
});

app.post('/api/auth/verify-code', async (c) => {
  const ipHash = await getClientIpHash(c);
  const ipOk = await checkRateLimit(c.env, `auth_verify_ip:${ipHash}`, 15, 15);
  if (!ipOk) {
    return c.json({ error: 'Too many verification attempts. Wait 15 minutes and request a new code.' }, 429);
  }

  const body = await safeJson<{ email: string; code: string }>(c.req);
  const email = normalizeEmail(asStr(body.email, 160));
  const code = asStr(body.code, 16).replace(/\D/g, '');
  if (!isValidEmail(email) || code.length !== 6) {
    return c.json({ error: 'Enter your email and the 6-digit code from your inbox.' }, 400);
  }

  const emailHash = await hashIdentifier(c.env, 'verify_email', email);
  const emailOk = await checkRateLimit(c.env, `auth_verify_email:${emailHash}`, 10, 15);
  if (!emailOk) {
    return c.json({ error: 'Too many verification attempts. Wait 15 minutes and request a new code.' }, 429);
  }

  // Atomically increment attempt counter first so concurrent guesses cannot race past MAX_OTP_ATTEMPTS
  const candidate = await c.env.DB.prepare(
    `UPDATE auth_tokens
     SET attempts = attempts + 1
     WHERE id = (
       SELECT id FROM auth_tokens
       WHERE email = ? AND consumed_at IS NULL AND attempts < ? AND expires_at > datetime('now')
       ORDER BY created_at DESC LIMIT 1
     )
       AND consumed_at IS NULL AND attempts < ?
     RETURNING id, code_hash`
  )
    .bind(email, MAX_OTP_ATTEMPTS, MAX_OTP_ATTEMPTS)
    .first<{ id: string; code_hash: string }>();

  if (!candidate) {
    return c.json({ error: 'That code is invalid or expired. Request a fresh code to continue.' }, 401);
  }

  const expectedHash = await hashIdentifier(c.env, 'otp', `${email}:${code}`);
  const matched = timingSafeEqual(candidate.code_hash, expectedHash);

  if (!matched) {
    return c.json({ error: 'That code is invalid or expired. Request a fresh code to continue.' }, 401);
  }

  // Atomic single-use consumption prevents concurrent replay of the same OTP
  const consumed = await c.env.DB.prepare(
    `UPDATE auth_tokens SET consumed_at = datetime('now') WHERE id = ? AND consumed_at IS NULL RETURNING id`
  )
    .bind(candidate.id)
    .first<{ id: string }>();
  if (!consumed) {
    return c.json({ error: 'That code is invalid or expired. Request a fresh code to continue.' }, 401);
  }

  const resident = await c.env.DB.prepare(`SELECT id FROM residents WHERE email = ? AND status = 'active'`)
    .bind(email)
    .first<{ id: string }>();
  if (!resident) {
    return c.json({ error: 'That code is invalid or expired.' }, 401);
  }

  const signedCookie = await createSessionForResident(c, resident.id);
  setSessionCookieHeader(c, signedCookie);
  return c.json({ ok: true });
});

function renderExpiredLinkPage(env: WorkerEnv): string {
  const siteName = escapeHtml(env.SITE_NAME || SITE_CONFIG.name);
  const p = SITE_CONFIG.theme?.light || {};
  const ink = p.ink || '#0B253C';
  const navy = p.navy || '#0C3B60';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign-in link expired</title></head><body style="font-family:-apple-system,sans-serif;max-width:480px;margin:48px auto;padding:20px;color:${ink};"><h2>That sign-in link has expired</h2><p>Magic links work once and expire after ${AUTH_CODE_TTL_MINUTES} minutes. Head back to ${siteName} to request a fresh code.</p><p><a href="/" style="color:${navy};font-weight:600;">Return to ${siteName}</a></p></body></html>`;
}

/** Emails every active board member and admin (used for access requests and household invites). */
async function notifyBoardMembers(env: WorkerEnv, msg: { subject: string; text: string; html: string }): Promise<void> {
  const admins = await env.DB.prepare(
    `SELECT email FROM residents WHERE role IN ('admin', 'board') AND status = 'active'`
  ).all<{ email: string }>();
  for (const a of admins.results) {
    await sendEmail(env, { to: a.email, ...msg });
  }
}

// GET renders a safe POST confirmation page so corporate email link-scanners cannot burn the magic link
app.get('/api/auth/verify', async (c) => {
  const token = (c.req.query('token') || '').trim();
  const siteName = escapeHtml(c.env.SITE_NAME || SITE_CONFIG.name);
  const shortName = escapeHtml(SITE_CONFIG.shortName);
  const p = SITE_CONFIG.theme?.light || {};
  const bg = p.bg || '#F3F6FA';
  const paper = p.paper || '#FFFFFF';
  const line = p.line || '#D2DFEC';
  const ink = p.ink || '#0B253C';
  const body = p.body || '#23384A';
  const navy = p.navy || '#0C3B60';
  if (!token || !/^[a-f0-9]{40,80}$/i.test(token)) {
    return c.html(
      renderExpiredLinkPage(c.env),
      400
    );
  }
  return c.html(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Confirm sign-in</title></head><body style="font-family:-apple-system,sans-serif;max-width:460px;margin:64px auto;padding:24px;color:${ink};background:${bg};"><div style="background:${paper};border:1px solid ${line};border-radius:12px;padding:28px;"><h2 style="margin:0 0 10px;color:${navy};">Complete your ${shortName} sign-in</h2><p style="margin:0 0 20px;color:${body};line-height:1.55;">Click the button below to finish signing in on this browser. This extra step stops automated email scanners from using up your link.</p><form method="POST" action="/api/auth/verify"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit" style="background:${navy};color:#FFFFFF;border:0;border-radius:7px;padding:12px 20px;font-size:15px;font-weight:600;cursor:pointer;">Continue to ${siteName}</button></form></div></body></html>`
  );
});

app.post('/api/auth/verify', async (c) => {
  const ipHash = await getClientIpHash(c);
  const ipOk = await checkRateLimit(c.env, `auth_link_ip:${ipHash}`, 30, 15);
  if (!ipOk) {
    return c.redirect('/#signin-error', 302);
  }

  const form = await c.req.parseBody().catch(() => ({} as Record<string, string>));
  const token = String(form.token || '').trim();
  if (!token || !/^[a-f0-9]{40,80}$/i.test(token)) {
    return c.redirect('/#signin-error', 302);
  }

  // Atomically consume the 224-bit link token (not locked out by wrong 6-digit code guesses)
  const linkHash = await sha256Hex(token);
  const tokenRow = await c.env.DB.prepare(
    `UPDATE auth_tokens
     SET consumed_at = datetime('now')
     WHERE link_token_hash = ? AND consumed_at IS NULL AND expires_at > datetime('now')
     RETURNING id, email`
  )
    .bind(linkHash)
    .first<{ id: string; email: string }>();

  if (!tokenRow) {
    return c.html(
      renderExpiredLinkPage(c.env),
      400
    );
  }

  const resident = await c.env.DB.prepare(`SELECT id FROM residents WHERE email = ? AND status = 'active'`)
    .bind(tokenRow.email)
    .first<{ id: string }>();
  if (!resident) {
    return c.redirect('/', 302);
  }

  const signedCookie = await createSessionForResident(c, resident.id);
  setSessionCookieHeader(c, signedCookie);
  return c.redirect('/#directory', 302);
});

app.post('/api/auth/logout', async (c) => {
  const isHttps = c.req.url.startsWith('https://');
  const cookieVal = isHttps
    ? getCookie(c, SESSION_COOKIE_HTTPS)
    : getCookie(c, SESSION_COOKIE_DEV);
  if (cookieVal) {
    const rawToken = cookieVal.split('.')[0];
    if (rawToken) {
      const tokenHash = await sha256Hex(rawToken);
      await c.env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
    }
  }
  deleteCookie(c, SESSION_COOKIE_HTTPS, { path: '/', secure: true });
  deleteCookie(c, SESSION_COOKIE_DEV, { path: '/' });
  return c.json({ ok: true });
});

app.post('/api/auth/logout-all', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);
  const revokedCount = await revokeResidentSessions(c.env.DB, resident.id);
  deleteCookie(c, SESSION_COOKIE_HTTPS, { path: '/', secure: true });
  deleteCookie(c, SESSION_COOKIE_DEV, { path: '/' });
  return c.json({ ok: true, revokedCount });
});

app.post('/api/auth/request-access', async (c) => {
  const ipHash = await getClientIpHash(c);
  const ipOk = await checkRateLimit(c.env, `access_req_ip:${ipHash}`, 5, 60);
  if (!ipOk) {
    return c.json({ error: 'Too many access requests from this network. Please try again later.' }, 429);
  }
  const globalOk = await checkRateLimit(c.env, 'access_req_global_day', 25, 1440);
  if (!globalOk) {
    return c.json({ error: 'Access request intake is temporarily full. Please try again later.' }, 429);
  }

  const body = await safeJson<{
    fullName: string;
    email: string;
    addressLine: string;
    phone: string;
    note: string;
    optInDirectory: boolean;
  }>(c.req);
  const fullName = asStr(body.fullName, 120);
  const email = normalizeEmail(asStr(body.email, 160));
  const addressLine = asStr(body.addressLine, 140);
  const phone = normalizePhone(asStr(body.phone, 40)).slice(0, 30);
  const note = asStr(body.note, 400);
  const optInDirectory = body.optInDirectory ? 1 : 0;

  if (!fullName || !isValidEmail(email) || !addressLine) {
    return c.json({ error: `Name, email, and ${SITE_CONFIG.shortName} street address are required.` }, 400);
  }

  // Return identical neutral message whether email exists or already has a pending request (zero enumeration + dedupe)
  const [existing, pendingReq] = await Promise.all([
    c.env.DB.prepare(`SELECT id FROM residents WHERE email = ? AND status = 'active'`).bind(email).first(),
    c.env.DB.prepare(`SELECT id FROM access_requests WHERE email = ? AND status = 'pending' LIMIT 1`).bind(email).first(),
  ]);
  if (existing || pendingReq) {
    return c.json({ ok: true, message: NEUTRAL_ACCESS_MSG });
  }

  await c.env.DB.prepare(
    `INSERT INTO access_requests (id, full_name, email, address_line, phone, note, opt_in_directory) VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(randomId('req'), fullName, email, addressLine, phone, note, optInDirectory)
    .run();

  const origin = getTrustedOrigin(c.env, c.req.url);
  safeWaitUntil(
    c,
    notifyBoardMembers(c.env, {
      subject: `New ${SITE_CONFIG.shortName} resident access request: ${fullName}`,
      text: `${fullName} (${email}) at ${addressLine} requested access to ${SITE_CONFIG.name}.\n\nReview and approve in the Admin tab: ${origin}/#admin`,
      html: `<p><strong>${escapeHtml(fullName)}</strong> (${escapeHtml(email)}) at <strong>${escapeHtml(addressLine)}</strong> requested access to ${escapeHtml(SITE_CONFIG.name)}.</p><p><a href="${escapeHtml(origin)}/#admin">Open the Admin panel to approve or deny</a></p>`,
    })
  );

  return c.json({ ok: true, message: NEUTRAL_ACCESS_MSG });
});

// ---------------------------------------------------------------------------
// AUTHENTICATED RESIDENT DIRECTORY (STRICTLY PRIVATE - 401 WHEN SIGNED OUT)
// ---------------------------------------------------------------------------
app.get('/api/directory', async (c) => {
  const resident = c.get('resident');
  if (!resident) {
    return c.json({ error: `Sign in with your ${SITE_CONFIG.shortName} resident email to view the neighbor directory.` }, 401);
  }

  // One D1 round trip; contact rows are limited to households the viewer can actually see
  const [households, residentsRows, totalStatsRes] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT * FROM households WHERE status = 'active' AND (show_in_directory = 1 OR id = ?) ORDER BY street_name ASC, CAST(street_number AS INTEGER) ASC, address_line ASC`
    ).bind(resident.household_id),
    c.env.DB.prepare(
      `SELECT r.id, r.household_id, r.email, r.phone, r.show_email, r.show_phone
       FROM residents r
       JOIN households h ON h.id = r.household_id
       WHERE r.status = 'active' AND h.status = 'active' AND (h.show_in_directory = 1 OR h.id = ?)
       ORDER BY r.full_name ASC`
    ).bind(resident.household_id),
    c.env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM households WHERE status = 'active') AS total_households, (SELECT COUNT(*) FROM residents WHERE status = 'active') AS total_residents`
    ),
  ]) as [
    D1Result<HouseholdRecord>,
    D1Result<{ id: string; household_id: string; email: string; phone: string; show_email: number; show_phone: number }>,
    D1Result<{ total_households: number; total_residents: number }>,
  ];

  const byHousehold = new Map<
    string,
    Array<{ id: string; email: string; phone: string; show_email: number; show_phone: number }>
  >();
  for (const r of residentsRows.results) {
    const list = byHousehold.get(r.household_id) || [];
    list.push(r);
    byHousehold.set(r.household_id, list);
  }

  const items = households.results.map((h) => {
    const members = byHousehold.get(h.id) || [];
    const isMine = h.id === resident.household_id;
    const emails = members
      .filter((m) => Boolean(m.show_email) && Boolean(m.email))
      .map((m) => m.email);
    const phones = members
      .filter((m) => Boolean(m.show_phone) && Boolean(m.phone))
      .map((m) => formatPhoneDisplay(m.phone))
      .filter(Boolean);

    const isPrivateAddr = h.address_line.startsWith('Address private');
    return {
      id: h.id,
      isMine,
      initials: makeInitials(h.display_name),
      displayName: h.display_name,
      addressLine: isPrivateAddr ? 'Address kept private' : h.address_line,
      streetName: isPrivateAddr ? '' : h.street_name,
      committeeRole: h.committee_role,
      bioNote: h.bio_note,
      coords: !isPrivateAddr && h.show_on_map && h.lat != null && h.lng != null ? [h.lat, h.lng] : null,
      emails,
      phones,
      showInDirectory: Boolean(h.show_in_directory),
      showOnMap: Boolean(h.show_on_map),
      showPhone: isMine ? Boolean(resident.show_phone) : phones.length > 0,
      showEmail: isMine ? Boolean(resident.show_email) : emails.length > 0,
    };
  });

  const totalStats = totalStatsRes.results[0];

  return c.json({
    households: items,
    stats: {
      visibleHouseholds: items.length,
      totalHouseholds: totalStats?.total_households || items.length,
      totalResidents: totalStats?.total_residents || 0,
    },
  });
});

app.patch('/api/directory/me', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);

  const body = await safeJson<{
    displayName: string;
    committeeRole: string;
    bioNote: string;
    phone: string;
    showInDirectory: boolean;
    showOnMap: boolean;
    showPhone: boolean;
    showEmail: boolean;
  }>(c.req);

  const current = await c.env.DB.prepare(`SELECT * FROM households WHERE id = ?`)
    .bind(resident.household_id)
    .first<HouseholdRecord>();
  if (!current) return c.json({ error: 'Household not found.' }, 404);

  if (current.privacy_locked) {
    const triesToEnable =
      (body.showInDirectory === true && !current.show_in_directory) ||
      (body.showOnMap === true && !current.show_on_map) ||
      (body.showEmail === true && !resident.show_email) ||
      (body.showPhone === true && !resident.show_phone) ||
      (typeof body.bioNote === 'string' && body.bioNote.trim().length > 0 && body.bioNote.trim() !== current.bio_note) ||
      (typeof body.committeeRole === 'string' && body.committeeRole.trim().length > 0 && body.committeeRole.trim() !== current.committee_role);
    if (triesToEnable) {
      return c.json(
        { error: 'Directory visibility for your household is locked by a site admin. Contact the Board to unlock.' },
        403
      );
    }
  }

  const allowedCommittees = new Set(['', ...(SITE_CONFIG.committees || ['Board'])]);
  const requestedCommittee = typeof body.committeeRole === 'string' ? body.committeeRole.trim().slice(0, 60) : current.committee_role;
  if (!allowedCommittees.has(requestedCommittee)) {
    return c.json({ error: 'Select a valid neighborhood committee option.' }, 400);
  }
  if (requestedCommittee.toLowerCase() === 'board' && !isActiveBoardOrAdmin(resident)) {
    return c.json({ error: 'Only verified Board members or site admins can set the Board badge.' }, 403);
  }

  const displayName = (typeof body.displayName === 'string' ? body.displayName.trim().slice(0, 120) : current.display_name) || current.display_name;
  const committeeRole = requestedCommittee;
  const bioNote = typeof body.bioNote === 'string' ? body.bioNote.trim().slice(0, 400) : current.bio_note;
  const showInDirectory = body.showInDirectory !== undefined ? (body.showInDirectory ? 1 : 0) : current.show_in_directory;
  const showOnMap = body.showOnMap !== undefined ? (body.showOnMap ? 1 : 0) : current.show_on_map;
  const showPhone = body.showPhone !== undefined ? (body.showPhone ? 1 : 0) : resident.show_phone;
  const showEmail = body.showEmail !== undefined ? (body.showEmail ? 1 : 0) : resident.show_email;
  const nextPhoneVal = body.phone !== undefined ? normalizePhone(body.phone).slice(0, 30) : resident.phone;

  await c.env.DB.prepare(
    `UPDATE residents
     SET phone = ?, show_email = ?, show_phone = ?, updated_at = datetime('now')
     WHERE id = ?`
  )
    .bind(nextPhoneVal, showEmail, showPhone, resident.id)
    .run();

  await c.env.DB.prepare(
    `UPDATE households
     SET display_name = ?, committee_role = ?, bio_note = ?,
         show_in_directory = ?, show_on_map = ?,
         show_phone = CASE WHEN EXISTS(SELECT 1 FROM residents WHERE household_id = ? AND status = 'active' AND show_phone = 1) THEN 1 ELSE 0 END,
         show_email = CASE WHEN EXISTS(SELECT 1 FROM residents WHERE household_id = ? AND status = 'active' AND show_email = 1) THEN 1 ELSE 0 END,
         privacy_consented_at = datetime('now'),
         updated_at = datetime('now')
     WHERE id = ?`
  )
    .bind(
      displayName,
      committeeRole,
      bioNote,
      showInDirectory,
      showOnMap,
      resident.household_id,
      resident.household_id,
      resident.household_id
    )
    .run();

  return c.json({ ok: true });
});

const MAX_RESIDENTS_PER_HOUSEHOLD = 6;

app.post('/api/household/invite', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);

  const ipHash = await getClientIpHash(c);
  const resOk = await checkRateLimit(c.env, `hh_invite_res:${resident.id}`, 5, 60);
  const ipOk = await checkRateLimit(c.env, `hh_invite_ip:${ipHash}`, 10, 60);
  if (!resOk || !ipOk) {
    return c.json({ error: 'Too many household invites sent recently. Try again in an hour.' }, 429);
  }

  const body = await safeJson<{ fullName: string; email: string; phone?: string }>(c.req);
  const fullName = asStr(body.fullName, 120);
  const email = normalizeEmail(asStr(body.email, 160));
  const phone = normalizePhone(asStr(body.phone, 30)).slice(0, 30);

  if (fullName.length < 2) {
    return c.json({ error: "Enter the person's full name." }, 400);
  }
  if (!isValidEmail(email)) {
    return c.json({ error: 'Enter a valid email address.' }, 400);
  }

  const household = await c.env.DB.prepare(`SELECT * FROM households WHERE id = ? AND status = 'active'`)
    .bind(resident.household_id)
    .first<HouseholdRecord>();
  if (!household) {
    return c.json({ error: 'Active household not found.' }, 404);
  }
  if (household.privacy_locked) {
    return c.json(
      { error: 'Household visibility is locked by a site admin. Contact the Board before adding residents.' },
      403
    );
  }

  const activeCountRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM residents WHERE household_id = ? AND status = 'active'`
  )
    .bind(household.id)
    .first<{ cnt: number }>();
  if ((activeCountRow?.cnt || 0) >= MAX_RESIDENTS_PER_HOUSEHOLD) {
    return c.json(
      { error: `Up to ${MAX_RESIDENTS_PER_HOUSEHOLD} active residents can share one household. Contact the Board if you need more.` },
      409
    );
  }

  const existing = await c.env.DB.prepare(`SELECT id, household_id, status FROM residents WHERE LOWER(email) = LOWER(?)`)
    .bind(email)
    .first<{ id: string; household_id: string; status: string }>();
  if (existing) {
    if (existing.status === 'archived') {
      return c.json(
        { error: 'That email was previously archived and requires a site admin to restore.' },
        409
      );
    }
    if (existing.household_id === household.id) {
      return c.json({ error: 'That email is already active in your household.' }, 409);
    }
    return c.json(
      { error: 'That email is already registered to another household. Contact the Board if an address changed.' },
      409
    );
  }

  const newResidentId = randomId('res');
  await c.env.DB.prepare(
    `INSERT INTO residents (id, household_id, full_name, email, phone, role, status, show_email, show_phone, source, invited_by_resident_id)
     VALUES (?, ?, ?, ?, ?, 'resident', 'active', 0, 0, 'household_invite', ?)`
  )
    .bind(newResidentId, household.id, fullName, email, phone, resident.id)
    .run();

  await ensureNotificationPrefs(c.env.DB, newResidentId);

  await recordAuditEvent(c.env.DB, {
    actorResidentId: resident.id,
    actorEmail: resident.email,
    actorRole: resident.role,
    action: 'household.member_invited',
    targetType: 'resident',
    targetId: newResidentId,
    targetLabel: `${fullName} <${email}> (${household.address_line})`,
    reason: 'Added co-resident to own household',
    metadata: {
      householdId: household.id,
      invitedByResidentId: resident.id,
      showEmailDefault: false,
      showPhoneDefault: false,
    },
    ipHash,
  });

  const origin = getTrustedOrigin(c.env, c.req.url);
  const mail = buildHouseholdInviteEmail(origin, resident.full_name, household.address_line);
  safeWaitUntil(c, sendEmail(c.env, { to: email, ...mail }));
  // Self-service invites grant directory access immediately, so the Board gets an after-the-fact
  // notice it can act on (offboard from the Admin tab) if the person does not live there.
  safeWaitUntil(
    c,
    notifyBoardMembers(c.env, {
      subject: `${SITE_CONFIG.shortName} household invite: ${fullName} added to ${household.address_line}`,
      text: `${resident.full_name} added ${fullName} (${email}) as a resident of ${household.address_line}. They can sign in and see the neighbor directory now.\n\nIf this person does not live there, offboard them in the Admin tab: ${origin}/#admin`,
      html: `<p><strong>${escapeHtml(resident.full_name)}</strong> added <strong>${escapeHtml(fullName)}</strong> (${escapeHtml(email)}) as a resident of <strong>${escapeHtml(household.address_line)}</strong>. They can sign in and see the neighbor directory now.</p><p>If this person does not live there, <a href="${escapeHtml(origin)}/#admin">offboard them in the Admin panel</a>.</p>`,
    })
  );

  return c.json(
    {
      ok: true,
      member: {
        id: newResidentId,
        fullName,
        email,
        isYou: false,
        showEmail: false,
        showPhone: false,
      },
      message: `Added ${fullName} to your household and sent an invite to ${email}. Their email and phone stay hidden until they opt in.`,
    },
    201
  );
});

// ---------------------------------------------------------------------------
// SUBSCRIPTIONS & LOW-FATIGUE NOTIFICATIONS
// ---------------------------------------------------------------------------
app.get('/api/notifications/prefs', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);
  const prefs = await ensureNotificationPrefs(c.env.DB, resident.id);
  const countRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE resident_id = ?`
  )
    .bind(resident.id)
    .first<{ cnt: number }>();

  return c.json({
    preset: prefs.preset,
    emailEnabled: Boolean(prefs.email_enabled),
    pushEnabled: Boolean(prefs.push_enabled),
    weeklyDigest: Boolean(prefs.weekly_digest),
    quietStartHour: prefs.quiet_start_hour,
    quietEndHour: prefs.quiet_end_hour,
    pushDeviceCount: countRow?.cnt || 0,
  });
});

app.patch('/api/notifications/prefs', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);

  const current = await ensureNotificationPrefs(c.env.DB, resident.id);
  const body = await safeJson<{
    preset: NotificationPreset;
    emailEnabled: boolean;
    pushEnabled: boolean;
    weeklyDigest: boolean;
    quietStartHour: number;
    quietEndHour: number;
  }>(c.req);

  const validPresets: NotificationPreset[] = ['essentials', 'balanced', 'everything'];
  const preset = body.preset && validPresets.includes(body.preset) ? body.preset : current.preset;
  const emailEnabled = body.emailEnabled !== undefined ? (body.emailEnabled ? 1 : 0) : current.email_enabled;
  const pushEnabled = body.pushEnabled !== undefined ? (body.pushEnabled ? 1 : 0) : current.push_enabled;
  const weeklyDigest = body.weeklyDigest !== undefined ? (body.weeklyDigest ? 1 : 0) : Number(current.weekly_digest || 0);
  const quietStart =
    typeof body.quietStartHour === 'number' && body.quietStartHour >= 0 && body.quietStartHour <= 23
      ? Math.floor(body.quietStartHour)
      : current.quiet_start_hour;
  const quietEnd =
    typeof body.quietEndHour === 'number' && body.quietEndHour >= 0 && body.quietEndHour <= 23
      ? Math.floor(body.quietEndHour)
      : current.quiet_end_hour;

  await c.env.DB.prepare(
    `UPDATE notification_prefs
     SET preset = ?, email_enabled = ?, push_enabled = ?, weekly_digest = ?, quiet_start_hour = ?, quiet_end_hour = ?, updated_at = datetime('now')
     WHERE resident_id = ?`
  )
    .bind(preset, emailEnabled, pushEnabled, weeklyDigest, quietStart, quietEnd, resident.id)
    .run();

  return c.json({ ok: true, preset, emailEnabled: Boolean(emailEnabled), pushEnabled: Boolean(pushEnabled), weeklyDigest: Boolean(weeklyDigest) });
});

app.post('/api/notifications/push/subscribe', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);

  const body = await safeJson<{ endpoint: string; keys: { p256dh?: string; auth?: string } }>(c.req);
  const endpoint = asStr(body.endpoint, 4096);
  const p256dh = asStr(body.keys?.p256dh, 200);
  const auth = asStr(body.keys?.auth, 100);

  // Strict Web Push SSRF allowlist: only official Apple/Google/Mozilla/Microsoft/Samsung push hosts
  if (!isAllowedPushEndpoint(endpoint) || p256dh.length < 40 || p256dh.length > 140 || auth.length < 16 || auth.length > 64) {
    return c.json({ error: 'Invalid or unsupported browser push subscription endpoint.' }, 400);
  }

  const subCount = await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE resident_id = ?`)
    .bind(resident.id)
    .first<{ cnt: number }>();
  if ((subCount?.cnt || 0) >= MAX_PUSH_SUBS_PER_RESIDENT) {
    await c.env.DB.prepare(
      `DELETE FROM push_subscriptions
       WHERE id IN (
         SELECT id FROM push_subscriptions WHERE resident_id = ?
         ORDER BY COALESCE(last_used_at, created_at) ASC
         LIMIT ?
       )`
    )
      .bind(resident.id, (subCount?.cnt || 0) - MAX_PUSH_SUBS_PER_RESIDENT + 1)
      .run();
  }

  await ensureNotificationPrefs(c.env.DB, resident.id);
  const ua = (c.req.header('user-agent') || '').slice(0, 220);

  await c.env.DB.prepare(
    `INSERT INTO push_subscriptions (id, resident_id, endpoint, p256dh, auth, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET resident_id = excluded.resident_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`
  )
    .bind(randomId('psh'), resident.id, endpoint, p256dh, auth, ua)
    .run();

  await c.env.DB.prepare(
    `UPDATE notification_prefs SET push_enabled = 1, updated_at = datetime('now') WHERE resident_id = ?`
  )
    .bind(resident.id)
    .run();

  return c.json({ ok: true });
});

app.delete('/api/notifications/push/subscribe', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);

  const body = await safeJson<{ endpoint: string }>(c.req);
  if (body.endpoint) {
    await c.env.DB.prepare(`DELETE FROM push_subscriptions WHERE resident_id = ? AND endpoint = ?`)
      .bind(resident.id, body.endpoint)
      .run();
  } else {
    await c.env.DB.prepare(`DELETE FROM push_subscriptions WHERE resident_id = ?`)
      .bind(resident.id)
      .run();
  }

  const remaining = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE resident_id = ?`
  )
    .bind(resident.id)
    .first<{ cnt: number }>();

  if (!remaining?.cnt) {
    await c.env.DB.prepare(
      `UPDATE notification_prefs SET push_enabled = 0, updated_at = datetime('now') WHERE resident_id = ?`
    )
      .bind(resident.id)
      .run();
  }
  return c.json({ ok: true, remaining: remaining?.cnt || 0 });
});

app.post('/api/notifications/test-push', async (c) => {
  const resident = c.get('resident');
  if (!resident) return c.json({ error: 'Sign in required.' }, 401);
  if (!c.env.VAPID_PUBLIC_KEY || !c.env.VAPID_PRIVATE_KEY) {
    return c.json({ error: 'Web Push keys are not configured on this server yet.' }, 503);
  }

  const ok = await checkRateLimit(c.env, `test_push:${resident.id}`, 5, 15);
  if (!ok) {
    return c.json({ error: 'Too many test notifications in a short window. Try again in a few minutes.' }, 429);
  }

  const subs = await c.env.DB.prepare(
    `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE resident_id = ?`
  )
    .bind(resident.id)
    .all<{ id: string; endpoint: string; p256dh: string; auth: string }>();

  if (subs.results.length === 0) {
    return c.json({ error: 'Enable notifications on this device first before sending a test.' }, 400);
  }

  const origin = getTrustedOrigin(c.env, c.req.url);
  let delivered = 0;
  const details: string[] = [];

  for (const sub of subs.results) {
    if (!isAllowedPushEndpoint(sub.endpoint)) continue;
    const res = await sendWebPush(
      sub,
      {
        title: c.env.SITE_NAME || SITE_CONFIG.name,
        body: 'Desktop & mobile alerts are working. You will only hear from us based on the frequency you picked.',
        url: `${origin}/#alerts`,
        tag: `${SITE_CONFIG.slug}-test`,
        urgency: 'normal',
      },
      {
        subject: c.env.VAPID_SUBJECT || SITE_CONFIG.vapidSubject || `mailto:${c.env.MAIL_FROM || SITE_CONFIG.mailFrom}`,
        publicKey: c.env.VAPID_PUBLIC_KEY,
        privateKey: c.env.VAPID_PRIVATE_KEY,
      }
    );
    if (res.ok) delivered++;
    if (res.gone) {
      await c.env.DB.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(sub.id).run();
    }
    details.push(res.ok ? 'delivered' : `HTTP ${res.status || 'error'}`);
  }

  return c.json({ ok: delivered > 0, delivered, totalDevices: subs.results.length, details });
});

// Safe POST-confirmed unsubscribe so email link scanners cannot accidentally opt residents out
app.get('/api/notifications/unsubscribe', (c) => {
  const token = (c.req.query('token') || '').trim();
  const shortName = escapeHtml(SITE_CONFIG.shortName);
  const p = SITE_CONFIG.theme?.light || {};
  const bg = p.bg || '#F3F6FA';
  const paper = p.paper || '#FFFFFF';
  const line = p.line || '#D2DFEC';
  const ink = p.ink || '#0B253C';
  const body = p.body || '#23384A';
  const navy = p.navy || '#0C3B60';
  return c.html(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribe from ${shortName} emails</title></head><body style="font-family:-apple-system,sans-serif;max-width:460px;margin:64px auto;padding:24px;color:${ink};background:${bg};"><div style="background:${paper};border:1px solid ${line};border-radius:12px;padding:28px;"><h2 style="margin:0 0 10px;color:${navy};">Unsubscribe from ${shortName} emails?</h2><p style="margin:0 0 20px;color:${body};line-height:1.55;">Confirm below to stop receiving neighborhood update emails. You can turn them back on anytime in the Alerts tab.</p><form method="POST" action="/api/notifications/unsubscribe"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit" style="background:${navy};color:#FFFFFF;border:0;border-radius:7px;padding:11px 18px;font-size:15px;font-weight:600;cursor:pointer;">Confirm email unsubscribe</button></form></div></body></html>`
  );
});

app.post('/api/notifications/unsubscribe', async (c) => {
  const ipHash = await getClientIpHash(c);
  const ipOk = await checkRateLimit(c.env, `unsub_ip:${ipHash}`, 30, 15);
  if (!ipOk) {
    return c.text('Too many requests. Please try again in a few minutes.', 429);
  }
  const form = await c.req.parseBody().catch(() => ({} as Record<string, string>));
  const token = String(form.token || c.req.query('token') || '').trim();
  const shortName = escapeHtml(SITE_CONFIG.shortName);
  const p = SITE_CONFIG.theme?.light || {};
  const ink = p.ink || '#0B253C';
  const navy = p.navy || '#0C3B60';
  if (token && /^[a-f0-9]{16,80}$/i.test(token)) {
    await c.env.DB.prepare(
      `UPDATE notification_prefs SET email_enabled = 0, updated_at = datetime('now') WHERE unsubscribe_token = ?`
    )
      .bind(token)
      .run();
  }
  return c.html(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email preferences updated</title></head><body style="font-family:-apple-system,sans-serif;max-width:480px;margin:48px auto;padding:20px;color:${ink};"><h2>You're unsubscribed from ${shortName} emails</h2><p>You won't receive neighborhood update emails from this site anymore. You can turn emails or desktop alerts back on anytime in the Alerts tab.</p><p><a href="/#alerts" style="color:${navy};font-weight:600;">Manage your alert settings</a></p></body></html>`
  );
});

// ---------------------------------------------------------------------------
// PUBLIC UPDATES FEED (EDGE-CACHED WITH INVALIDATION ON PUBLISH)
// ---------------------------------------------------------------------------
function invalidatePublicFeedCaches(c: { req: { url: string }; executionCtx?: { waitUntil?: (p: Promise<unknown>) => void } }) {
  const cache = getDefaultCache();
  if (!cache) return;
  const origin = new URL(c.req.url).origin;
  safeWaitUntil(
    c,
    Promise.all([
      cache.delete(new Request(`${origin}/api/updates`, { method: 'GET' })),
      cache.delete(new Request(`${origin}/podcast.xml`, { method: 'GET' })),
      cache.delete(new Request(`${origin}/llms-full.txt`, { method: 'GET' })),
      cache.delete(new Request(`${origin}/?format=markdown`, { method: 'GET' })),
    ])
  );
}

app.get('/api/updates', async (c) => {
  const cache = getDefaultCache();
  const origin = new URL(c.req.url).origin;
  const cacheKey = new Request(`${origin}/api/updates`, { method: 'GET' });
  const ifNoneMatch = c.req.header('if-none-match');

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const etag = cached.headers.get('etag');
      if (ifNoneMatch && etag && ifNoneMatch.trim() === etag) {
        return new Response(null, { status: 304, headers: new Headers(cached.headers) });
      }
      const headers = new Headers(cached.headers);
      headers.set('X-Cache', 'HIT');
      return new Response(cached.body, { status: cached.status, headers });
    }
  }

  const rows = await c.env.DB.prepare(
    `SELECT id, slug, title, category, author_label, is_official, ai_assisted,
            audio_url, audio_duration, summary, body_paragraphs_json, published_at
     FROM updates ORDER BY published_at DESC LIMIT 20`
  ).all<UpdateRecord>();

  const updates = rows.results.map((u) => {
    let paragraphs: string[] = [];
    try {
      paragraphs = JSON.parse(u.body_paragraphs_json);
    } catch {
      paragraphs = [u.summary];
    }
    return {
      id: u.id,
      slug: u.slug,
      title: u.title,
      category: u.category,
      authorLabel: u.author_label,
      isOfficial: Boolean(u.is_official),
      aiAssisted: Boolean(u.ai_assisted),
      audioUrl: u.audio_url,
      audioDuration: u.audio_duration,
      summary: u.summary,
      paragraphs,
      publishedAt: u.published_at,
    };
  });

  const payload = JSON.stringify({ updates });
  const etag = `"upd-${await sha256Hex(payload).then((h) => h.slice(0, 16))}"`;
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=15, s-maxage=300, stale-while-revalidate=600',
    ETag: etag,
    'X-Cache': 'MISS',
  });

  if (ifNoneMatch && ifNoneMatch.trim() === etag) {
    return new Response(null, { status: 304, headers });
  }

  const res = new Response(payload, { status: 200, headers });
  if (cache) {
    safeWaitUntil(c, cache.put(cacheKey, res.clone()));
  }
  return res;
});

// ---------------------------------------------------------------------------
// BOARD / ADMIN ENDPOINTS
// ---------------------------------------------------------------------------
app.get('/api/admin/overview', async (c) => {
  const resident = c.get('resident');
  if (!isActiveBoardOrAdmin(resident)) return c.json({ error: 'Board or admin access required.' }, 403);

  const stats = await c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM households WHERE status = 'active') AS households,
       (SELECT COUNT(*) FROM residents WHERE status = 'active') AS residents,
       (SELECT COUNT(*) FROM residents WHERE status = 'archived') AS archived_residents,
       (SELECT COUNT(*) FROM residents WHERE status = 'active' AND role = 'admin') AS active_admins,
       (SELECT COUNT(*) FROM residents WHERE status = 'active' AND role = 'board') AS active_board,
       (SELECT COUNT(*) FROM push_subscriptions p JOIN residents r ON r.id = p.resident_id WHERE r.status = 'active') AS push_devices,
       (SELECT COUNT(*) FROM access_requests WHERE status = 'pending') AS pending_requests,
       (SELECT COUNT(*) FROM updates) AS updates_count`
  ).first();

  const requests = await c.env.DB.prepare(
    `SELECT * FROM access_requests WHERE status = 'pending' ORDER BY created_at ASC LIMIT 50`
  ).all();

  const logs = await c.env.DB.prepare(
    `SELECT d.id, d.channel, d.status, d.detail, d.created_at, r.email
     FROM delivery_log d
     LEFT JOIN residents r ON r.id = d.resident_id
     ORDER BY d.created_at DESC LIMIT 25`
  ).all();

  const recentAuditLogs = await listAuditLogs(c.env.DB, { limit: 25 });

  return c.json({
    currentRole: resident.role,
    stats,
    pendingRequests: requests.results,
    recentLogs: logs.results,
    recentAuditLogs,
  });
});

app.get('/api/admin/audit-logs', async (c) => {
  const resident = c.get('resident');
  if (!isActiveBoardOrAdmin(resident)) return c.json({ error: 'Board or admin access required.' }, 403);

  const action = (c.req.query('action') || '').trim();
  const limit = Number.parseInt(c.req.query('limit') || '50', 10);
  const offset = Number.parseInt(c.req.query('offset') || '0', 10);
  const logs = await listAuditLogs(c.env.DB, {
    action,
    limit: Number.isFinite(limit) ? limit : 50,
    offset: Number.isFinite(offset) ? offset : 0,
  });
  return c.json({ logs });
});

app.get('/api/admin/residents', async (c) => {
  const resident = c.get('resident');
  if (!isActiveBoardOrAdmin(resident)) return c.json({ error: 'Board or admin access required.' }, 403);

  const statusFilter = (c.req.query('status') || 'active').trim();
  const q = (c.req.query('q') || '').trim().toLowerCase();

  const whereClause =
    statusFilter === 'archived'
      ? `WHERE r.status = 'archived'`
      : statusFilter === 'all'
        ? ''
        : `WHERE r.status = 'active'`;

  const rows = await c.env.DB.prepare(
    `SELECT r.id, r.household_id, r.full_name, r.email, r.phone, r.role, r.status,
            r.verified_at, r.archived_at, r.archived_reason, r.source, r.last_synced_at, r.role_updated_at,
            h.address_line, h.display_name, h.committee_role, h.status AS household_status,
            h.show_in_directory, h.show_on_map, h.show_email, h.show_phone,
            h.privacy_locked, h.privacy_override_note, h.privacy_consented_at,
            (SELECT COUNT(*) FROM sessions s WHERE s.resident_id = r.id AND s.expires_at > datetime('now')) AS active_sessions,
            (SELECT COUNT(*) FROM push_subscriptions p WHERE p.resident_id = r.id) AS push_devices
     FROM residents r
     JOIN households h ON h.id = r.household_id
     ${whereClause}
     ORDER BY CASE r.role WHEN 'admin' THEN 0 WHEN 'board' THEN 1 ELSE 2 END, r.full_name ASC
     LIMIT 500`
  ).all<{
    id: string;
    household_id: string;
    full_name: string;
    email: string;
    phone: string;
    role: string;
    status: string;
    verified_at: string | null;
    archived_at: string | null;
    archived_reason: string;
    source: string;
    last_synced_at: string | null;
    role_updated_at: string | null;
    address_line: string;
    display_name: string;
    committee_role: string;
    household_status: string;
    show_in_directory: number;
    show_on_map: number;
    show_email: number;
    show_phone: number;
    privacy_locked: number;
    privacy_override_note: string;
    privacy_consented_at: string | null;
    active_sessions: number;
    push_devices: number;
  }>();

  const filtered = q
    ? rows.results.filter(
        (r) =>
          r.full_name.toLowerCase().includes(q) ||
          r.email.toLowerCase().includes(q) ||
          r.address_line.toLowerCase().includes(q) ||
          r.role.toLowerCase().includes(q)
      )
    : rows.results;

  const adminCountRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM residents WHERE role = 'admin' AND status = 'active'`
  ).first<{ cnt: number }>();

  return c.json({
    residents: filtered.map((r) => ({
      id: r.id,
      householdId: r.household_id,
      fullName: r.full_name,
      email: r.email,
      phone: formatPhoneDisplay(r.phone),
      role: r.role,
      status: r.status,
      verifiedAt: r.verified_at,
      archivedAt: r.archived_at,
      archivedReason: r.archived_reason,
      source: r.source,
      lastSyncedAt: r.last_synced_at,
      roleUpdatedAt: r.role_updated_at,
      activeSessions: r.active_sessions,
      pushDevices: r.push_devices,
      household: {
        id: r.household_id,
        addressLine: r.address_line,
        displayName: r.display_name,
        committeeRole: r.committee_role,
        status: r.household_status,
        showInDirectory: Boolean(r.show_in_directory),
        showOnMap: Boolean(r.show_on_map),
        showEmail: Boolean(r.show_email),
        showPhone: Boolean(r.show_phone),
        privacyLocked: Boolean(r.privacy_locked),
        privacyOverrideNote: r.privacy_override_note,
        privacyConsentedAt: r.privacy_consented_at,
      },
    })),
    activeAdminCount: adminCountRow?.cnt || 0,
  });
});

app.patch('/api/admin/residents/:id/role', async (c) => {
  const resident = c.get('resident');
  if (!isActiveFullAdmin(resident)) return c.json({ error: 'Site Admin role required to change roles.' }, 403);

  const body = await safeJson<{ role: string; reason: string }>(c.req);
  if (!isValidRole(body.role)) {
    return c.json({ error: 'Role must be resident, board, or admin.' }, 400);
  }

  const res = await changeResidentRole({
    db: c.env.DB,
    actor: resident,
    targetResidentId: c.req.param('id'),
    newRole: body.role,
    reason: asStr(body.reason, 400),
    ipHash: await getClientIpHash(c),
  });

  if (!res.ok) return c.json({ error: res.error }, res.status);
  if (res.selfDemoted) {
    deleteCookie(c, SESSION_COOKIE_HTTPS, { path: '/', secure: true });
    deleteCookie(c, SESSION_COOKIE_DEV, { path: '/' });
  }
  return c.json(res);
});

app.post('/api/admin/residents/:id/revoke-sessions', async (c) => {
  const resident = c.get('resident');
  if (!isActiveFullAdmin(resident)) return c.json({ error: 'Site Admin role required to revoke sessions.' }, 403);

  const body = await safeJson<{ reason: string }>(c.req);
  const res = await revokeTargetResidentSessions({
    db: c.env.DB,
    actor: resident,
    targetResidentId: c.req.param('id'),
    reason: asStr(body.reason, 400),
    ipHash: await getClientIpHash(c),
  });

  if (!res.ok) return c.json({ error: res.error }, res.status);
  if (res.selfRevoked) {
    deleteCookie(c, SESSION_COOKIE_HTTPS, { path: '/', secure: true });
    deleteCookie(c, SESSION_COOKIE_DEV, { path: '/' });
  }
  return c.json(res);
});

app.post('/api/admin/residents/:id/offboard', async (c) => {
  const resident = c.get('resident');
  if (!isActiveFullAdmin(resident)) return c.json({ error: 'Site Admin role required to offboard residents.' }, 403);

  const body = await safeJson<{ reason: string }>(c.req);
  const res = await offboardResident({
    db: c.env.DB,
    actor: resident,
    targetResidentId: c.req.param('id'),
    reason: asStr(body.reason, 400),
    ipHash: await getClientIpHash(c),
  });
  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json(res);
});

app.post('/api/admin/residents/:id/restore', async (c) => {
  const resident = c.get('resident');
  if (!isActiveFullAdmin(resident)) return c.json({ error: 'Site Admin role required to restore residents.' }, 403);

  const body = await safeJson<{ reason: string }>(c.req);
  const res = await restoreResident({
    db: c.env.DB,
    actor: resident,
    targetResidentId: c.req.param('id'),
    reason: asStr(body.reason, 400),
    ipHash: await getClientIpHash(c),
  });
  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json(res);
});

app.post('/api/admin/households/:id/offboard', async (c) => {
  const resident = c.get('resident');
  if (!isActiveFullAdmin(resident)) return c.json({ error: 'Site Admin role required to archive households.' }, 403);

  const body = await safeJson<{ reason: string }>(c.req);
  const res = await offboardHousehold({
    db: c.env.DB,
    actor: resident,
    householdId: c.req.param('id'),
    reason: asStr(body.reason, 400),
    ipHash: await getClientIpHash(c),
  });
  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json(res);
});

app.patch('/api/admin/households/:id/privacy', async (c) => {
  const resident = c.get('resident');
  if (!isActiveFullAdmin(resident)) return c.json({ error: 'Site Admin role required for privacy overrides.' }, 403);

  const body = await safeJson<{
    showInDirectory?: boolean;
    showOnMap?: boolean;
    showEmail?: boolean;
    showPhone?: boolean;
    privacyLocked?: boolean;
    clearBioNote?: boolean;
    clearCommitteeRole?: boolean;
    reason?: string;
  }>(c.req);

  const res = await applyHouseholdPrivacyOverride({
    db: c.env.DB,
    actor: resident,
    householdId: c.req.param('id'),
    input: body,
    ipHash: await getClientIpHash(c),
  });
  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json(res);
});

app.post('/api/admin/updates/preview', async (c) => {
  const resident = c.get('resident');
  if (!isActiveBoardOrAdmin(resident)) return c.json({ error: 'Board or admin access required.' }, 403);

  const body = await safeJson<{ category: UpdateCategory }>(c.req);
  const category: UpdateCategory =
    body.category === 'urgent' || body.category === 'community' ? body.category : 'seasonal';

  const rows = await c.env.DB.prepare(
    `SELECT r.id,
            COALESCE(p.preset, 'balanced') AS preset,
            COALESCE(p.email_enabled, 1) AS email_enabled,
            COALESCE(p.push_enabled, 0) AS push_enabled,
            (SELECT COUNT(*) FROM push_subscriptions s WHERE s.resident_id = r.id) AS push_devices
     FROM residents r
     LEFT JOIN notification_prefs p ON p.resident_id = r.id
     WHERE r.status = 'active'`
  ).all<{
    id: string;
    preset: NotificationPreset;
    email_enabled: number;
    push_enabled: number;
    push_devices: number;
  }>();

  let matchedResidents = 0;
  let emailCount = 0;
  let pushCount = 0;

  for (const r of rows.results) {
    if (!shouldDeliverForPreset(r.preset, category)) continue;
    matchedResidents++;
    if (r.email_enabled) emailCount++;
    if (r.push_enabled && r.push_devices > 0) pushCount += r.push_devices;
  }

  return c.json({ category, matchedResidents, emailCount, pushCount });
});

app.post('/api/admin/updates', async (c) => {
  const resident = c.get('resident');
  if (!isActiveBoardOrAdmin(resident)) return c.json({ error: 'Board or admin access required.' }, 403);

  const body = await safeJson<{
    title: string;
    category: UpdateCategory;
    authorLabel: string;
    isOfficial: boolean;
    aiAssisted: boolean;
    bodyText: string;
    sendNotifications: boolean;
  }>(c.req);

  const title = asStr(body.title, 140);
  const category: UpdateCategory =
    body.category === 'urgent' || body.category === 'community' ? body.category : 'seasonal';
  const authorLabel = asStr(body.authorLabel, 100) || resident.full_name.slice(0, 100);
  const isOfficial = body.isOfficial ? 1 : 0;
  const aiAssisted = body.aiAssisted ? 1 : 0;
  const paragraphs = asStr(body.bodyText, 12000)
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (!title || paragraphs.length === 0) {
    return c.json({ error: 'Enter a headline and at least one paragraph.' }, 400);
  }

  const id = randomId('upd');
  const slug = `${slugify(title)}-${Date.now().toString(36).slice(-4)}`;
  const summary = paragraphs[0].slice(0, 220);
  const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19);

  const record: UpdateRecord = {
    id,
    slug,
    title,
    category,
    author_label: authorLabel,
    is_official: isOfficial,
    ai_assisted: aiAssisted,
    audio_url: null,
    audio_duration: null,
    summary,
    body_paragraphs_json: JSON.stringify(paragraphs),
    published_at: nowIso,
    published_by_resident_id: resident.id,
    notified_email_count: 0,
    notified_push_count: 0,
    notified_sms_count: 0,
  };

  await c.env.DB.prepare(
    `INSERT INTO updates (id, slug, title, category, author_label, is_official, ai_assisted, summary, body_paragraphs_json, published_at, published_by_resident_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      record.id,
      record.slug,
      record.title,
      record.category,
      record.author_label,
      record.is_official,
      record.ai_assisted,
      record.summary,
      record.body_paragraphs_json,
      record.published_at,
      record.published_by_resident_id
    )
    .run();

  invalidatePublicFeedCaches(c);
  await recordAuditEvent(c.env.DB, {
    actorResidentId: resident.id,
    actorEmail: resident.email,
    actorRole: resident.role,
    action: 'update.published',
    targetType: 'update',
    targetId: id,
    targetLabel: title,
    metadata: {
      slug,
      category,
      isOfficial: Boolean(isOfficial),
      aiAssisted: Boolean(aiAssisted),
      sendNotifications: body.sendNotifications !== false,
    },
    ipHash: await getClientIpHash(c),
  });

  if (body.sendNotifications !== false) {
    safeWaitUntil(c, dispatchUpdateNotifications(c.env, record));
  }

  return c.json({ ok: true, id, slug });
});

app.post('/api/admin/access-requests/:id/decision', async (c) => {
  const resident = c.get('resident');
  if (!isActiveBoardOrAdmin(resident)) return c.json({ error: 'Board or admin access required.' }, 403);

  const reqId = c.req.param('id');
  const body = await safeJson<{ decision: 'approve' | 'deny'; reason?: string }>(c.req);
  if (body.decision !== 'approve' && body.decision !== 'deny') {
    return c.json({ error: 'Decision must be approve or deny.' }, 400);
  }

  const reqRow = await c.env.DB.prepare(`SELECT * FROM access_requests WHERE id = ?`)
    .bind(reqId)
    .first<{
      id: string;
      full_name: string;
      email: string;
      address_line: string;
      phone: string;
      status: string;
      opt_in_directory?: number;
    }>();
  if (!reqRow) return c.json({ error: 'Request not found.' }, 404);
  if (reqRow.status !== 'pending') {
    return c.json({ error: 'This access request has already been reviewed.' }, 409);
  }

  const ipHash = await getClientIpHash(c);
  const normalizedEmail = normalizeEmail(reqRow.email);
  const existingRes = await c.env.DB.prepare(`SELECT id, status FROM residents WHERE email = ?`)
    .bind(normalizedEmail)
    .first<{ id: string; status: string }>();

  if (body.decision === 'approve' && existingRes?.status === 'archived' && !isActiveFullAdmin(resident)) {
    return c.json(
      { error: 'This email belongs to an archived resident. Only a full site admin can restore archived accounts.' },
      403
    );
  }

  // Atomically claim the pending request so concurrent board clicks cannot double-approve or double-deny
  const targetStatus = body.decision === 'deny' ? 'denied' : 'approved';
  const claimed = await c.env.DB.prepare(
    `UPDATE access_requests
     SET status = ?, reviewed_at = datetime('now'), reviewed_by_resident_id = ?
     WHERE id = ? AND status = 'pending'
     RETURNING id`
  )
    .bind(targetStatus, resident.id, reqId)
    .first<{ id: string }>();
  if (!claimed) {
    return c.json({ error: 'This access request has already been reviewed.' }, 409);
  }

  if (body.decision === 'deny') {
    await recordAuditEvent(c.env.DB, {
      actorResidentId: resident.id,
      actorEmail: resident.email,
      actorRole: resident.role,
      action: 'access_request.denied',
      targetType: 'access_request',
      targetId: reqId,
      targetLabel: `${reqRow.full_name} <${reqRow.email}> (${reqRow.address_line})`,
      reason: asStr(body.reason, 400) || 'Denied by board/admin',
      ipHash,
    });
    return c.json({ ok: true, status: 'denied' });
  }

  const geo = parseAndGeocodeAddress(reqRow.address_line);
  const hh = await c.env.DB.prepare(`SELECT id, status FROM households WHERE LOWER(address_line) = LOWER(?)`)
    .bind(geo.addressLine)
    .first<{ id: string; status: string }>();

  const optInFlag = reqRow.opt_in_directory ? 1 : 0;
  let householdId = hh?.id;
  if (!householdId) {
    householdId = randomId('hh');
    await c.env.DB.prepare(
      `INSERT INTO households
       (id, street_number, street_name, address_line, lat, lng, display_name,
        show_in_directory, show_on_map, show_phone, show_email, status, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active', 'access_request')`
    )
      .bind(
        householdId,
        geo.streetNumber,
        geo.streetName,
        geo.addressLine,
        geo.lat,
        geo.lng,
        reqRow.full_name,
        optInFlag,
        optInFlag,
        optInFlag
      )
      .run();
  } else if (hh?.status === 'archived') {
    await c.env.DB.prepare(
      `UPDATE households
       SET status = 'active',
           archived_at = NULL,
           archived_reason = '',
           display_name = ?,
           committee_role = '',
           bio_note = '',
           privacy_locked = 0,
           privacy_override_note = '',
           privacy_consented_at = NULL,
           show_in_directory = ?,
           show_on_map = ?,
           show_phone = 0,
           show_email = ?,
           source = 'access_request',
           updated_at = datetime('now')
       WHERE id = ?`
    )
      .bind(reqRow.full_name, optInFlag, optInFlag, optInFlag, householdId)
      .run();
  }

  let savedResidentId = existingRes?.id;
  let restoredArchived = false;
  if (!existingRes) {
    savedResidentId = randomId('res');
    await c.env.DB.prepare(
      `INSERT INTO residents (id, household_id, full_name, email, phone, role, status, show_email, show_phone, source)
       VALUES (?, ?, ?, ?, ?, 'resident', 'active', ?, 0, 'access_request')`
    )
      .bind(savedResidentId, householdId, reqRow.full_name, normalizedEmail, reqRow.phone, optInFlag)
      .run();
  } else if (existingRes.status === 'archived') {
    restoredArchived = true;
    await c.env.DB.prepare(
      `UPDATE residents
       SET household_id = ?,
           full_name = ?,
           phone = ?,
           role = 'resident',
           status = 'active',
           show_email = ?,
           show_phone = 0,
           archived_at = NULL,
           archived_by_resident_id = NULL,
           archived_reason = '',
           source = 'access_request',
           updated_at = datetime('now')
       WHERE id = ?`
    )
      .bind(householdId, reqRow.full_name, reqRow.phone, optInFlag, existingRes.id)
      .run();
  }

  if (savedResidentId) {
    await ensureNotificationPrefs(c.env.DB, savedResidentId);
  }

  await recordAuditEvent(c.env.DB, {
    actorResidentId: resident.id,
    actorEmail: resident.email,
    actorRole: resident.role,
    action: restoredArchived ? 'resident.restored' : 'access_request.approved',
    targetType: restoredArchived ? 'resident' : 'access_request',
    targetId: restoredArchived ? savedResidentId : reqId,
    targetLabel: `${reqRow.full_name} <${normalizedEmail}> (${geo.addressLine})`,
    reason: asStr(body.reason, 400) || 'Approved by board/admin',
    metadata: {
      requestId: reqId,
      householdId,
      residentId: savedResidentId,
      optInDirectory: Boolean(optInFlag),
      restoredViaAccessRequest: restoredArchived,
    },
    ipHash,
  });

  const origin = getTrustedOrigin(c.env, c.req.url);
  safeWaitUntil(
    c,
    sendEmail(c.env, {
      to: reqRow.email,
      subject: `Your ${SITE_CONFIG.name} access is approved`,
      text: `Hi ${reqRow.full_name},\n\nYour resident access for ${geo.addressLine} is now active. Visit ${origin} and enter your email to get a 6-digit sign-in code.\n\n${SITE_CONFIG.name}`,
      html: `<p>Hi ${escapeHtml(reqRow.full_name)},</p><p>Your resident access for <strong>${escapeHtml(geo.addressLine)}</strong> is now active. Visit <a href="${escapeHtml(origin)}">${escapeHtml(origin)}</a> and enter your email to sign in.</p>`,
    })
  );

  return c.json({ ok: true, status: 'approved' });
});

async function handleDirectoryImportRequest(
  c: {
    env: WorkerEnv;
    req: { text: () => Promise<string>; header: (name: string) => string | undefined };
    get: (key: 'resident') => ResidentRecord | null;
    json: (data: unknown, status?: 200 | 400 | 403 | 404 | 409 | 413) => Response;
  },
  forceDryRun: boolean
): Promise<Response> {
  const resident = c.get('resident');
  if (!isActiveBoardOrAdmin(resident)) return c.json({ error: 'Board or admin access required.' }, 403);

  const body = await safeJson<{
    csv: string;
    rows: ImportRowInput[];
    dryRun: boolean;
    initialVisibility: 'hidden' | 'directory';
    archiveResidentIds: string[];
    archiveReason: string;
  }>(c.req, MAX_CSV_BYTES + 65536);

  if (typeof body.csv === 'string' && body.csv.length > MAX_CSV_BYTES) {
    return c.json({ error: 'CSV upload exceeds the 512 KB limit.' }, 413);
  }

  let rawWarnings: ReturnType<typeof parseCsvRows>['warnings'] = [];
  let inputRows: ImportRowInput[] = [];
  let payloadText = '';

  if (Array.isArray(body.rows)) {
    inputRows = body.rows.slice(0, MAX_CSV_ROWS);
    payloadText = JSON.stringify(inputRows);
  } else if (body.csv) {
    const parsed = parseCsvRows(body.csv);
    inputRows = parsed.rows;
    rawWarnings = parsed.warnings;
    payloadText = body.csv;
  }

  if (inputRows.length === 0) {
    return c.json(
      { error: 'Provide either a CSV export with header row (name, email, address, phone) or a rows array.' },
      400
    );
  }

  const initialVisibility: 'hidden' | 'directory' =
    body.initialVisibility === 'directory' ? 'directory' : 'hidden';

  if (forceDryRun || body.dryRun === true) {
    const preview = await analyzeDirectoryImport({
      db: c.env.DB,
      inputRows,
      initialVisibility,
      rawWarnings,
      payloadText,
    });
    return c.json({ ok: true, dryRun: true, ...preview });
  }

  const payloadDigest = await sha256Hex(payloadText);
  const res = await executeDirectoryImport({
    db: c.env.DB,
    actor: resident,
    inputRows,
    initialVisibility,
    archiveResidentIds: Array.isArray(body.archiveResidentIds) ? body.archiveResidentIds : [],
    archiveReason: body.archiveReason,
    payloadDigest,
    ipHash: await getClientIpHash(c),
  });

  if (!res.ok) return c.json({ error: res.error }, res.status);
  return c.json(res);
}

app.post('/api/admin/directory/import/preview', (c) => handleDirectoryImportRequest(c, true));
app.post('/api/admin/directory/import', (c) => handleDirectoryImportRequest(c, false));

// ---------------------------------------------------------------------------
// APPLE PODCASTS / RSS 2.0 AUDIO FEED (/podcast.xml)
// ---------------------------------------------------------------------------
app.get('/podcast.xml', async (c) => {
  if (!SITE_CONFIG.podcast?.enabled) {
    return c.text('Podcast feed is disabled for this neighborhood.', 404);
  }
  const cache = getDefaultCache();
  const origin = getTrustedOrigin(c.env, c.req.url);
  const reqOrigin = new URL(c.req.url).origin;
  const cacheKey = new Request(`${reqOrigin}/podcast.xml`, { method: 'GET' });
  const ifNoneMatch = c.req.header('if-none-match');

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const etag = cached.headers.get('etag');
      if (ifNoneMatch && etag && ifNoneMatch.trim() === etag) {
        return new Response(null, { status: 304, headers: new Headers(cached.headers) });
      }
      const headers = new Headers(cached.headers);
      headers.set('X-Cache', 'HIT');
      return new Response(cached.body, { status: cached.status, headers });
    }
  }

  const feedUrl = `${origin}/podcast.xml`;
  const coverUrl = `${origin}${SITE_CONFIG.podcast.coverImage || SITE_CONFIG.branding.podcastCover}`;
  const baseEp = SITE_CONFIG.podcast.baselineEpisode;
  const fallbackLength = baseEp?.lengthBytes || 0;

  const dbEpisodes = await c.env.DB.prepare(
    `SELECT id, slug, title, summary, audio_url, audio_duration, audio_bytes, published_at, author_label
     FROM updates WHERE audio_url IS NOT NULL AND audio_url != '' ORDER BY published_at DESC LIMIT 50`
  ).all<{
    id: string;
    slug: string;
    title: string;
    summary: string;
    audio_url: string;
    audio_duration: string | null;
    audio_bytes: number | null;
    published_at: string;
    author_label: string;
  }>();

  const items: Array<{
    guid: string;
    title: string;
    description: string;
    audioUrl: string;
    lengthBytes: number;
    duration: string;
    pubDate: string;
    link: string;
  }> = dbEpisodes.results.map((u) => {
    const dt = new Date(u.published_at.replace(' ', 'T') + 'Z');
    const pubDate = isNaN(dt.getTime()) ? new Date().toUTCString() : dt.toUTCString();
    const absAudio = u.audio_url.startsWith('http') ? u.audio_url : `${origin}${u.audio_url}`;
    return {
      guid: `${origin}/#update-${u.slug}`,
      title: u.title,
      description: u.summary,
      audioUrl: absAudio,
      lengthBytes: u.audio_bytes || fallbackLength,
      duration: u.audio_duration || baseEp?.duration || '01:00',
      pubDate,
      link: `${origin}/#season`,
    };
  });

  if (baseEp && baseEp.audioUrl && !items.some((it) => it.audioUrl.includes(baseEp.audioUrl!))) {
    items.push({
      guid: `${origin}${baseEp.guidPath}`,
      title: baseEp.title,
      description: baseEp.description,
      audioUrl: baseEp.audioUrl.startsWith('http') ? baseEp.audioUrl : `${origin}${baseEp.audioUrl}`,
      lengthBytes: baseEp.lengthBytes,
      duration: baseEp.duration,
      pubDate: baseEp.pubDate,
      link: `${origin}/#season`,
    });
  }

  const itemsXml = items
    .map(
      (it) => `    <item>
      <title>${escapeHtml(it.title)}</title>
      <description>${escapeHtml(it.description)}</description>
      <link>${escapeHtml(it.link)}</link>
      <guid isPermaLink="false">${escapeHtml(it.guid)}</guid>
      <pubDate>${it.pubDate}</pubDate>
      <enclosure url="${escapeHtml(it.audioUrl)}" length="${it.lengthBytes}" type="audio/mpeg"/>
      <itunes:duration>${escapeHtml(it.duration)}</itunes:duration>
      <itunes:explicit>false</itunes:explicit>
    </item>`
    )
    .join('\n');

  const ownerEmail = c.env.MAIL_FROM || SITE_CONFIG.podcast.ownerEmail || SITE_CONFIG.mailFrom;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeHtml(SITE_CONFIG.podcast.title)}</title>
    <link>${escapeHtml(origin)}</link>
    <atom:link href="${escapeHtml(feedUrl)}" rel="self" type="application/rss+xml"/>
    <language>en-us</language>
    <description>${escapeHtml(SITE_CONFIG.podcast.description)}</description>
    <itunes:author>${escapeHtml(SITE_CONFIG.podcast.author)}</itunes:author>
    <itunes:summary>${escapeHtml(SITE_CONFIG.podcast.description)}</itunes:summary>
    <itunes:explicit>false</itunes:explicit>
    <itunes:type>episodic</itunes:type>
    <itunes:owner>
      <itunes:name>${escapeHtml(SITE_CONFIG.podcast.ownerName)}</itunes:name>
      <itunes:email>${escapeHtml(ownerEmail)}</itunes:email>
    </itunes:owner>
    <itunes:image href="${escapeHtml(coverUrl)}"/>
    <itunes:category text="Society &amp; Culture">
      <itunes:category text="Places &amp; Travel"/>
    </itunes:category>
${itemsXml}
  </channel>
</rss>`;

  const etag = `"pod-${await sha256Hex(xml).then((h) => h.slice(0, 16))}"`;
  const headers = new Headers({
    'Content-Type': 'application/rss+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=300, s-maxage=600, stale-while-revalidate=1800',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    ETag: etag,
    'X-Cache': 'MISS',
  });

  if (ifNoneMatch && ifNoneMatch.trim() === etag) {
    return new Response(null, { status: 304, headers });
  }

  const res = new Response(xml, { status: 200, headers });
  if (cache) {
    safeWaitUntil(c, cache.put(cacheKey, res.clone()));
  }
  return res;
});

// ---------------------------------------------------------------------------
// AI AGENT FIRST-CLASS PUBLIC SURFACE (llms.txt, Markdown negotiation,
// Well-Known discovery, Agent Skills, and stateless read-only MCP server)
// Strictly public data only: never reads cookies, sessions, or resident PII.
// ---------------------------------------------------------------------------
const PUBLIC_KB = buildKnowledgeBaseFromConfig(SITE_CONFIG);
const AGENT_LINK_HEADER = buildAgentLinkHeader(PUBLIC_KB.podcastEnabled);

async function fetchPublicUpdatesForAgent(env: WorkerEnv): Promise<PublicUpdateSummary[]> {
  try {
    const rows = await env.DB.prepare(
      `SELECT id, slug, title, category, author_label, is_official, ai_assisted,
              audio_url, audio_duration, summary, body_paragraphs_json, published_at
       FROM updates ORDER BY published_at DESC LIMIT 20`
    ).all<UpdateRecord>();
    return normalizeDbUpdates(rows.results);
  } catch {
    return [];
  }
}

async function fetchLiveTelemetryForAgent(
  reqUrl: string,
  scheduleBackground: (p: Promise<unknown>) => void
): Promise<LiveTelemetrySummary | null> {
  try {
    const res = await handleTelemetryRequest(reqUrl, getDefaultCache(), scheduleBackground);
    if (!res.ok) return null;
    return (await res.json()) as LiveTelemetrySummary;
  } catch {
    return null;
  }
}

async function serveFullMarkdownResponse(
  c: {
    env: WorkerEnv;
    req: { url: string; method: string; header: (name: string) => string | undefined };
    executionCtx?: { waitUntil?: (p: Promise<unknown>) => void };
  },
  cachePath: string
): Promise<Response> {
  const cache = getDefaultCache();
  const reqOrigin = new URL(c.req.url).origin;
  const cacheKey = new Request(`${reqOrigin}${cachePath}`, { method: 'GET' });
  const ifNoneMatch = c.req.header('if-none-match');

  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const etag = hit.headers.get('etag');
      if (ifNoneMatch && etag && ifNoneMatch.trim() === etag) {
        return new Response(null, { status: 304, headers: new Headers(hit.headers) });
      }
      const headers = new Headers(hit.headers);
      headers.set('X-Cache', 'HIT');
      return new Response(c.req.method === 'HEAD' ? null : hit.body, { status: hit.status, headers });
    }
  }

  const origin = getTrustedOrigin(c.env, c.req.url);
  const [updates, telemetry] = await Promise.all([
    fetchPublicUpdatesForAgent(c.env),
    fetchLiveTelemetryForAgent(c.req.url, (p) => safeWaitUntil(c, p)),
  ]);
  const md = renderFullMarkdown(PUBLIC_KB, origin, updates, telemetry);
  const etag = `"md-${await sha256Hex(md).then((h) => h.slice(0, 16))}"`;
  const headers = new Headers({
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
    Vary: 'Accept',
    'x-markdown-tokens': String(estimateTokens(md)),
    Link: AGENT_LINK_HEADER,
    ETag: etag,
    'X-Cache': 'MISS',
  });
  applySecurityHeaders(headers, c.env, false);

  if (ifNoneMatch && ifNoneMatch.trim() === etag) {
    return new Response(null, { status: 304, headers });
  }
  const fullRes = new Response(md, { status: 200, headers });
  if (cache) {
    safeWaitUntil(c, cache.put(cacheKey, fullRes.clone()));
  }
  return c.req.method === 'HEAD' ? new Response(null, { status: 200, headers }) : fullRes;
}

app.on(['GET', 'HEAD'], '/llms.txt', async (c) => {
  const origin = getTrustedOrigin(c.env, c.req.url);
  const body = renderLlmsTxt(PUBLIC_KB, origin);
  const headers = new Headers({
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
    'x-markdown-tokens': String(estimateTokens(body)),
    Link: AGENT_LINK_HEADER,
  });
  applySecurityHeaders(headers, c.env, false);
  return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
});

app.on(['GET', 'HEAD'], '/llms-full.txt', (c) => serveFullMarkdownResponse(c, '/llms-full.txt'));

app.on(['GET', 'HEAD', 'OPTIONS'], '/.well-known/mcp/server-card.json', (c) => {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=300, s-maxage=3600',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  });
  applySecurityHeaders(headers, c.env, false);
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  const origin = getTrustedOrigin(c.env, c.req.url);
  const body = JSON.stringify(buildMcpServerCard(PUBLIC_KB, origin), null, 2);
  return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
});

app.on(['GET', 'HEAD', 'OPTIONS'], '/.well-known/api-catalog', (c) => {
  const headers = new Headers({
    'Content-Type': 'application/linkset+json; charset=utf-8',
    'Cache-Control': 'public, max-age=300, s-maxage=3600',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  });
  applySecurityHeaders(headers, c.env, false);
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  const origin = getTrustedOrigin(c.env, c.req.url);
  const body = JSON.stringify(buildApiCatalog(PUBLIC_KB, origin), null, 2);
  return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
});

app.on(['GET', 'HEAD', 'OPTIONS'], '/.well-known/agent-skills/index.json', async (c) => {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=300, s-maxage=3600',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  });
  applySecurityHeaders(headers, c.env, false);
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  const origin = getTrustedOrigin(c.env, c.req.url);
  const body = JSON.stringify(await buildAgentSkillsIndex(PUBLIC_KB, origin), null, 2);
  return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
});

app.on(['GET', 'HEAD', 'OPTIONS'], '/agent-skills/neighborhood-assistant/SKILL.md', (c) => {
  const origin = getTrustedOrigin(c.env, c.req.url);
  const body = renderAgentSkillMarkdown(PUBLIC_KB, origin);
  const headers = new Headers({
    'Content-Type': 'text/markdown; charset=utf-8',
    'Cache-Control': 'public, max-age=300, s-maxage=3600',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'x-markdown-tokens': String(estimateTokens(body)),
  });
  applySecurityHeaders(headers, c.env, false);
  if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
});

app.all('/mcp', async (c) => {
  if (c.req.method === 'POST') {
    const ipHash = await getClientIpHash(c);
    const ok = await checkRateLimit(c.env, `mcp_ip:${ipHash}`, 60, 15);
    if (!ok) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limit exceeded. Wait a few minutes and try again.' } },
        429,
        { 'Access-Control-Allow-Origin': '*', 'Content-Signal': CONTENT_SIGNAL_VALUE, 'X-Robots-Tag': 'noindex, nofollow' }
      );
    }
  }
  const origin = getTrustedOrigin(c.env, c.req.url);
  return handleMcpRequest({
    req: c.req.raw,
    kb: PUBLIC_KB,
    origin,
    getDbUpdates: () => fetchPublicUpdatesForAgent(c.env),
    getTelemetry: () => fetchLiveTelemetryForAgent(c.req.url, (p) => safeWaitUntil(c, p)),
  });
});

// Zero-copy streaming HTTP 206 audio range serving with Edge Cache API
app.on(['GET', 'HEAD'], '/assets/:file{.+\\.mp3$}', async (c) => {
  return serveRangeAsset(
    c.req.raw,
    (req) => c.env.ASSETS.fetch(req),
    getDefaultCache(),
    (p) => safeWaitUntil(c, p),
    (h) => applySecurityHeaders(h, c.env, false)
  );
});

// Markdown content negotiation on / and /index.html + Link discovery headers on HTML
app.on(['GET', 'HEAD'], ['/', '/index.html'], async (c) => {
  if (acceptsMarkdown(c.req.header('accept'))) {
    return serveFullMarkdownResponse(c, '/?format=markdown');
  }
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const newRes = new Response(c.req.method === 'HEAD' ? null : res.body, res);
  applySecurityHeaders(newRes.headers, c.env, false);
  newRes.headers.set('Vary', 'Accept');
  newRes.headers.set('Link', AGENT_LINK_HEADER);
  return newRes;
});

// Fallback to Cloudflare Static Assets with full security headers
app.all('*', async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const newRes = new Response(res.body, res);
  applySecurityHeaders(newRes.headers, c.env, false);
  return newRes;
});

export { app };
export { DuesReminderWorkflow } from './dues-workflow';

function logCronError(event: string, cron: string, err: unknown) {
  console.error(JSON.stringify({ event, cron, error: err instanceof Error ? err.message : String(err) }));
}

export default {
  fetch: app.fetch,
  async email(message: ForwardableEmailMessage, env: WorkerEnv) {
    const out = await handleBoardInboxEmail(message, env);
    console.log(JSON.stringify({ event: 'board_inbox', outcome: out.outcome, reason: out.reason, forwarded: out.forwarded, failed: out.failed }));
  },
  async scheduled(controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext) {
    if (cronRunsDigest(controller.cron, controller.scheduledTime)) {
      ctx.waitUntil(
        runWeeklyDigest(env)
          .then((r) => console.log(JSON.stringify({ event: 'cron_weekly_digest', cron: controller.cron, ...r })))
          .catch((err) => logCronError('cron_weekly_digest_error', controller.cron, err))
      );
    }
    if (!cronRunsDaily(controller.cron)) return;
    {
      ctx.waitUntil(
        maybeStartDuesCycle(env)
          .then((r) => console.log(JSON.stringify({ event: 'cron_dues_cycle', cron: controller.cron, ...r })))
          .catch((err) => logCronError('cron_dues_cycle_error', controller.cron, err))
      );
    }
    const task = cleanupDatabase(env)
      .then((stats) => {
        console.log(JSON.stringify({ event: 'cron_db_cleanup', cron: controller.cron, ...stats }));
      })
      .catch((err) => {
        console.error(
          JSON.stringify({
            event: 'cron_db_cleanup_error',
            cron: controller.cron,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      });
    ctx.waitUntil(task);
  },
} satisfies ExportedHandler<WorkerEnv>;
