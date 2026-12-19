# Neighborhood Portal Kit operations

Runbooks for operating, updating, backing up, and recovering a deployed HOA neighborhood portal.

## Infrastructure and bindings

Each deployment runs on a single Cloudflare Worker configured via `wrangler.jsonc` (generated from `wrangler.example.jsonc` by `npm run setup`, or supplied from your gitignored `private/` folder). Static files in `public/` are served through the `ASSETS` binding, while API requests, `/podcast.xml`, and MP3 byte-range requests hit `src/index.ts` first.

| Resource | Binding or config | Purpose |
|---|---|---|
| Cloudflare D1 | `DB` (`<slug>-db`) | Private households, residents, sessions, updates, delivery logs, audit log |
| Static Assets | `ASSETS` (`./public`) | HTML, CSS, JS, MapLibre bundles, WebP icons, WOFF2 fonts, photos, audio |
| Email Sending | `EMAIL` (`MAIL_FROM`) | Passwordless login codes, access request approvals, update emails, weekly digest, dues reminders |
| Email Routing | `email()` handler, `BOARD_INBOX_ADDRESS` | Forwards mail for the board address to every active board member and admin |
| Workflows | `DUES_WORKFLOW` (`DuesReminderWorkflow`) | One instance per dues cycle; sleeps until each reminder and sends it |
| Scheduled Cron | `triggers.crons` (`17 3 * * *`, `0 14 * * 6`) | Daily: D1 pruning and starting the next dues Workflow. Saturday: weekly digest. On the Workers Free plan, which allows 5 cron triggers per account, use the single `0 14 * * *` instead: it does the daily work every day and sends the digest on Saturdays |
| Edge Cache | `caches.default` | Caches `/api/telemetry` (10 min fresh + 2 hr stale fallback), `/api/updates`, `/podcast.xml`, and range-sliced MP3s |
| Worker Secrets | `SESSION_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Cookie HMAC signing and RFC 8291 Web Push encryption |

## Weekly digest, dues reminders, and the board inbox

All three run on Cloudflare alone: no mail API, SMS vendor, or scheduler account to hold keys for.

- **Weekly digest.** Turn it on with `digest.enabled` in `site.config.json`. Residents opt in under Alerts. The Saturday cron (`0 14 * * 6` UTC, 9 AM Eastern in winter) emails the past 7 days of updates to opted-in residents with email on. A week with no updates sends nothing. `digest_runs` holds one row per week, so a retried cron can't send twice.
- **Dues reminders.** Set `duesReminders` in `site.config.json` (`dueMonthDay`, `daysBefore`, `sendHourLocal`, `label`, `note`, optional `payUrl`). The daily cron creates a `dues-YYYY-MM-DD` Workflow instance 3 days before the first reminder. It sleeps until each send time and emails every active resident with email on. `dues_reminder_sends` records each resident per round, so a retried step skips anyone already emailed. Reminders link to the official portal and never state a balance. Check progress with `npx wrangler workflows instances list <worker>-dues-reminders`.
- **Board inbox.** Set `BOARD_INBOX_ADDRESS` (or `boardInboxAddress` before `npm run setup`), deploy, then in the dashboard go to Email Routing > Routing rules and send that address to this Worker. Mail goes to every active `board` and `admin` resident, so role changes and offboarding update it automatically. Cloudflare only forwards to addresses verified under Email Routing > Destination addresses. A board member who isn't verified gets a notice naming the subject, and if nobody can receive it the sender gets a bounce. `board_inbox_log` keeps subject, size and outcome for 90 days, with the sender stored only as a keyed hash.

## Quarterly seasonal update

Board members can post urgent, seasonal, or community notices directly from the Admin tab (`POST /api/admin/updates`). When a full quarterly refresh updates the pinned homepage letter, fridge sheet, and calendar reminders, edit your association's `site.config.json` (or `private/site.config.json`) on a clean branch and rebuild:

1. Update `seasonal.title`, `seasonal.dateline`, `seasonal.archiveItems`, `seasonal.paragraphs`, `seasonal.fridgeDates` (including `calendarEvent` timestamps for `.ics` downloads), and `seasonal.printTakeaways`.
2. Update `translations` (`es`, `zh`, `hi`) if multilingual support is enabled in `languages`.
3. Rebuild static artifacts and typed Worker config (`npm run build`, or `npm run build -- --config private/site.config.json --out-dir dist` for an isolated private overlay).
4. Regenerate `public/Fridge-Sheet-Sample-Print.pdf` with `npm run build:pdf` if the 1-page printable sheet changed.
5. Run `npm run check`, then deploy with `npm run deploy` (or `npx wrangler deploy -c dist/wrangler.jsonc`).

## Audio briefing and Whisper timestamps

The read-along player highlights every spoken word in English (`letterParas`) and every sentence across enabled languages (`sentenceCues`) against an MP3 hosted under `public/assets/` (or `private/assets/`).

1. Write the plain-English script matching the seasonal letter paragraphs (`p0` greeting, body paragraphs, and a non-synced signature paragraph `sig: true`).
2. Synthesize the MP3 narration (including any short spoken disclaimer intro covering `introCue.start` through `introCue.end`) and save it under `assets/` (for example `spring-2027-update.mp3`).
3. Measure exact audio duration (`ffprobe`) and exact file size in bytes (`stat -f%z` on macOS or `stat -c%s` on Linux).
4. Run Whisper `medium.en` with word-level timestamps (`--word_timestamps True`) against the rendered MP3 to extract `{ t, s, e }` token timing.
5. Update `podcast.baselineEpisode` in your `site.config.json`:
   - Set `audioUrl`, `lengthBytes`, `durationSeconds`, `duration`, and `pubDate` so both the web player and `/podcast.xml` report accurate enclosure metadata.
   - Set `introCue` start/end seconds and localized intro banner strings.
   - Update `sentenceCues` (`s0`, `s1`, ...) so translated sentences match the English audio sentence boundaries.
   - Update `letterParas` with paragraph IDs, sentence IDs, word objects `{ t, s, e }`, and optional formatting `{ b: 1 }` or `{ href: "...", ext: 1, punctAfter: "." }`.
6. Run `npm run build` and verify HTTP 206 byte-range seeking in local dev or tests:

```bash
curl -sI -H "Range: bytes=0-1023" http://127.0.0.1:8787/assets/<file>.mp3
```

Confirm the response returns `206 Partial Content`, `Accept-Ranges: bytes`, and `Content-Range: bytes 0-1023/<total-bytes>`.

## HOA roster CSV resident sync

The portal treats your HOA's official management portal as the source of record for property ownership and official legal notices. Sync resident updates through the Admin tab (`Sync resident directory`) without committing any CSV files to git.

1. Export the active owner/resident roster from your management portal as CSV (`Name` or `First Name` + `Last Name`, `Email`, `Property Address` / `Street Address`, `Phone`, `Committee`).
2. Keep `Keep newly imported households hidden until they sign in and opt in` checked unless households have already consented to directory listing.
3. Click `Preview diff`. The dry-run endpoint (`POST /api/admin/directory/import/preview`) makes zero database writes and reports new households, reactivated sold addresses, phone enrichments, skipped rows, unrecognized street warnings, archived email conflicts, and active residents absent from the CSV.
4. Review warnings (especially unrecognized street names that fell back to neighborhood-center coordinates in `location.streets`). Fix misspelled street names in the CSV and re-preview.
5. Check moved-out residents under `Active residents absent from this CSV` only if the file is a full active roster export and you hold the `admin` role. Enter a short offboarding reason (for example `Sold home per Spring 2027 roster export`).
6. Click `Apply import`. Existing residents' visibility toggles (`show_in_directory`, `show_on_map`, `show_email`, `show_phone`) and `bio_note` are preserved. Every import and offboarding writes an immutable entry to `admin_audit_log`.

## Domain and email continuity

Production traffic and transactional email depend on Cloudflare DNS, Cloudflare Email Sending, and Worker secrets staying under multi-steward control.

1. Maintain at least two Cloudflare account super-administrators or scoped Zone/Workers/D1 operators across board transitions so no single volunteer holds sole registrar or DNS access.
2. Verify DNS records for your custom domain in Cloudflare DNS before rotating mail settings:
   - SPF, DKIM, and DMARC records required by Cloudflare Email Sending for `MAIL_FROM` must stay intact (`wrangler email sending` / Cloudflare Dashboard > Email).
   - `PUBLIC_ORIGIN` in `wrangler.jsonc` should match your primary canonical HTTPS origin.
3. Verify secret inventory on the Worker (`npx wrangler secret list`):
   - `SESSION_SECRET`: 32+ character hex secret for cookie HMAC verification.
   - `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`: P-256 keypair used for browser Web Push (`GET /api/notifications/config` confirms active state without exposing the private key).
   - No third-party mail or SMS keys. All email goes through the `EMAIL` binding. If `RESEND_API_KEY` or `TWILIO_*` still appear from an older install, nothing reads them; delete them with `npx wrangler secret delete <NAME>`.
4. Check `/api/health` after any deployment or domain edit to verify `ok: true`, `db: "ok"`, and `pushConfigured`.

## D1 backup and recovery drill

Cloudflare D1 hosts all resident PII, sessions, updates, and audit logs. Back up remote D1 before every schema migration and at least once a quarter onto encrypted offline storage (never inside git).

Export the full remote database to a gitignored `.local.sql` file:

```bash
npx wrangler d1 export DB --remote --output="backup-portal-$(date +%Y%m%d).local.sql"
```

Run a recovery drill into an isolated local D1 state to verify the export restores cleanly:

```bash
mkdir -p .wrangler/dr-test
npx wrangler d1 execute DB --local --persist-to=.wrangler/dr-test --file="backup-portal-$(date +%Y%m%d).local.sql"
npx wrangler d1 execute DB --local --persist-to=.wrangler/dr-test --command="SELECT (SELECT COUNT(*) FROM households) AS households, (SELECT COUNT(*) FROM residents WHERE status='active') AS active_residents, (SELECT COUNT(*) FROM admin_audit_log) AS audit_entries;"
rm -rf .wrangler/dr-test
```

Before deploying a new schema migration (`migrations/*.sql`), run the backup first, test `CI=true npm run db:migrate:local`, and apply remotely with `npm run db:migrate:remote` before or alongside `npm run deploy`.

## Local verification commands

Run the full verification pipeline before merging or deploying:

```bash
npm run check
```

This runs `build`, `typecheck`, privacy/CSP/syntax `lint`, unit + Worker perf/caching + Miniflare governance tests (`npm test`), live security/streaming smoke tests (`check:security`), and headless Chrome WCAG 2.2 AA accessibility tests (`check:a11y`).
