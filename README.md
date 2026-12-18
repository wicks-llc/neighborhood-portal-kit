<div align="center">

# Neighborhood Portal Kit

**A free, open-source neighborhood portal that runs for $0/month on Cloudflare, launches in an afternoon with your AI coding assistant, and works natively for both neighbors and their AI agents.**

[![CI](https://github.com/wicks-llc/neighborhood-portal-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/wicks-llc/neighborhood-portal-kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-0C3B60.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-%240%2Fmo_tier-F38020.svg)](https://workers.cloudflare.com/)
[![WCAG 2.2 AA](https://img.shields.io/badge/Accessibility-WCAG_2.2_AA-15803D.svg)](scripts/check-a11y.mjs)
[![MCP & llms.txt](https://img.shields.io/badge/Agents-MCP_%2B_llms.txt-2563EB.svg)](src/agent.ts)

<br>

<img alt="Interactive walkthrough showing read-along highlighted audio, dark mode toggle, live Spanish translation, and the neighborhood map" src="docs/screenshots/tour-hero.gif" width="100%">

<sub>Read-along audio highlighting, instant dark mode, live 4-language switching, and the neighborhood map running on Cloudflare Workers.</sub>

</div>

Property-management portals (Enumerate, AppFolio, TownSq) handle billing and violations, so most neighbors ignore them until a late notice shows up. Neighborhood social groups turn into lost-package chatter and get muted in a week.

Neighborhood Portal Kit sits beside your existing HOA portal as the calm front door neighbors actually open. One fast page carries the seasonal update, live hyperlocal weather, a 1-page printable fridge sheet, an interactive neighborhood map, a private opt-in resident directory, and quiet-hours alerts people keep enabled.

This codebase runs in production for a real Carmel, Indiana HOA on Cloudflare's free tier (Workers, D1, Static Assets, and Email Sending) and is open-sourced by [Wicks LLC](https://wicks.llc) under the MIT License. The repo ships with a working demo neighborhood (Oakridge Commons in Cedarville, OH) so you can preview every screen locally before dropping in your own streets, dates, and contacts.

## Launch with your AI agent

You don't need a paid HOA software vendor or a weekend of boilerplate setup. Point Claude Code, Codex, Antigravity, Cursor, or any assistant that reads `SKILL.md` files at this repository with one prompt:

```text
Clone https://github.com/wicks-llc/neighborhood-portal-kit, read skills/build-for-my-neighborhood/SKILL.md, and help me customize and deploy this safely for my neighborhood.
```

Your assistant interviews you about your streets, management contacts, dues schedule, and common questions, puts your real config and photos inside a gitignored `private/` directory so resident data never touches git, runs the built-in security and WCAG 2.2 AA checks, and deploys to your Cloudflare account.

Three tool-neutral skills ship in `skills/` so volunteer boards can hand off ongoing operations cleanly:

- [skills/build-for-my-neighborhood/SKILL.md](skills/build-for-my-neighborhood/SKILL.md): guided setup interview, local preview, security and accessibility verification, and Cloudflare deploy.
- [skills/seasonal-update/SKILL.md](skills/seasonal-update/SKILL.md): quarterly refresh for the homepage letter, fridge dates, `.ics` reminders, printable 1-page PDF, four-language translations, and optional synced audio.
- [skills/board-handoff-and-roster/SKILL.md](skills/board-handoff-and-roster/SKILL.md): dry-run resident CSV diff previews, move-out offboarding, zero-lockout board transitions, and D1 backup drills.

## Interactive map and private directory

![Interactive map walkthrough showing maintenance spots, Esri satellite imagery, and the authenticated neighbor directory](docs/screenshots/tour-map.gif)

<sub>Public maintenance spots, Esri satellite aerials, and the signed-in opt-in neighbor directory with per-household privacy controls.</sub>

The Map tab lazy-loads MapLibre GL only when opened, keeping the homepage instant on mobile data. Neighbors can switch between street and Esri satellite views, tap numbered maintenance spots (private alleys, ponds, pocket parks, trailheads) to see who to call, and sign in with a passwordless email code to browse the opt-in resident directory on the same map.

The geocoder in [src/geocode.ts](src/geocode.ts) and [scripts/lib/geocode.mjs](scripts/lib/geocode.mjs) supports exact county or state 911 GIS rooftop coordinates per street (`points` in [site.config.json](site.config.json)) so every home pin lands on the actual house footprint.

## Low-fatigue alerts and mobile install

<table>
  <tr>
    <td width="67%" valign="top">
      <img alt="Alert cadence presets, 1-tap Home Screen install guide, Apple Podcasts RSS, and low-fatigue promise" src="docs/screenshots/alerts-light.png" width="100%">
    </td>
    <td width="33%" valign="top">
      <img alt="Animated mobile walkthrough showing instant FAQ search, alerts, and the 3-step Home Screen install guide" src="docs/screenshots/tour-mobile.gif" width="100%">
    </td>
  </tr>
</table>

Neighbors pick one of three alert paces (`essentials`, `balanced`, `everything`), stay protected by 9 PM to 7 AM quiet hours, and can leave in one click via RFC 8058 email unsubscribe or mute Web Push notifications per device. A built-in install card gives Android users 1-tap Home Screen installation and walks iPhone Safari users through a 3-step guide with maskable app icons.

## What ships out of the box

- Seasonal briefing page with edge-cached NWS and Open-Meteo telemetry (`/api/telemetry` for temperature, trail wind direction, dusk lights time, and soil temp), read-along highlighted MP3 player, Apple Podcasts RSS feed (`/podcast.xml`), `.ics` calendar exports, and a generated 1-page fridge PDF (`scripts/build-pdf.mjs`).
- Four-language interface (`en`, `es`, `zh`, `hi`) driven by [site.config.json](site.config.json) and `src/i18n-engine.json`, with light, dark, and automatic OS themes, self-hosted WOFF2 fonts, and WebP icons.
- Passwordless resident sign-in with atomic 6-digit OTP verification, `__Host-` HTTPS `HttpOnly` cookies, and per-household directory privacy toggles (hide email, phone, street address, or map pin independently).
- Built-in HOA board governance: `resident`, `board`, and `admin` role separation, atomic last-admin lockout protection, SQLite-trigger-protected immutable `admin_audit_log`, instant session revocation, resident offboarding/restore, RFC-4180 CSV dry-run diff previews, and a daily `17 3 * * *` D1 cleanup cron.

## First-class AI agent support

Neighbors already ask ChatGPT, Claude, and Gemini when alleys get plowed, how to skip online dues fees, or who manages retention ponds. Neighborhood Portal Kit answers live assistants cleanly while keeping the resident directory completely invisible to bots and search engines.

- `GET /` with `Accept: text/markdown` returns the full public guide, live weather, dates, contacts, and FAQs as `text/markdown; charset=utf-8` with `Vary: Accept` and `x-markdown-tokens`, while HTML responses carry RFC 8288 `Link` discovery headers.
- `GET /llms.txt` and `GET /llms-full.txt` serve concise and complete Markdown indexes that include published updates and live telemetry and invalidate automatically on publish.
- `POST /mcp` runs a stateless, rate-limited Streamable HTTP MCP server (`2025-06-18`) exposing 6 read-only tools (`get_seasonal_update`, `search_faq`, `get_live_conditions`, `get_upcoming_dates`, `get_who_to_call`, `get_map_spots`) and 4 Markdown resources (`guide`, `faq`, `dates`, `contacts`).
- `/.well-known/mcp/server-card.json`, `/.well-known/api-catalog`, `/.well-known/agent-skills/index.json`, `/agent-skills/neighborhood-assistant/SKILL.md`, Schema.org JSON-LD, and read-only WebMCP (`document.modelContext`) handle automatic discovery.
- By default every public route sends `X-Robots-Tag: noindex, nofollow` (set `"robotsNoindex": false` in your config and rebuild to allow search indexing; the meta tag, `public/_headers`, and the Worker's `ROBOTS_NOINDEX` all follow it) and `Content-Signal: search=no, ai-train=no, ai-input=yes`, disallows AI training crawlers in [public/robots.txt](public/robots.txt), and never reads session cookies or queries private resident tables.

## Local quickstart

Prerequisites are Node.js 22+, `npm`, and Chrome or Chromium if you plan to regenerate PDFs or run accessibility checks.

```sh
git clone https://github.com/wicks-llc/neighborhood-portal-kit.git
cd neighborhood-portal-kit
npm install
npm run setup -- --local-only
npm run bootstrap:admin -- --local --name "Alex Rivera" --email "alex@example.org" --address "118 Oakridge Way" --role admin
npm run dev
```

Running `npm run setup -- --local-only` compiles `public/` and `src/generated/site-config.ts`, writes a gitignored `wrangler.jsonc`, creates local secrets in `.dev.vars`, and applies D1 migrations locally. Email delivery runs in simulated mode inside `wrangler dev`; live email testing uses Cloudflare Email Sending or an optional `RESEND_API_KEY` secret.

## Guided Cloudflare deploy

Run the interactive wizard when you have a Cloudflare account and a custom domain ready:

```sh
npx wrangler login
npm run setup
```

The wizard prompts for neighborhood details, generates `SESSION_SECRET` and P-256 VAPID keys, creates and migrates remote D1 (`DB`), uploads secrets with `wrangler secret put`, deploys the Worker, and seeds your first remote admin.

Enable Cloudflare Email Routing (`npx wrangler email routing enable <domain>`) alongside Email Sending so your domain publishes live MX records and forwards replies from `hello@<domain>` to a real volunteer inbox. That keeps sign-in codes and seasonal alerts out of Gmail and iCloud junk folders.

## Pluggable private production config

To pull upstream kit improvements without merge conflicts, store your real association config, photos, audio MP3, PDF, logos, and production `wrangler.jsonc` inside the gitignored `private/` directory:

```sh
npm run build -- --config private/site.config.json --out-dir dist
cp private/wrangler.jsonc dist/wrangler.jsonc
npx wrangler d1 migrations apply DB --remote -c dist/wrangler.jsonc
npx wrangler deploy -c dist/wrangler.jsonc
```

When `--out-dir` differs from the repository root, `scripts/build-site.mjs` copies `src/`, `public/`, `migrations/`, `package.json`, `tsconfig.json`, and `worker-configuration.d.ts` into `dist/` and overlays your `private/assets/` without modifying tracked files.

## Architecture across engine and config

Every template file, static page, and Worker route reads neighborhood details from a single JSON configuration file ([site.config.json](site.config.json) by default).

| Layer | Responsibility | Key files |
| --- | --- | --- |
| Configuration | Name, coordinates, rooftop GIS points, GeoJSON, FAQ, contacts, theme palette, audio sync | [site.config.json](site.config.json), [src/config-types.ts](src/config-types.ts) |
| Static builder | Renders HTML, service worker, theme init, CSS tokens, JSON-LD, typed TS config | [scripts/build-site.mjs](scripts/build-site.mjs), `templates/` |
| Worker API | Passwordless auth, directory CRUD, governance RBAC, alerts, RSS, 206 audio, daily cron | [src/index.ts](src/index.ts), [src/governance.ts](src/governance.ts), [src/telemetry.ts](src/telemetry.ts), [src/media.ts](src/media.ts), [src/hygiene.ts](src/hygiene.ts) |
| Agent layer | `llms.txt`, Markdown negotiation, Well-Known manifests, stateless read-only MCP server | [src/agent.ts](src/agent.ts), [public/robots.txt](public/robots.txt) |
| Persistence | Households, residents, auth tokens, push subs, delivery logs, immutable audit log | `migrations/0001_init.sql` through `migrations/0005_resident_privacy_and_invites.sql` |
| Tooling | Onboarding wizard, VAPID generator, D1 admin bootstrap, security and a11y checks | [scripts/setup.mjs](scripts/setup.mjs), [scripts/bootstrap-admin.mjs](scripts/bootstrap-admin.mjs), [scripts/check-security.mjs](scripts/check-security.mjs), [scripts/check-a11y.mjs](scripts/check-a11y.mjs) |

## Security and operations docs

- [SECURITY.md](SECURITY.md): authentication lifecycle, strict `script-src 'self'` CSP, CSRF origin checks, immutable audit log triggers, secret rotation, and incident response.
- [GOVERNANCE.md](GOVERNANCE.md): `resident`, `board`, and `admin` boundaries, board handoff checklist, last-admin protection, offboarding/restore, and privacy locks.
- [OPERATIONS.md](OPERATIONS.md): quarterly updates, Whisper audio sync, CSV roster sync, DNS/email deliverability, and D1 backup/recovery drills.
- [AGENTS.md](AGENTS.md): invariants and verification rules for AI coding agents contributing to this repo.

Run the full verification suite (build, TypeScript, PII/CSP lint, unit tests, Worker tests, governance tests, security smoke tests, and headless `axe-core` WCAG 2.2 AA audit) after any change:

```sh
npm run check
```

## Contributing and license

Released free and open source under the [MIT License](LICENSE) (`Copyright (c) 2026 Wicks LLC and Contributors`). Pull requests, design improvements, and real-world HOA feedback are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a PR.

Bundled third-party assets carry their own permissive licenses: Space Grotesk and Space Mono webfonts (SIL Open Font License 1.1) and MapLibre GL JS (BSD-3-Clause).
