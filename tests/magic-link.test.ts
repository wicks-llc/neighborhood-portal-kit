import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createMagicLink, isSameOriginRequest, sendWithBinding, type MagicLinkEmail } from '../packages/magic-link/magic-link.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SECRET = 'f'.repeat(64);
const ORIGIN = 'https://family.example.org';

// Minimal D1 stand-in over node:sqlite (same approach as tests/worker.test.ts).
function d1(raw: DatabaseSync): D1Database {
  const isRead = (sql: string) => /^\s*(SELECT|WITH)/i.test(sql) || /\bRETURNING\b/i.test(sql);
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...v: unknown[]) => stmt(sql, v),
    first: async () => {
      const row = raw.prepare(sql).get(...(params as never[]));
      return row ? { ...row } : null;
    },
    all: async () => ({ results: raw.prepare(sql).all(...(params as never[])).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...(params as never[])).changes ?? 0) } }),
    exec: () => (isRead(sql) ? raw.prepare(sql).all(...(params as never[])) : raw.prepare(sql).run(...(params as never[]))),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: Array<{ exec: () => unknown }>) => list.map((s) => s.exec()),
  } as unknown as D1Database;
}

function setup(overrides: Partial<Parameters<typeof createMagicLink>[0]> = {}) {
  const raw = new DatabaseSync(':memory:');
  raw.exec(fs.readFileSync(path.join(ROOT, 'packages/magic-link/schema.sql'), 'utf8'));
  const outbox: Array<{ to: string; email: MagicLinkEmail }> = [];
  const users: Record<string, string> = { 'gran@example.org': 'u_gran' };
  const auth = createMagicLink({
    db: d1(raw),
    secret: SECRET,
    origin: ORIGIN,
    appName: 'Family Atlas',
    findUser: async (email) => (users[email] ? { id: users[email] } : null),
    send: async (to, email) => {
      outbox.push({ to, email });
      return { status: 'sent', detail: 'test' };
    },
    ...overrides,
  });
  const lastCode = () => /code is: (\d{6})/.exec(outbox.at(-1)!.email.text)![1];
  const lastToken = () => /token=([a-f0-9]+)/.exec(outbox.at(-1)!.email.text)![1];
  return { raw, auth, outbox, users, lastCode, lastToken };
}

const req = (p: string, init: RequestInit = {}) => new Request(`${ORIGIN}${p}`, init);
const cookieOf = (setCookie: string) => setCookie.split(';')[0];

describe('magic-link template', () => {
  it('rejects a short secret', () => {
    assert.throws(() => setup({ secret: 'short' }), /at least 32/);
  });

  it('answers known and unknown emails identically and only mails known ones', async () => {
    const { auth, outbox } = setup();
    const known = await auth.requestSignIn(' Gran@Example.org ', 'ip1');
    const unknown = await auth.requestSignIn('stranger@example.org', 'ip1');
    assert.deepEqual(known, unknown);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, 'gran@example.org');
    assert.match(outbox[0].email.text, /https:\/\/family\.example\.org\/auth\/verify\?token=[a-f0-9]{56}/);
    assert.equal((await auth.requestSignIn('not-an-email', 'ip1')).ok, false);
  });

  it('signs in with the code once, stores only hashes, and enforces the attempt cap', async () => {
    const { raw, auth, lastCode } = setup();
    await auth.requestSignIn('gran@example.org', 'ip1');
    const code = lastCode();
    const stored = JSON.stringify(raw.prepare('SELECT * FROM ml_tokens').all());
    assert.equal(stored.includes(code), false, 'code never stored in plain text');

    const wrong = code === '000000' ? '111111' : '000000';
    assert.equal((await auth.verifyCode('gran@example.org', wrong, req('/auth/code'), 'ip1')).ok, false);
    const ok = await auth.verifyCode('gran@example.org', code, req('/auth/code'), 'ip1');
    assert.equal(ok.ok, true);
    assert.ok(ok.ok && /^__Host-session=[a-f0-9]{64}\.[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/.test(ok.setCookie));
    assert.equal((await auth.verifyCode('gran@example.org', code, req('/auth/code'), 'ip1')).ok, false, 'single use');

    await auth.requestSignIn('gran@example.org', 'ip2');
    const fresh = lastCode();
    for (let i = 0; i < 5; i++) await auth.verifyCode('gran@example.org', fresh === '000000' ? '111111' : '000000', req('/auth/code'), `ipx${i}`);
    assert.equal((await auth.verifyCode('gran@example.org', fresh, req('/auth/code'), 'ip9')).ok, false, 'locked after 5 wrong codes');
  });

  it('keeps the emailed link scanner-safe: GET only renders a form, POST consumes it once', async () => {
    const { auth, lastToken } = setup();
    await auth.requestSignIn('gran@example.org', 'ip1');
    const token = lastToken();
    const page = auth.confirmPage(req(`/auth/verify?token=${token}`));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /method="POST"/);
    assert.equal(auth.confirmPage(req('/auth/verify?token=<script>')).status, 400);

    const post = () => req('/auth/verify', { method: 'POST', body: new URLSearchParams({ token }) });
    const res = await auth.consumeLink(post(), 'ip1');
    assert.equal(res.status, 303);
    const cookie = cookieOf(res.headers.get('set-cookie')!);
    assert.equal((await auth.consumeLink(post(), 'ip1')).status, 400, 'link works once');

    const session = await auth.getSession(req('/', { headers: { cookie } }));
    assert.equal(session?.userId, 'u_gran');
    const tampered = cookie.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));
    assert.equal(await auth.getSession(req('/', { headers: { cookie: tampered } })), null);

    const cleared = await auth.signOut(req('/auth/logout', { headers: { cookie } }));
    assert.match(cleared, /Max-Age=0/);
    assert.equal(await auth.getSession(req('/', { headers: { cookie } })), null);
  });

  it('rate-limits requests per client and per email', async () => {
    const { auth } = setup();
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await auth.requestSignIn('gran@example.org', `ip${i}`));
    assert.equal(results.at(-1)!.ok, false);
    const perIp = [];
    for (let i = 0; i < 11; i++) perIp.push(await auth.requestSignIn(`p${i}@example.org`, 'same-ip'));
    assert.equal(perIp.at(-1)!.ok, false);
  });

  it('revokes every session for a user and blocks removed users', async () => {
    const { auth, users, lastCode } = setup();
    await auth.requestSignIn('gran@example.org', 'ip1');
    const ok = await auth.verifyCode('gran@example.org', lastCode(), req('/auth/code'), 'ip1');
    assert.ok(ok.ok);
    assert.equal(await auth.revokeAll('u_gran'), 1);
    assert.equal(await auth.getSession(req('/', { headers: { cookie: cookieOf(ok.setCookie) } })), null);

    await auth.requestSignIn('gran@example.org', 'ip1');
    const code = lastCode();
    delete users['gran@example.org'];
    assert.equal((await auth.verifyCode('gran@example.org', code, req('/auth/code'), 'ip1')).ok, false);
  });

  it('uses a plain cookie name on http://localhost, checks same-origin posts, and adapts the send_email binding', async () => {
    const { auth, lastCode } = setup({ origin: 'http://localhost:8787' });
    await auth.requestSignIn('gran@example.org', 'ip1');
    const ok = await auth.verifyCode('gran@example.org', lastCode(), new Request('http://localhost:8787/auth/code'), 'ip1');
    assert.ok(ok.ok && ok.setCookie.startsWith('session=') && !ok.setCookie.includes('Secure'));

    assert.equal(isSameOriginRequest(req('/x', { method: 'POST', headers: { origin: 'https://evil.example' } })), false);
    assert.equal(isSameOriginRequest(req('/x', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })), false);
    assert.equal(isSameOriginRequest(req('/x', { method: 'POST', headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin' } })), true);

    const sent: unknown[] = [];
    const send = sendWithBinding({ send: async (m: unknown) => (sent.push(m), { messageId: 'id1' }) } as unknown as SendEmail, { email: 'hi@example.org', name: 'Family Atlas' });
    assert.equal((await send('a@example.org', { subject: 'x\r\ny', text: 't', html: 'h' })).status, 'sent');
    assert.equal((sent[0] as { subject: string }).subject, 'x y');
    assert.equal((await sendWithBinding(undefined, { email: 'a', name: 'b' })('a@example.org', { subject: '', text: '', html: '' })).status, 'simulated');
  });
});
