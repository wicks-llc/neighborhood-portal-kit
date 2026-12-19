# Agent guide for Neighborhood Portal Kit

Guardrails, architecture boundaries, and verification rules for AI agents modifying this repository.

## Workspace and deployment boundaries

- Keep tracked template files 100% generic (using the Oakridge Commons demo config in `site.config.json`). Put real HOA overrides, custom assets, and production `wrangler.jsonc` files inside the gitignored `private/` directory.
- Work in a dedicated feature branch or git worktree before editing code.
- Never deploy over live production (`wrangler deploy`) or run `wrangler d1 migrations apply --remote` unless the human operator explicitly asks for production deployment after reviewing tests.

## Non-negotiable invariants

1. Follow `PRIVACY.md` on every edit: keep resident PII, data dumps, and production identifiers (real D1 UUIDs, private domains, `.dev.vars`, CSV/SQL exports) out of git, logs, screenshots, PDFs, and public surfaces; frame public contacts as businesses or agencies (link organizations, not individuals); keep third-party trackers out; and keep site features clearly distinct from official HOA rules.
2. Config-driven template separation: neighborhood names, streets, coordinates, contacts, translations, and audio metadata belong in `site.config.json` (compiled by `scripts/build-site.mjs` into `src/generated/site-config.ts` and `public/`), never hardcoded in `src/` or `templates/`.
3. Strict private directory boundary: `/api/directory` and `/api/directory/me` must always require an authenticated session belonging to a resident with `status = 'active'`. Archived residents (`status = 'archived'`) must be excluded from login, directory responses, update notification previews, and `dispatchUpdateNotifications`.
4. Role separation and last-admin safety: `board` users may publish updates, review access requests, and preview/apply non-destructive CSV imports; only `admin` users (`isActiveFullAdmin`) may alter roles, revoke others' sessions, offboard/restore residents or households, or apply privacy overrides. Never bypass `countOtherActiveAdmins` when demoting or offboarding an `admin`.
5. Consent boundary on privacy overrides: admins may suppress visibility (`false`), clear bio/committee text, or set `privacy_locked = 1` with a logged reason, and must never be permitted to opt another household IN to sharing directory, map, email, or phone fields.
6. Immutable audit log: every sensitive admin/board state mutation must call `recordAuditEvent`. Never drop or weaken `trg_audit_log_no_update` or `trg_audit_log_no_delete` on `admin_audit_log`.
7. Preserve security and performance controls: keep strict CSP parity between `src/index.ts` and `public/_headers`, CSRF `Origin`/`Sec-Fetch-Site` checks, atomic D1 rate limiting, OTP attempt lockouts (`MAX_OTP_ATTEMPTS`), link-scanner-safe `GET`->`POST` verification/unsubscribe pages, `isAllowedPushEndpoint` SSRF validation, edge caching for public routes, lazy MapLibre loading, and HTTP 206 byte-range audio streaming (`/assets/*.mp3`).
8. Preserve accessibility and i18n: maintain 4-language support (`en`, `es`, `zh`, `hi`) and zero `axe-core` WCAG 2.2 AA violations across light/dark themes, all tabs, and the mobile sign-in modal.

## Codebase layout

| Path | Responsibility |
|---|---|
| `site.config.json`, `src/config-types.ts` | Single source of truth for demo neighborhood metadata, streets, GeoJSON, FAQ, theme, audio sync, and translations |
| `scripts/build-site.mjs`, `templates/` | Compiles config into `src/generated/site-config.ts`, `public/index.html`, `public/shared/*.js`, `theme.css`, `sw.js`, and isolated `--out-dir` builds |
| `src/index.ts` | Hono router, security headers, CSRF, auth endpoints, directory, admin routes, `/api/telemetry`, `/podcast.xml`, MP3 range handler, scheduled cron |
| `src/governance.ts` | RBAC guards, `admin_audit_log` writer, last-admin checks, session revocation, offboarding/restore, privacy overrides, RFC-4180 CSV diff/import |
| `packages/magic-link/` | Standalone email sign-in template (code + link, D1 sessions, `send_email`) for other Workers sites; tested by `tests/magic-link.test.ts` |
| `src/scheduled-mail.ts` | Weekly digest, dues reminder rounds, and the daily cron that starts the dues Workflow (crons must match `wrangler.example.jsonc`) |
| `src/dues-workflow.ts` | `DuesReminderWorkflow` (Cloudflare Workflows); `tests/stubs/cloudflare-workers.mjs` stands in for it under Node |
| `src/board-inbox.ts` | Email Routing `email()` handler that forwards board@ mail to the live board roster |
| `src/delivery.ts` | Preset/quiet-hours filtering, batched D1 logging, Cloudflare Email Sending (the only mail path), concurrent Web Push dispatch |
| `src/telemetry.ts` | Config-driven edge-cached NWS + Open-Meteo weather/AQI/soil telemetry with stale fallback |
| `src/media.ts` | Streaming RFC 9110 HTTP 206 byte-range MP3 handler with Edge Cache backing |
| `src/hygiene.ts` | Daily cron D1 cleanup for expired tokens, expired sessions, stale rate limits, and 90+ day delivery logs |
| `src/geocode.ts`, `scripts/lib/geocode.mjs` | Deterministic street geocoder driven by `location.streets` |
| `src/webpush.ts`, `src/crypto.ts`, `src/types.ts` | RFC 8291 Web Push encryption, Web Crypto primitives, and Worker/D1 TypeScript types |
| `migrations/` | Sequential Cloudflare D1 SQL migrations (`0001_init.sql` through `0006_digest_dues_board_inbox.sql`) |
| `tests/` | Unit tests (`unit.test.mjs`), Worker perf/caching/hygiene tests (`worker.test.ts`), and Miniflare governance tests (`governance.test.mjs`) |
| `scripts/lint.mjs`, `check-security.mjs`, `check-a11y.mjs` | Automated privacy/CSP/syntax lint, live security/206 smoke tests, and headless Chrome WCAG 2.2 AA checks |

## Adding schema or Worker bindings

- Add schema changes as a new numbered file in `migrations/` (`0007_<name>.sql`); never edit already-applied migration files.
- MapLibre GL is vendored into `public/shared/` (not installed as a dependency). To upgrade, run `npm run vendor:maplibre -- <version>` and commit `public/shared/*` with the updated `vendored` hashes in `package.json`; `npm run lint` fails if they drift.
- If you add or rename a binding in `wrangler.example.jsonc`, run `npm run types` and update `src/types.ts` to keep `WorkerEnv` aligned.
- Run `CI=true npm run db:migrate:local` after creating a new migration to verify clean SQLite/D1 execution.

## Bundled agent skills

Read the matching skill before starting one of these common neighborhood workflows:

- `skills/build-for-my-neighborhood/SKILL.md`: customize and deploy the kit for a new HOA or neighborhood safely.
- `skills/seasonal-update/SKILL.md`: quarterly letter, fridge dates, printable PDF, translations, and synced audio refresh.
- `skills/board-handoff-and-roster/SKILL.md`: dry-run CSV roster sync, move-out offboarding, two-admin handoffs, and D1 backup/restore drills.

## Mandatory verification before completion

Run the full check suite after final edits:

```bash
npm run check
npx wrangler types -c wrangler.example.jsonc --strict-vars=false --check
```

For any change that touches `public/`, `templates/` or page copy, also check it visually: serve the built `public/` folder, take screenshots at 1440, 1024, 768 and 390 px wide in light and dark themes (`scripts/lib/cdp.mjs` can drive headless Chrome), and look at every one for overflow, misalignment and wrapping. Passing tests don't catch layout bugs.

Before committing, verify `git status` and `git diff` contain zero secrets, zero resident PII, zero `.wrangler` or `dist/` artifacts, and that `npm run build` produces no unstaged drift in tracked files.
