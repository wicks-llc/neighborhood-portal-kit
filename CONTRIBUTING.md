# Contributing

Thanks for helping improve this open-source neighborhood portal template.

## Keep resident data out of git

Never commit real resident names, street addresses, email addresses, phone numbers, D1 database UUIDs, Cloudflare account IDs, or personal domains. Use fictional placeholder data such as the Oakridge Commons defaults in [site.config.json](site.config.json). Keep your live neighborhood configuration under an ignored folder such as `private/` and keep generated secrets in `.dev.vars` and `wrangler.jsonc`, both ignored by `.gitignore`.

## Local development flow

1. Run `npm install` to install Wrangler, TypeScript, and `axe-core` (MapLibre GL is vendored in `public/shared/`).
2. Edit templates under `templates/`, shared config in [site.config.json](site.config.json), Worker handlers under `src/`, or build tooling under `scripts/`.
3. Run `npm run build` whenever you change [site.config.json](site.config.json), `src/i18n-engine.json`, or files under `templates/` so generated artifacts under `src/generated/` and `public/` stay in sync.
4. Run `npm run types` after updating bindings or environment variables in [wrangler.example.jsonc](wrangler.example.jsonc).

## Checks before opening a pull request

Run the full check suite locally before pushing a branch:

```sh
npm run check
```

That single command runs the site build, TypeScript typecheck (`tsc --noEmit`), privacy and CSP lint (`scripts/lint.mjs`), unit tests (`tests/unit.test.mjs`), Worker security and HTTP 206 smoke tests (`scripts/check-security.mjs`), and headless WCAG 2.2 AA accessibility checks (`scripts/check-a11y.mjs`). Running `npm run check:a11y` requires a local Chrome or Chromium binary, or `CHROME_PATH` pointing to one.

## Style and copy rules

Keep Worker helpers modular, avoid blocking synchronous I/O inside request handlers, and use `crypto.getRandomValues()` instead of `Math.random()`. Keep `public/_headers` and `STRICT_CSP` in `src/index.ts` identical so static asset responses and Worker-served responses enforce the same strict Content Security Policy without inline scripts.
