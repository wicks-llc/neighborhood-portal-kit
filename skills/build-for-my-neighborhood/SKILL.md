---
name: build-for-my-neighborhood
description: "Turn Neighborhood Portal Kit into a live, privacy-safe portal for a new HOA or neighborhood on Cloudflare Workers free tier. Use when a neighbor, board volunteer, or developer asks to clone, customize, brand, or deploy this template for their own community."
---

# Build this for my neighborhood

Help a neighbor or volunteer board member turn this template into their own neighborhood portal with minimal fuss and zero privacy mistakes. Keep the conversation friendly, plain-spoken, and practical. Most people running an HOA portal are volunteers squeezing this in between dinner and bedtime, so ask short batches of questions and do the heavy lifting for them.

## Ground rules (never bend these)

1. Keep resident data out of git forever. Names, emails, phone numbers, home pins, CSV rosters, `.dev.vars`, `wrangler.jsonc`, and `.sqlite` or `.local.sql` dumps live only in private Cloudflare D1 or gitignored `private/`.
2. Never ship unverified code. Run `npm run check` (`build`, `typecheck`, `lint`, tests, security smoke check, and WCAG 2.2 AA accessibility check) before any remote deploy.
3. Never deploy to production or apply remote D1 migrations without explicit confirmation from the human.
4. Keep the official-source boundary honest. Official covenants, billing ledgers, and legal notices stay in the association's management portal; label volunteer summaries and AI-assisted audio plainly.
5. Stay vendor-neutral. Everything runs on standard Node.js 22+ and Cloudflare's free tier (Workers, D1, Static Assets, Email Sending).

## Step 1: Quick neighborhood interview

Ask the neighbor for the basics in one short message (let them skip anything they don't have handy yet; you can fill sensible placeholders and mark them clearly):

1. Neighborhood name, short name, and city/state (plus IANA timezone).
2. Domain name they plan to use (or `*.workers.dev` for a free preview first) and sender email (e.g. `hello@myneighborhood.org`).
3. Official HOA portal or management company name, URL, and phone number.
4. Map center coordinates (or cross-streets so you can look up the center and street segments on OpenStreetMap) and 4 to 8 spots neighbors always ask about (alleys, pool, ponds, pavilion, mailboxes, trailhead, entrance).
5. The top 5 questions new neighbors always ask (dues, trash day, snow plowing, ARC/fences, parking) and 3 to 5 upcoming dates for the fridge sheet.
6. Any brand colors, logo file, or 2 to 6 neighborhood photos they'd like to drop in.

## Step 2: Choose clean config placement

- If they plan to pull future upstream updates from `wicks-llc/neighborhood-portal-kit`, put their config and assets in the gitignored `private/` folder (`private/site.config.json`, `private/assets/`, `private/wrangler.jsonc`, and `private/lint-patterns.json`).
- If they forked the repo as a private HOA repo, editing `site.config.json` directly is fine too, as long as `wrangler.jsonc`, `.dev.vars`, and resident rosters stay gitignored.
- Add association-specific leak guard regexes (domain, D1 UUID, street names, management contacts) to `private/lint-patterns.json` so `npm run lint` catches accidental leaks automatically.

## Step 3: Build the config and preview locally

1. Populate `site.config.json` (or `private/site.config.json`) matching `src/config-types.ts`.
   - Keep `languages` to `["en"]` at first unless they want Spanish, Chinese, or Hindi translated right away.
   - Set `podcast.enabled` to `false` until they record or synthesize an MP3 briefing (they can turn it on anytime).
   - Drop their logo (`logo-light`, `logo-dark`) and resized WebP/JPEG photos into `private/assets/` (or `public/assets/` in a private fork).
   - Map their real street segments in `location.streets` so imported resident addresses pin cleanly along the actual streets.
2. Build and preview locally:

```sh
npm install
npm run setup -- --local-only
```

For an isolated `private/` overlay build:

```sh
npm run build -- --config private/site.config.json --out-dir dist
```

3. Seed a local admin account so they can sign in and inspect the Map, Directory, Alerts, and Admin tabs:

```sh
npm run bootstrap:admin -- --local --name "Your Name" --email "you@example.org" --address "100 Main St" --role admin
npm run dev
```

4. Open the local preview and walk through all five tabs in light and dark mode on both desktop and a narrow phone viewport (`390px`).

## Step 4: Verify before going live

Run the full check suite and fix anything that fails before touching Cloudflare:

```sh
npm run check
```

If they changed the seasonal dates or contacts, regenerate the 1-page printable PDF:

```sh
npm run build:pdf
```

## Step 5: Deploy to Cloudflare free tier

Only after they approve the local preview:

1. Run `npx wrangler login` and `npm run setup` (or for a `private/` build, copy `private/wrangler.jsonc` into `dist/`, apply migrations with `npx wrangler d1 migrations apply DB --remote -c dist/wrangler.jsonc`, and deploy with `npx wrangler deploy -c dist/wrangler.jsonc`).
2. Enable BOTH Cloudflare Email Sending and Cloudflare Email Routing on their sending domain (`npx wrangler email sending enable <domain>` and `npx wrangler email routing enable <domain>`), and forward `hello@<domain>` to a real volunteer inbox. Having live apex MX records and a working reply address keeps login codes out of iCloud and Gmail junk folders.
3. Bootstrap two admin accounts from two different households (so board turnover never locks anyone out).
4. Hit `https://<domain>/api/health` and confirm `ok: true`, `db: "ok"`, and `pushConfigured: true`.
5. Test one real passwordless login code, one directory opt-in, and one Web Push test alert.
