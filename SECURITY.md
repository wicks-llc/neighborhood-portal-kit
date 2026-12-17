# Neighborhood Portal Kit security

Threat boundaries, authentication controls, audit logging guarantees, and incident response steps.

## Data classification and repository hygiene

| Data category | Storage location | Git policy |
|---|---|---|
| Resident names, emails, phones, addresses, coordinates | Private Cloudflare D1 (`DB`) | Never committed |
| Session hashes, OTP token hashes, push keys, delivery logs | Private Cloudflare D1 (`DB`) | Never committed |
| Governance audit trail (`admin_audit_log`) | Private Cloudflare D1 (`DB`) | Never committed |
| Runtime secrets (`SESSION_SECRET`, `VAPID_*`, `RESEND_API_KEY`, `TWILIO_*`) | Cloudflare Worker Secrets and gitignored `.dev.vars` | Never committed |
| Association private overlay (`private/site.config.json`, `private/wrangler.jsonc`, `private/assets/`) | Local gitignored `private/` directory | Never committed |
| Public template config, UI, sample assets, and code | Git repository (`site.config.json`, `src/`, `templates/`, `public/`) | Reviewed by CI lint before push |

`.gitignore` excludes `.dev.vars*`, `wrangler.jsonc`, `wrangler.*.jsonc` (except `wrangler.example.jsonc`), `*.sqlite`, `*.db`, `private/`, `dist/`, `data/*.csv`, `data/*.json`, and `*.local.sql`.

## Authentication and session lifecycle

Resident sign-in is passwordless using 6-digit one-time codes and single-use magic links (`src/index.ts`).

1. Both `code_hash` (salted by email) and `link_token_hash` are stored as SHA-256 digests in `auth_tokens` with a 15-minute expiry (`AUTH_CODE_TTL_MINUTES = 15`).
2. `POST /api/auth/request` and `POST /api/auth/request-access` return identical neutral responses whether an email exists or not, preventing account enumeration.
3. Failed OTP verifications increment `attempts` across active tokens for that email and lock out tokens once `attempts >= 5` (`MAX_OTP_ATTEMPTS`).
4. Magic links render a `GET /api/auth/verify` confirmation button that submits a `POST`, preventing corporate email link scanners from burning single-use tokens on prefetch.
5. Verified sessions receive an HMAC-SHA256 signed random 256-bit token in an `HttpOnly`, `SameSite=Lax`, `Secure` `__Host-<cookiePrefix>_session` cookie (90-day TTL) backed by a SHA-256 `token_hash` row in `sessions`.
6. Every authenticated request resolves the session against both `sessions` (`expires_at > datetime('now')`) and `residents` (`status = 'active'`). Deleting a resident's session rows or archiving the resident revokes access on the next request.
7. A daily scheduled Worker cron (`17 3 * * *` in `src/hygiene.ts`) prunes expired `auth_tokens`, expired `sessions`, stale `rate_limits` buckets, and `delivery_log` rows older than 90 days.

## Request protections and headers

Every `/api/*` mutation (`POST`, `PATCH`, `DELETE`, `PUT`) checks `Origin` against the request URL origin and enforces `Sec-Fetch-Site` (`same-origin` or `none`), returning `403` on cross-origin or cross-site attempts.

All Worker and asset responses set strict security headers (`src/index.ts` and `public/_headers`, verified for exact parity by `scripts/lint.mjs`):

- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `Content-Security-Policy` restricting scripts (`'self'`), objects (`'none'`), frame ancestors (`'none'`), and external connect/image origins to OpenFreeMap, Esri Aerial, NWS, and Open-Meteo
- `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`
- `Cache-Control: no-store` on private `/api/*` responses
- `X-Robots-Tag: noindex, nofollow` when `ROBOTS_NOINDEX = "true"`

Web Push subscriptions (`POST /api/notifications/push/subscribe`) enforce an HTTPS-only host allowlist covering Apple, Mozilla, Google FCM/Android, Windows, and Samsung push endpoints (`isAllowedPushEndpoint`) to block server-side request forgery.

D1-backed atomic rate limiting (`rate_limits`) bounds login requests (10 per IP / 15m and 5 per email / 15m), OTP verification attempts (15 per IP / 15m), access requests (5 per IP / 60m), and Web Push test alerts (5 per resident / 15m).

## Immutable governance audit log

All sensitive administrative actions write an append-only row to `admin_audit_log` via `recordAuditEvent` (`src/governance.ts`):

- `role.changed`
- `session.revoked`
- `access_request.approved` and `access_request.denied`
- `directory.imported`
- `update.published`
- `privacy.overridden`
- `resident.offboarded`, `resident.restored`, and `household.offboarded`

Database triggers `trg_audit_log_no_update` and `trg_audit_log_no_delete` in `migrations/0004_ops_governance.sql` reject `UPDATE` and `DELETE` statements on `admin_audit_log` at the SQLite layer. Application logs (`console.log`) emit only structured JSON event IDs, action names, and resident/target IDs so raw resident email addresses and phone numbers never enter Worker stdout logs.

No bulk PII CSV/JSON download endpoint is exposed over HTTP; full database backups require authenticated Cloudflare CLI access (`wrangler d1 export`) protected by Cloudflare account MFA.

## Secret management and rotation

Never place secrets in `wrangler.jsonc`, `site.config.json`, `public/`, or committed tests. Manage secrets through `npx wrangler secret put <NAME>`.

- Rotating `SESSION_SECRET`: invalidates every active browser session cookie immediately (all residents must sign in again via email code). Generate with `openssl rand -hex 32`.
- Rotating `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`: requires residents to re-enable Web Push on their browsers. Rotate only if the private key is suspected compromised.
- Rotating `RESEND_API_KEY` or `TWILIO_AUTH_TOKEN`: takes effect on the next outbound call without affecting resident sessions.

## Incident response

If a board or admin account is suspected compromised:

1. From another active `admin` account, open the Admin tab and click `Revoke` on the affected user (or `Role` to demote them to `resident`), entering an incident note for `admin_audit_log`.
2. Inspect `Immutable audit log` (`GET /api/admin/audit-logs`) and `Recent delivery log` for unauthorized updates, role changes, directory imports, or access approvals.
3. If the Cloudflare account, Wrangler API token, or `SESSION_SECRET` may have leaked, rotate Cloudflare API tokens and run `npx wrangler secret put SESSION_SECRET` immediately, then re-verify `/api/health`.
4. If resident PII exposure occurred via misconfigured visibility, apply `Privacy` suppression overrides or `Offboard` affected accounts as needed and notify affected neighbors through official board channels.
