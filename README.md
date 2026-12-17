# Neighborhood Portal Kit

An open-source, free HOA and neighborhood portal built on Cloudflare Workers, D1, Static Assets, and Email Sending. Maintained by [Wicks LLC](https://wicks.llc) under the MIT License.

Most neighborhood websites end up either buried inside a clunky property-management login or turned into a noisy social feed people mute after a week. This kit gives a neighborhood one clean, fast home page for seasonal updates, live local weather, a printable fridge sheet, a neighborhood map, a private opt-in resident directory, and low-fatigue alerts that respect quiet hours.

The repo ships with a working demo neighborhood (Oakridge Commons in Cedarville, OH) so you can see every feature running locally before swapping in your own streets, dates, and contacts.

![Seasonal briefing tab in light mode](docs/screenshots/season-light.png)

## Want one for your own neighborhood?

You don't need to build this from scratch, and you don't need a paid vendor. Hand this repo to your favorite AI coding assistant (Claude Code, Codex, Antigravity/Gemini, Cursor, or anything that reads `SKILL.md` files) with this prompt:

```text
Clone https://github.com/wicks-llc/neighborhood-portal-kit, read skills/build-for-my-neighborhood/SKILL.md, and help me customize and deploy this safely for my neighborhood.
```

Your assistant will walk you through a short set of neighborhood questions, put your private config in a gitignored `private/` folder so resident data never touches git, run the built-in security and accessibility checks, and help you deploy on Cloudflare's free tier.

## Bundled agent skills

These lightweight, tool-neutral skills live in `skills/` so volunteers and their AI assistants can run day-to-day neighborhood ops safely:

- [skills/build-for-my-neighborhood/SKILL.md](skills/build-for-my-neighborhood/SKILL.md): interview-driven setup for a new HOA or neighborhood, local preview, safety checks, and Cloudflare deploy.
- [skills/seasonal-update/SKILL.md](skills/seasonal-update/SKILL.md): quarterly refresh for the homepage letter, fridge dates, `.ics` reminders, printable 1-page PDF, translations, and optional synced audio.
- [skills/board-handoff-and-roster/SKILL.md](skills/board-handoff-and-roster/SKILL.md): dry-run resident CSV syncs, move-out offboarding, zero-lockout board transitions, and D1 backup/recovery drills.

## What ships in the template

- Seasonal briefing page with edge-cached live Open-Meteo/NWS weather (`/api/telemetry`), read-along synced MP3 player, podcast RSS feed (`/podcast.xml`), `.ics` calendar exports, and a generated 1-page printable fridge PDF (`scripts/build-pdf.mjs`).
- Interactive MapLibre GL map (lazy-loaded only when the Map tab opens) with light, dark, and Esri satellite basemaps, custom GeoJSON overlays, maintenance spot pins, and an authenticated map/list resident directory.
- Four-language interface (`en`, `es`, `zh`, `hi`) configured through [site.config.json](site.config.json) and `src/i18n-engine.json`, with self-hosted WOFF2 fonts and WebP UI icons.
- Low-fatigue alert hub with per-household cadence presets (`essentials`, `balanced`, `everything`), quiet hours, RFC 8058 one-click email unsubscribe, and RFC 8292 P-256 Web Push notifications.
- Built-in HOA governance: `resident` / `board` / `admin` role boundaries, last-admin lockout protection, SQLite-trigger-protected `admin_audit_log`, instant session revocation, resident offboarding/restore, RFC-4180 CSV dry-run diff previews, and a daily `17 3 * * *` D1 hygiene cron.

![Neighborhood map in dark mode](docs/screenshots/map-dark.png)

![Alert cadence controls and RSS feed](docs/screenshots/alerts-light.png)

## Architecture across engine and config

Every template file and Worker route reads neighborhood details from a single JSON configuration file (`site.config.json` by default).

| Layer | Responsibility | Key files |
| --- | --- | --- |
| Configuration | Name, coordinates, GeoJSON, FAQ, contacts, theme palette, audio sync | [site.config.json](site.config.json), `src/config-types.ts` |
| Static builder | Renders HTML, service worker, theme init, CSS tokens, typed TS config | `scripts/build-site.mjs`, `templates/` |
| Worker API | Passwordless auth, directory CRUD, governance RBAC, alert dispatch, edge caching, RSS, 206 audio, daily cron | `src/index.ts`, `src/governance.ts`, `src/telemetry.ts`, `src/media.ts`, `src/hygiene.ts` |
| Persistence | Households, residents, auth tokens, push subs, delivery logs, immutable audit log | `migrations/0001_init.sql` through `migrations/0004_ops_governance.sql` |
| Tooling | Onboarding wizard, VAPID generator, D1 admin bootstrap, check suite | `scripts/setup.mjs`, `scripts/bootstrap-admin.mjs` |

## Quickstart for local development

Prerequisites are Node.js 22+, `npm`, and Chrome or Chromium if you plan to regenerate PDFs or run accessibility checks.

```sh
git clone https://github.com/wicks-llc/neighborhood-portal-kit.git
cd neighborhood-portal-kit
npm install
npm run setup -- --local-only
npm run bootstrap:admin -- --local --name "Alex Rivera" --email "alex@example.org" --address "118 Oakridge Way" --role admin
npm run dev
```

Running `npm run setup -- --local-only` builds `public/` and `src/generated/site-config.ts`, writes a gitignored `wrangler.jsonc`, creates local secrets in `.dev.vars`, and applies D1 migrations locally. Because `/api/auth/request` returns a neutral response and email delivery switches to simulated local mode in `wrangler dev`, live email testing requires a Cloudflare Email Sending domain or an optional `RESEND_API_KEY` secret.

## Guided deployment to Cloudflare

Run the interactive wizard when you have a Cloudflare account and a domain ready for email:

```sh
npx wrangler login
npm run setup
```

The wizard prompts for neighborhood metadata, writes [site.config.json](site.config.json) and `wrangler.jsonc`, generates `SESSION_SECRET` and P-256 VAPID keys, creates and migrates remote D1 (`DB`), uploads secrets via `wrangler secret put`, enables email sending, deploys the Worker, and seeds your first remote admin user.

Enable Cloudflare Email Routing (`npx wrangler email routing enable <domain>`) alongside Email Sending so your apex domain publishes live MX records and forwards replies from `hello@<domain>` to a real volunteer inbox. That keeps sign-in codes and board alerts out of Gmail and iCloud junk folders.

## Pluggable private production config

To pull upstream engine updates cleanly while running a real HOA domain, keep your association config, local photos, audio MP3, PDF, logos, and production `wrangler.jsonc` inside the gitignored `private/` directory:

```sh
npm run build -- --config private/site.config.json --out-dir dist
cp private/wrangler.jsonc dist/wrangler.jsonc
npx wrangler d1 migrations apply DB --remote -c dist/wrangler.jsonc
npx wrangler deploy -c dist/wrangler.jsonc
```

When `--out-dir` differs from the repository root, `scripts/build-site.mjs` copies `src/`, `public/`, `migrations/`, `package.json`, `tsconfig.json`, and `worker-configuration.d.ts` into `dist/` and overlays `private/assets/` and `private/Fridge-Sheet-Sample-Print.pdf` without touching tracked files.

## Privacy and security design

- Resident names, emails, phone numbers, lots, and map coordinates live only in private D1 tables and are never serialized into static HTML, git commits, or unauthenticated API responses.
- Both `public/_headers` and `STRICT_CSP` in `src/index.ts` lock down execution to `script-src 'self'` with `object-src 'none'`, `frame-ancestors 'none'`, and `X-Robots-Tag: noindex, nofollow`.
- Sessions use `HttpOnly`, `SameSite=Lax` HMAC-SHA256 cookies; email unsubscribe links support RFC 8058 one-click POST and link-scanner-safe confirmation; SMS UI stays hidden unless Twilio secrets are configured.
- The CI lint script (`scripts/lint.mjs`) scans workspace files for hardcoded D1 UUIDs, API tokens, private keys, insecure randomness in `src/`, and CSP mismatches, and loads association-specific patterns from gitignored `private/lint-patterns.json`.

## Operations, governance, and verification

- [OPERATIONS.md](OPERATIONS.md): quarterly updates, Whisper audio sync, CSV roster sync, DNS/email continuity, and D1 backup/recovery drills.
- [GOVERNANCE.md](GOVERNANCE.md): `resident` / `board` / `admin` role boundaries, board handoff checklist, last-admin protection, offboarding/restore, and privacy consent locks.
- [SECURITY.md](SECURITY.md): authentication lifecycle, CSP/CSRF headers, immutable audit log triggers, secret rotation, and incident response.
- [AGENTS.md](AGENTS.md): invariants and verification rules for AI coding agents working on this repo.

Run the full check suite after editing templates, config, or Worker code:

```sh
npm run check
```

## License and third-party notices

Released free and open source under the [MIT License](LICENSE) (`Copyright (c) 2026 Wicks LLC and Contributors`). Contributors should review [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a pull request.

Bundled third-party assets carry their own permissive licenses: Space Grotesk and Space Mono webfonts (SIL Open Font License 1.1) and MapLibre GL JS (BSD-3-Clause).
