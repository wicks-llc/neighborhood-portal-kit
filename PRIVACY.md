# Privacy policy and guardrails

Plain-English privacy rules for Neighborhood Portal Kit (`site.config.json` and any neighborhood deployment built from it). This document applies to residents, volunteer maintainers, Board members, and AI agents working on the project.

## Public and private boundaries

Public pages, printable PDFs, podcast RSS audio, JSON-LD, `/llms.txt`, `/mcp`, screenshots, and git commits hold only public neighborhood facts: seasonal summaries, dates, common-area map spots, FAQs, live weather, and business or municipal contacts.

Resident data stays strictly behind resident sign-in in Cloudflare D1 and never enters git, public pages, public APIs, or search indexes:

- Names, street addresses, home map pins, emails, phone numbers, committee tags, and household notes
- Alert preferences, browser push endpoints, sign-in codes, sessions, and access requests
- Directory exports (CSV, SQLite, or SQL dumps)

Public pages use `noindex, nofollow` (when `privacy.robotsNoIndex` is enabled) and `Content-Signal: search=no, ai-train=no, ai-input=yes`, with zero ad trackers, analytics pixels, or social embeds.

## What resident data is stored

Deployments store only what is needed to verify neighbors, run the opt-in directory, and deliver chosen alerts:

- Household record: street address, display name, optional committee and note, and directory/map visibility switches
- Resident record: name, email, optional phone, individual email/phone sharing switches, role (`resident`, `board`, `admin`), and active/archived status
- Alert settings: chosen pace, email/push toggles, overnight silence window, push device endpoints, and one-click unsubscribe token
- Security and governance records: hashed sessions, short-lived sign-in codes, rate-limit counters, 90-day delivery logs, and an immutable admin audit log

This database is separate from official HOA records. Changing an email, phone number, or privacy switch in the portal never changes official billing or legal contact records in the association's management system.

## Consent, control, and removal

- Directory sharing is opt-in. New households stay hidden until a resident opts in or confirms consent on an access request.
- Every household controls its directory and map switches in `My privacy`, and each adult at the same address controls their own email/phone sharing switches and alert settings. Signed-in residents can invite another adult at their address (up to 6 active accounts, contact sharing off by default, recorded in the admin audit log, and announced to the Board by email). Site admins can suppress visibility for safety, but the server blocks admins from turning visibility on for another household.
- Every alert email includes a one-click unsubscribe link that works without signing in. Browser push notifications can be muted in one click, and `Sign out all devices` revokes every active session immediately.
- When a resident moves out or requests removal, a site admin offboards the record, which revokes sessions and push devices, stops emails, and hides the household. Residents can also request full removal of personal contact fields from their neighborhood steward.

## Retention and third parties

- Sign-in codes expire in 15 minutes; sessions expire after 30 days; delivery logs and board-inbox logs prune automatically after 90 days via daily cron (`src/hygiene.ts`). The board inbox stores no message bodies and no sender addresses, only a keyed hash, the subject line, size and outcome. Dues reminder send records prune after about 13 months.
- Delivery providers receive only what is needed to send a message: email providers receive recipient addresses, and browser Web Push services (Apple, Google, Mozilla, Microsoft) receive encrypted push payloads.
- Weather and map views request public tiles and forecasts from the National Weather Service, Open-Meteo, OpenFreeMap, and Esri without sending resident account data.
- AI tools may assist with drafting plain-English summaries, translations, or spoken audio from public HOA notices. Every AI-assisted summary is disclosed, and private resident records are never sent to public AI endpoints or model-training feeds.

## Guardrails for humans and agents

Check these eight rules before publishing content, committing code, or opening a pull request:

1. Keep resident data out of public surfaces and git. Never place resident names, home addresses, personal emails, personal phone numbers, or directory CSV/SQL exports in `public/`, `src/`, `docs/`, `site.config.json`, screenshots, PDFs, or commit history.
2. Frame public contacts as businesses or agencies. Name and hyperlink the organization, not an individual person, and list only official business or municipal channels.
3. Review every photo and screenshot before publishing. Exclude unconsented faces (especially children), readable license plates, open garages, house numbers tied to named neighbors, and signed-in directory views.
4. Keep site authority and provenance clear. Never phrase a site setting or neighbor summary as an official HOA rule, covenant, or legal notice; label AI-assisted summaries plainly.
5. Preserve opt-in consent and least privilege. New sharing features default to off, private endpoints require an active authenticated session, and admins can only suppress visibility, never force opt-in.
6. Keep logs and error messages clean. Never log raw emails, phone numbers, OTP codes, session cookies, or tokens, and keep auth responses non-enumerating.
7. Maintain privacy headers and cache boundaries. Keep `Cache-Control: no-store` on private `/api/*` routes, strict CSP parity between `public/_headers` and `src/index.ts`, and `noindex, nofollow` when configured.
8. Run automated checks before shipping. Run `npm run check` before pushing or deploying changes.
