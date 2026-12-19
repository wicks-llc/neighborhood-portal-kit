# Magic-link sign-in for Cloudflare Workers

Email sign-in with a 6-digit code and a one-time link, taken from the neighborhood portal's resident login. It runs on D1 and the `send_email` binding, so there's no auth vendor, no mail API key and no npm dependency. It's one TypeScript file you copy into a Worker project.

## What's in the folder

| File | Purpose |
|---|---|
| `magic-link.ts` | The library: `createMagicLink(options)` plus small helpers |
| `schema.sql` | Three tables: `ml_tokens`, `ml_sessions`, `ml_rate_limits` |
| `example-worker.ts` | A complete Worker with the five routes wired up |

The tests live in `tests/magic-link.test.ts` and run with `npm run test:magic-link`.

## Adding it to a project

1. Copy this folder into the project, for example to `src/magic-link/`.
2. Apply `schema.sql` to the project's D1 database, or paste it into the next numbered migration.
3. Add a `send_email` binding named `EMAIL` to `wrangler.jsonc`. Workers Paid sends to any address. The free plan only sends to addresses verified in Email Routing.
4. Set the secret: `openssl rand -hex 32 | npx wrangler secret put MAGIC_LINK_SECRET`.
5. Copy the routes from `example-worker.ts` and swap `findUser` for a lookup in your own users table.

`findUser` decides who can sign in. Return `null` for anyone who shouldn't, and the caller gets the same reply as a known address, so the form can't be used to check who has an account.

## Routes

| Route | Calls |
|---|---|
| `POST /auth/request` | `requestSignIn(email, clientKey)` |
| `POST /auth/code` | `verifyCode(email, code, request, clientKey)`, then set the returned cookie |
| `GET /auth/verify` | `confirmPage(request)` |
| `POST /auth/verify` | `consumeLink(request, clientKey)` |
| `POST /auth/logout` | `signOut(request)`, then set the returned cookie |

Use `getSession(request)` on every protected route, `revokeAll(userId)` when someone is removed, and `cleanup()` from a daily cron. Check `isSameOriginRequest(request)` before any POST handler.

## Security behavior

- Codes and link tokens are stored only as hashes. The code hash is keyed with the secret.
- Each email has one live token at a time. Five wrong codes lock it, and the attempt is counted before the comparison so parallel guesses can't slip past.
- The emailed link opens a page with a button that posts the token. Mail scanners that prefetch links can't use up the sign-in.
- Session cookies are `HttpOnly`, `SameSite=Lax` and `__Host-` prefixed on HTTPS, and carry an HMAC that's checked before D1 is queried.
- Rate limits sit in D1 under keyed hashes, so the table never holds raw IPs or emails: 10 requests per client and 5 per email every 15 minutes, with separate limits for codes and links.
- Links always use the configured `origin`, never the request's Host header.

## Using it on another site

Family Atlas, the pollinator site and Tutti each need their own `MAGIC_LINK_SECRET`, `appName` and `findUser`. If two apps share one D1 database, give each a different `tablePrefix` and rename the tables in `schema.sql` to match. Set `cookieName` too when two apps share a domain.
