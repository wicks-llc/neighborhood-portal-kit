/**
 * Minimal Worker using packages/magic-link. Copy it as a starting point.
 *
 * wrangler.jsonc needs: a D1 binding `DB` (with schema.sql applied), a `send_email` binding
 * named `EMAIL`, a `MAGIC_LINK_SECRET` secret (`openssl rand -hex 32`), and vars APP_NAME,
 * PUBLIC_ORIGIN and MAIL_FROM. Add a daily cron if you want `auth.cleanup()` to prune.
 */
import { createMagicLink, isSameOriginRequest, sendWithBinding } from './magic-link';

interface ExampleEnv {
  DB: D1Database;
  EMAIL: SendEmail;
  MAGIC_LINK_SECRET: string;
  APP_NAME: string;
  PUBLIC_ORIGIN: string;
  MAIL_FROM: string;
}

function auth(env: ExampleEnv) {
  return createMagicLink({
    db: env.DB,
    secret: env.MAGIC_LINK_SECRET,
    origin: env.PUBLIC_ORIGIN,
    appName: env.APP_NAME,
    // Only people already on your list can sign in. Swap in your own users table.
    findUser: (email) => env.DB.prepare(`SELECT id FROM members WHERE email = ? AND active = 1`).bind(email).first<{ id: string }>(),
    send: sendWithBinding(env.EMAIL, { email: env.MAIL_FROM, name: env.APP_NAME }),
  });
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });

export default {
  async fetch(request: Request, env: ExampleEnv): Promise<Response> {
    const url = new URL(request.url);
    const a = auth(env);
    const clientKey = request.headers.get('cf-connecting-ip') || 'local';
    if (request.method === 'POST' && !isSameOriginRequest(request)) return json({ error: 'Cross-site request blocked.' }, 403);

    if (url.pathname === '/auth/request' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { email?: unknown };
      const r = await a.requestSignIn(body.email, clientKey);
      return r.ok ? json({ ok: true, message: r.message }) : json({ error: r.error }, r.status);
    }
    if (url.pathname === '/auth/code' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { email?: unknown; code?: unknown };
      const r = await a.verifyCode(body.email, body.code, request, clientKey);
      return r.ok ? json({ ok: true }, 200, { 'Set-Cookie': r.setCookie }) : json({ error: r.error }, r.status);
    }
    if (url.pathname === '/auth/verify' && request.method === 'GET') return a.confirmPage(request);
    if (url.pathname === '/auth/verify' && request.method === 'POST') return a.consumeLink(request, clientKey);
    if (url.pathname === '/auth/logout' && request.method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': await a.signOut(request) });

    const session = await a.getSession(request);
    if (!session) return json({ error: 'Sign in required.' }, 401);
    return json({ hello: session.userId });
  },
  async scheduled(_c: ScheduledController, env: ExampleEnv) {
    await auth(env).cleanup();
  },
} satisfies ExportedHandler<ExampleEnv>;
