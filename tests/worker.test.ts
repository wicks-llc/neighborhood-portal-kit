import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { app, default as workerEntry } from '../src/index.ts';
import { SITE_CONFIG } from '../src/generated/site-config.ts';
import { dispatchUpdateNotifications, sendEmail } from '../src/delivery.ts';
import { cleanupDatabase } from '../src/hygiene.ts';
import {
  COMBINED_CRON,
  DAILY_CRON,
  DIGEST_CRON,
  cronRunsDaily,
  cronRunsDigest,
  maybeStartDuesCycle,
  nextDueDate,
  planDuesReminders,
  runWeeklyDigest,
  sendDuesReminderRound,
  zonedTimeToUtcMs,
} from '../src/scheduled-mail.ts';
import { BOARD_INBOX_HEADER, handleBoardInboxEmail, type InboundEmail } from '../src/board-inbox.ts';
import type { SiteConfig } from '../src/config-types.ts';
import { parseByteRange, serveRangeAsset, sliceReadableStream } from '../src/media.ts';
import { handleTelemetryRequest } from '../src/telemetry.ts';
import { buildKnowledgeBaseFromConfig, renderFullMarkdown, type LiveTelemetrySummary } from '../src/agent.ts';
import type { WorkerEnv } from '../src/types.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const ORIGIN = SITE_CONFIG.origin;
const COOKIE_PREFIX = SITE_CONFIG.cookiePrefix || SITE_CONFIG.slug.replace(/[^a-z0-9]/gi, '_');
const SESSION_COOKIE = `__Host-${COOKIE_PREFIX}_session`;

class LocalD1Statement {
  #db: DatabaseSync;
  #sql: string;
  #params: unknown[] = [];

  constructor(db: DatabaseSync, sql: string, params: unknown[] = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]) {
    return new LocalD1Statement(this.#db, this.#sql, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.#db.prepare(this.#sql);
    const row = stmt.get(...(this.#params as never[])) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName) return (row[colName] as T) ?? null;
    return { ...row } as T;
  }

  async all<T = Record<string, unknown>>() {
    const stmt = this.#db.prepare(this.#sql);
    const rows = stmt.all(...(this.#params as never[])) as Array<Record<string, unknown>>;
    return {
      results: rows.map((r) => ({ ...r })) as T[],
      success: true,
      meta: { changes: 0 },
    };
  }

  async run() {
    const stmt = this.#db.prepare(this.#sql);
    const info = stmt.run(...(this.#params as never[]));
    return {
      results: [],
      success: true,
      meta: { changes: Number(info.changes ?? 0) },
    };
  }

  executeSync() {
    const stmt = this.#db.prepare(this.#sql);
    if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)/i.test(this.#sql) || /\bRETURNING\b/i.test(this.#sql)) {
      const rows = stmt.all(...(this.#params as never[])) as Array<Record<string, unknown>>;
      return { results: rows.map((r) => ({ ...r })), success: true, meta: { changes: rows.length } };
    }
    const info = stmt.run(...(this.#params as never[]));
    return { results: [], success: true, meta: { changes: Number(info.changes ?? 0) } };
  }
}

function createTestD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  const migrationFiles = fs
    .readdirSync(path.join(ROOT, 'migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf8');
    raw.exec(sql);
  }
  const db = {
    prepare(sql: string) {
      return new LocalD1Statement(raw, sql);
    },
    async batch(statements: LocalD1Statement[]) {
      return statements.map((s) => s.executeSync());
    },
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
  return { db, raw };
}

class MemoryCache {
  store = new Map<string, { status: number; headers: Array<[string, string]>; body: Uint8Array }>();

  #key(req: RequestInfo | URL): string {
    return typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
  }

  async match(req: RequestInfo | URL): Promise<Response | undefined> {
    const item = this.store.get(this.#key(req));
    if (!item) return undefined;
    const headers = new Headers(item.headers);
    const r = req instanceof Request ? req : null;
    const ifNoneMatch = r?.headers.get('if-none-match');
    const etag = headers.get('etag');
    if (ifNoneMatch && etag && ifNoneMatch.trim() === etag) {
      return new Response(null, { status: 304, headers });
    }
    const rangeHdr = r?.headers.get('range');
    if (rangeHdr && item.status === 200) {
      const parsed = parseByteRange(rangeHdr, item.body.byteLength);
      if (parsed.kind === 'unsatisfiable') {
        const h = new Headers(headers);
        h.set('Content-Range', `bytes */${item.body.byteLength}`);
        return new Response(null, { status: 416, headers: h });
      }
      if (parsed.kind === 'ok') {
        const slice = item.body.slice(parsed.start, parsed.end + 1);
        const h = new Headers(headers);
        h.set('Content-Range', `bytes ${parsed.start}-${parsed.end}/${item.body.byteLength}`);
        h.set('Content-Length', String(slice.byteLength));
        return new Response(slice, { status: 206, headers: h });
      }
    }
    return new Response(item.body.slice(0), { status: item.status, headers });
  }

  async put(req: RequestInfo | URL, res: Response): Promise<void> {
    const buf = new Uint8Array(await res.arrayBuffer());
    this.store.set(this.#key(req), {
      status: res.status,
      headers: Array.from(res.headers.entries()),
      body: buf,
    });
  }

  async delete(req: RequestInfo | URL): Promise<boolean> {
    return this.store.delete(this.#key(req));
  }
}

function makeTestEnv(db: D1Database, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: db,
    EMAIL: {
      send: async () => ({ messageId: 'test-msg-id' }),
    } as unknown as SendEmail,
    ASSETS: {
      fetch: async () => new Response('Not found', { status: 404 }),
    } as unknown as Fetcher,
    SITE_NAME: SITE_CONFIG.name,
    SITE_SHORT_NAME: SITE_CONFIG.shortName,
    SITE_CITY: SITE_CONFIG.cityState,
    PUBLIC_ORIGIN: SITE_CONFIG.origin,
    MAIL_FROM: SITE_CONFIG.mailFrom,
    MAIL_FROM_NAME: SITE_CONFIG.mailFromName,
    VAPID_SUBJECT: SITE_CONFIG.vapidSubject,
    TIMEZONE: SITE_CONFIG.timezone,
    ROBOTS_NOINDEX: 'true',
    SESSION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    VAPID_PUBLIC_KEY: '',
    VAPID_PRIVATE_KEY: '',
    ...overrides,
  } as WorkerEnv;
}

describe('HTTP 206 byte-range parsing & streaming media server', () => {
  it('parses standard, suffix, open-ended, and unsatisfiable byte ranges', () => {
    assert.deepEqual(parseByteRange('bytes=0-0', 1000), { kind: 'ok', start: 0, end: 0 });
    assert.deepEqual(parseByteRange('bytes=100-199', 1000), { kind: 'ok', start: 100, end: 199 });
    assert.deepEqual(parseByteRange('bytes=500-', 1000), { kind: 'ok', start: 500, end: 999 });
    assert.deepEqual(parseByteRange('bytes=-250', 1000), { kind: 'ok', start: 750, end: 999 });
    assert.deepEqual(parseByteRange('bytes=100-9999', 1000), { kind: 'ok', start: 100, end: 999 });
    assert.deepEqual(parseByteRange('bytes=1000-1001', 1000), { kind: 'unsatisfiable', start: 0, end: 0 });
    assert.deepEqual(parseByteRange('bytes=500-100', 1000), { kind: 'unsatisfiable', start: 0, end: 0 });
    assert.deepEqual(parseByteRange('bytes=0-10, 20-30', 1000), { kind: 'ignore', start: 0, end: 999 });
  });

  it('sliceReadableStream returns exact byte range and cancels upstream early', async () => {
    let pulledChunks = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulledChunks >= 20) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(100).fill(pulledChunks);
        pulledChunks++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    const sliced = sliceReadableStream(stream, 150, 249);
    const buf = new Uint8Array(await new Response(sliced).arrayBuffer());
    assert.equal(buf.byteLength, 100);
    assert.deepEqual(Array.from(buf.slice(0, 50)), new Array(50).fill(1));
    assert.deepEqual(Array.from(buf.slice(50, 100)), new Array(50).fill(2));
    assert.equal(cancelled, true);
    assert.ok(pulledChunks <= 4, `expected early cancel, pulled ${pulledChunks} chunks`);
  });

  it('serveRangeAsset caches full MP3 and serves 206/HEAD/304/416 without refetching upstream', async () => {
    const cache = new MemoryCache();
    const payload = new Uint8Array(2048);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    let assetFetches = 0;
    const pending: Promise<unknown>[] = [];

    const assetsFetch = async () => {
      assetFetches++;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(payload.slice(0, 1024));
            controller.enqueue(payload.slice(1024));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Length': String(payload.byteLength),
            'Content-Type': 'audio/mpeg',
            ETag: '"mp3-v1"',
          },
        }
      );
    };

    const audioUrl = `${ORIGIN}/assets/sample-winter-update.mp3`;

    // 1. Initial range request (cache miss -> streams 206 and populates cache via waitUntil)
    const res1 = await serveRangeAsset(
      new Request(audioUrl, { headers: { Range: 'bytes=100-299' } }),
      assetsFetch,
      cache as unknown as Cache,
      (p) => pending.push(p),
      (h) => h.set('X-Content-Type-Options', 'nosniff')
    );
    await Promise.all(pending);
    assert.equal(res1.status, 206);
    assert.equal(res1.headers.get('Content-Range'), 'bytes 100-299/2048');
    assert.equal(res1.headers.get('Content-Length'), '200');
    const bytes1 = new Uint8Array(await res1.arrayBuffer());
    assert.deepEqual(bytes1, payload.slice(100, 300));
    assert.equal(assetFetches, 1);

    // 2. Subsequent range request hits cache (0 upstream fetches)
    const res2 = await serveRangeAsset(
      new Request(audioUrl, { headers: { Range: 'bytes=1024-1535' } }),
      assetsFetch,
      cache as unknown as Cache,
      (p) => pending.push(p),
      (h) => h.set('X-Content-Type-Options', 'nosniff')
    );
    assert.equal(res2.status, 206);
    assert.equal(res2.headers.get('Content-Range'), 'bytes 1024-1535/2048');
    assert.deepEqual(new Uint8Array(await res2.arrayBuffer()), payload.slice(1024, 1536));
    assert.equal(assetFetches, 1);

    // 3. HEAD request & 416 range
    const headRes = await serveRangeAsset(
      new Request(audioUrl, { method: 'HEAD' }),
      assetsFetch,
      cache as unknown as Cache,
      (p) => pending.push(p),
      () => {}
    );
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('Content-Length'), '2048');
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    const err416 = await serveRangeAsset(
      new Request(audioUrl, { headers: { Range: 'bytes=5000-6000' } }),
      assetsFetch,
      cache as unknown as Cache,
      (p) => pending.push(p),
      () => {}
    );
    assert.equal(err416.status, 416);
    assert.equal(err416.headers.get('Content-Range'), 'bytes */2048');
  });
});

describe('D1 database hygiene cron & cleanup', () => {
  it('prunes expired auth_tokens, expired sessions, stale rate_limits, and >90d delivery_log while preserving active rows', async () => {
    const { db, raw } = createTestD1();
    const env = makeTestEnv(db);

    raw.exec(`
      INSERT INTO households (id, street_name, address_line, display_name) VALUES ('hh_1', 'Oakridge Way', '118 Oakridge Way', 'Test Family');
      INSERT INTO residents (id, household_id, full_name, email, role) VALUES ('res_1', 'hh_1', 'Test Neighbor', 'neighbor@example.org', 'admin');

      INSERT INTO auth_tokens (id, email, code_hash, link_token_hash, expires_at, consumed_at)
      VALUES
        ('tok_old', 'a@example.org', 'h1', 'l1', datetime('now', '-2 days'), NULL),
        ('tok_consumed', 'a@example.org', 'h2', 'l2', datetime('now', '+10 minutes'), datetime('now', '-2 days')),
        ('tok_fresh', 'a@example.org', 'h3', 'l3', datetime('now', '+15 minutes'), NULL);

      INSERT INTO sessions (id, resident_id, token_hash, expires_at)
      VALUES
        ('ses_old', 'res_1', 'sh1', datetime('now', '-1 hour')),
        ('ses_active', 'res_1', 'sh2', datetime('now', '+30 days'));

      INSERT INTO rate_limits (bucket_key, count, window_start)
      VALUES
        ('old_ip', 5, datetime('now', '-2 days')),
        ('fresh_ip', 2, datetime('now', '-5 minutes'));

      INSERT INTO delivery_log (id, resident_id, channel, status, detail, created_at)
      VALUES
        ('dlv_old', 'res_1', 'email', 'sent', 'old', datetime('now', '-95 days')),
        ('dlv_recent', 'res_1', 'email', 'sent', 'recent', datetime('now', '-10 days'));
    `);

    const waitPromises: Promise<unknown>[] = [];
    await workerEntry.scheduled(
      { cron: '17 3 * * *', scheduledTime: Date.now(), noRetry: () => {} } as ScheduledController,
      env,
      { waitUntil: (p: Promise<unknown>) => waitPromises.push(p), passThroughOnException: () => {} } as ExecutionContext
    );
    await Promise.all(waitPromises);

    const counts = raw
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM auth_tokens) AS tokens,
          (SELECT COUNT(*) FROM sessions) AS sessions,
          (SELECT COUNT(*) FROM rate_limits) AS rates,
          (SELECT COUNT(*) FROM delivery_log) AS logs`
      )
      .get() as { tokens: number; sessions: number; rates: number; logs: number };

    assert.deepEqual({ ...counts }, { tokens: 1, sessions: 1, rates: 1, logs: 1 });

    // Second run returns 0 deletions
    const second = await cleanupDatabase(env);
    assert.equal(second.authTokensDeleted, 0);
    assert.equal(second.sessionsDeleted, 0);
    assert.equal(second.rateLimitsDeleted, 0);
    assert.equal(second.deliveryLogsDeleted, 0);
  });
});

describe('Worker efficiency, caching, health, rate limits & batch CSV import', () => {
  const originalCaches = (globalThis as { caches?: unknown }).caches;
  let cache: MemoryCache;

  beforeEach(() => {
    cache = new MemoryCache();
    (globalThis as { caches?: unknown }).caches = { default: cache };
  });

  afterEach(() => {
    (globalThis as { caches?: unknown }).caches = originalCaches;
  });

  it('health endpoint reports DB readiness cleanly and degrades to 503 on DB error without leaking secrets', async () => {
    const { db } = createTestD1();
    const env = makeTestEnv(db);
    const okRes = await app.request(`${ORIGIN}/api/health`, {}, env);
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as Record<string, unknown>;
    assert.equal(okBody.ok, true);
    assert.equal(okBody.db, 'ok');
    assert.equal(typeof okBody.dbLatencyMs, 'number');
    assert.equal(okRes.headers.get('cache-control'), 'no-store');

    const brokenDb = {
      prepare: () => ({ first: async () => { throw new Error('secret internal connection string'); } }),
    } as unknown as D1Database;
    const errRes = await app.request(`${ORIGIN}/api/health`, {}, makeTestEnv(brokenDb));
    assert.equal(errRes.status, 503);
    const errText = await errRes.text();
    assert.equal(errText.includes('secret internal'), false);
    assert.deepEqual(JSON.parse(errText).db, 'error');
  });

  it('caches /api/updates and /podcast.xml at edge and skips session D1 queries on public routes', async () => {
    const { db, raw } = createTestD1();
    let prepareCalls = 0;
    const trackedDb = {
      prepare(sql: string) {
        prepareCalls++;
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
      exec: db.exec.bind(db),
    } as unknown as D1Database;
    const env = makeTestEnv(trackedDb);

    raw.exec(`
      INSERT INTO households (id, street_name, address_line, display_name) VALUES ('hh_adm', 'Oakridge Way', '118 Oakridge Way', 'Admin Home');
      INSERT INTO residents (id, household_id, full_name, email, role) VALUES ('res_adm', 'hh_adm', 'Admin User', 'admin@example.org', 'admin');
    `);

    const waitPromises: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waitPromises.push(p), passThroughOnException: () => {} } as ExecutionContext;

    // Even with a session-looking cookie, public /api/updates MUST skip resolveSessionResident (only 1 D1 query on miss, 0 on hit)
    const r1 = await app.request(
      `${ORIGIN}/api/updates`,
      { headers: { Cookie: `${SESSION_COOKIE}=deadbeef.deadbeef` } },
      env,
      ctx
    );
    await Promise.all(waitPromises);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-cache'), 'MISS');
    assert.equal(prepareCalls, 1);

    const r2 = await app.request(`${ORIGIN}/api/updates`, {}, env, ctx);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-cache'), 'HIT');
    assert.equal(prepareCalls, 1);

    // ETag conditional 304
    const etag = r2.headers.get('etag')!;
    const r3 = await app.request(`${ORIGIN}/api/updates`, { headers: { 'If-None-Match': etag } }, env, ctx);
    assert.equal(r3.status, 304);

    // Podcast XML caching
    const p1 = await app.request(`${ORIGIN}/podcast.xml`, {}, env, ctx);
    await Promise.all(waitPromises);
    assert.equal(p1.status, 200);
    assert.equal(p1.headers.get('x-cache'), 'MISS');
    const p2 = await app.request(`${ORIGIN}/podcast.xml`, {}, env, ctx);
    assert.equal(p2.headers.get('x-cache'), 'HIT');
  });

  it('throttles session last_seen_at writes to >1 hour intervals and batch-imports CSV rows', async () => {
    const { db, raw } = createTestD1();
    const env = makeTestEnv(db);
    raw.exec(`
      INSERT INTO households (id, street_name, address_line, display_name) VALUES ('hh_adm', 'Oakridge Way', '118 Oakridge Way', 'Admin Home');
      INSERT INTO residents (id, household_id, full_name, email, role) VALUES ('res_adm', 'hh_adm', 'Admin User', 'admin@example.org', 'admin');
    `);

    const req1 = await app.request(
      `${ORIGIN}/api/auth/request`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.org' }) },
      env
    );
    assert.equal(req1.status, 200);

    // Check rate limiting works atomically (5 requests per email window)
    for (let i = 0; i < 4; i++) {
      const r = await app.request(
        `${ORIGIN}/api/auth/request`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.org' }) },
        env
      );
      assert.equal(r.status, 200);
    }
    const limited = await app.request(
      `${ORIGIN}/api/auth/request`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.org' }) },
      env
    );
    assert.equal(limited.status, 429);

    // Insert a real signed session directly using crypto helpers to test last_seen_at throttling & batch CSV import
    const { randomHex, hmacSha256Hex, sha256Hex } = await import('../src/crypto.ts');
    const rawTok = randomHex(32);
    const sig = await hmacSha256Hex(env.SESSION_SECRET, rawTok);
    const tokHash = await sha256Hex(rawTok);
    const cookie = `${SESSION_COOKIE}=${rawTok}.${sig}`;

    raw.prepare(
      `INSERT INTO sessions (id, resident_id, token_hash, expires_at, last_seen_at) VALUES ('ses_adm', 'res_adm', ?, datetime('now', '+30 days'), '2026-12-16 00:00:00')`
    ).run(tokHash);

    const me1 = await app.request(`${ORIGIN}/api/auth/me`, { headers: { Cookie: cookie } }, env);
    assert.equal(me1.status, 200);
    const afterTouch = (raw.prepare(`SELECT last_seen_at FROM sessions WHERE id = 'ses_adm'`).get() as { last_seen_at: string }).last_seen_at;
    assert.notEqual(afterTouch, '2026-12-16 00:00:00');

    // Immediate subsequent call should NOT execute an UPDATE on sessions
    let updateSessionCalls = 0;
    const spyDb = {
      prepare(sql: string) {
        if (/UPDATE sessions SET last_seen_at/i.test(sql)) updateSessionCalls++;
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
      exec: db.exec.bind(db),
    } as unknown as D1Database;
    const me2 = await app.request(`${ORIGIN}/api/auth/me`, { headers: { Cookie: cookie } }, makeTestEnv(spyDb));
    assert.equal(me2.status, 200);
    assert.equal(updateSessionCalls, 0);

    // Batch import CSV with duplicate address (2 residents in same house) + new house
    const csv = [
      'Name,Email,Address,Phone,Committee',
      'Alice Smith,alice@example.org,140 Oakridge Way,937-555-0101,Social',
      'Bob Smith,bob@example.org,140 Oakridge Way,937-555-0102,',
      'Carol Jones,carol@example.org,420 Timberline Ln,937-555-0103,Beautification',
    ].join('\n');

    const impRes = await app.request(
      `${ORIGIN}/api/admin/directory/import`,
      { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ csv }) },
      env
    );
    assert.equal(impRes.status, 200);
    const impJson = (await impRes.json()) as { householdsUpserted: number; residentsUpserted: number; processed: number };
    assert.equal(impJson.processed, 3);
    assert.equal(impJson.householdsUpserted, 2);
    assert.equal(impJson.residentsUpserted, 3);

    // Publish an update and verify /api/updates cache invalidation
    const pubWait: Promise<unknown>[] = [];
    const pubCtx = { waitUntil: (p: Promise<unknown>) => pubWait.push(p), passThroughOnException: () => {} } as ExecutionContext;
    await app.request(`${ORIGIN}/api/updates`, {}, env, pubCtx);
    await Promise.all(pubWait);
    assert.ok(cache.store.has(`${ORIGIN}/api/updates`));

    const pubRes = await app.request(
      `${ORIGIN}/api/admin/updates`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Snow alert', category: 'urgent', bodyText: 'Lanes plowed at 6 AM.', sendNotifications: false }),
      },
      env,
      pubCtx
    );
    await Promise.all(pubWait);
    assert.equal(pubRes.status, 200);
    assert.equal(cache.store.has(`${ORIGIN}/api/updates`), false);

    const updRes = await app.request(`${ORIGIN}/api/updates`, {}, env);
    const updJson = (await updRes.json()) as { updates: Array<{ title: string }> };
    assert.equal(updJson.updates[0]?.title, 'Snow alert');

    // Verify batched notification dispatch filters presets and logs cleanly in D1 batch
    raw.exec(`
      INSERT OR REPLACE INTO notification_prefs (resident_id, preset, email_enabled, push_enabled, sms_enabled, unsubscribe_token)
      VALUES ('res_adm', 'essentials', 1, 0, 0, 'unsub_adm');
      UPDATE notification_prefs SET preset = 'everything' WHERE resident_id != 'res_adm';
    `);
    const emailed: string[] = [];
    const notifyEnv = makeTestEnv(db, {
      EMAIL: {
        send: async (msg: { to: string }) => {
          emailed.push(msg.to);
          return { messageId: 'ok' };
        },
      } as unknown as SendEmail,
    });
    const dispatchRes = await dispatchUpdateNotifications(notifyEnv, {
      id: 'upd_comm',
      slug: 'picnic',
      title: 'Summer Picnic',
      category: 'community',
      author_label: 'Social Committee',
      is_official: 0,
      ai_assisted: 0,
      audio_url: null,
      audio_duration: null,
      summary: 'Bring a dish!',
      body_paragraphs_json: JSON.stringify(['Bring a dish!']),
      published_at: '2026-12-16 12:00:00',
      published_by_resident_id: 'res_adm',
      notified_email_count: 0,
      notified_push_count: 0,
      notified_sms_count: 0,
    });
    assert.equal(dispatchRes.emailSent, 3);
    assert.equal(emailed.includes('admin@example.org'), false);
    const logCount = (raw.prepare(`SELECT COUNT(*) AS cnt FROM delivery_log WHERE update_id = 'upd_comm'`).get() as { cnt: number }).cnt;
    assert.equal(logCount, 3);
  });
});

describe('Single Cloudflare mail path (no third-party mail or SMS vendors)', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('never calls an outside mail or SMS API, even when legacy vendor secrets are still set', async () => {
    const { db } = createTestD1();
    const outbound: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      outbound.push(String(input instanceof Request ? input.url : input));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const legacy = {
      RESEND_API_KEY: 'legacy-resend-key',
      TWILIO_ACCOUNT_SID: 'AC_legacy',
      TWILIO_AUTH_TOKEN: 'legacy',
      TWILIO_FROM_NUMBER: '+15555550100',
    } as unknown as Partial<WorkerEnv>;

    const failing = makeTestEnv(db, {
      ...legacy,
      EMAIL: { send: async () => { throw new Error('destination address is not a verified address'); } } as unknown as SendEmail,
    });
    const failed = await sendEmail(failing, { to: 'a@example.org', subject: 's', text: 't', html: '<p>t</p>' });
    assert.equal(failed.status, 'failed');
    assert.match(failed.detail, /^Cloudflare Email: /);

    const unbound = makeTestEnv(db, { ...legacy, EMAIL: undefined as unknown as SendEmail });
    const simulated = await sendEmail(unbound, { to: 'a@example.org', subject: 's', text: 't', html: '<p>t</p>' });
    assert.equal(simulated.status, 'simulated');
    assert.deepEqual(outbound, []);

    const env = makeTestEnv(db, legacy);
    const health = (await (await app.request(`${ORIGIN}/api/health`, {}, env)).json()) as Record<string, unknown>;
    assert.equal('smsConfigured' in health, false);
    const cfg = (await (await app.request(`${ORIGIN}/api/notifications/config`, {}, env)).json()) as Record<string, unknown>;
    assert.equal('smsActive' in cfg, false);
  });
});

function seedNeighbors(raw: DatabaseSync) {
  raw.exec(`
    INSERT INTO households (id, street_name, address_line, display_name) VALUES ('hh_a', 'Oakridge Way', '101 Oakridge Way', 'A Home');
    INSERT INTO households (id, street_name, address_line, display_name) VALUES ('hh_b', 'Oakridge Way', '103 Oakridge Way', 'B Home');
    INSERT INTO residents (id, household_id, full_name, email, role) VALUES ('res_admin', 'hh_a', 'Ada Admin', 'admin@example.org', 'admin');
    INSERT INTO residents (id, household_id, full_name, email, role) VALUES ('res_board', 'hh_a', 'Bo Board', 'board.member@example.org', 'board');
    INSERT INTO residents (id, household_id, full_name, email) VALUES ('res_digest', 'hh_b', 'Dee Digest', 'digest@example.org');
    INSERT INTO residents (id, household_id, full_name, email) VALUES ('res_quiet', 'hh_b', 'Quinn Quiet', 'quiet@example.org');
    INSERT INTO residents (id, household_id, full_name, email, status) VALUES ('res_gone', 'hh_b', 'Gus Gone', 'gone@example.org', 'archived');
    INSERT INTO notification_prefs (resident_id, email_enabled, weekly_digest, unsubscribe_token) VALUES ('res_digest', 1, 1, 'unsub_digest');
    INSERT INTO notification_prefs (resident_id, email_enabled, weekly_digest, unsubscribe_token) VALUES ('res_quiet', 0, 1, 'unsub_quiet');
    INSERT INTO notification_prefs (resident_id, email_enabled, weekly_digest, unsubscribe_token) VALUES ('res_gone', 1, 1, 'unsub_gone');
  `);
}

function capturingEnv(db: D1Database, overrides: Partial<WorkerEnv> = {}) {
  const sent: Array<{ to: string; subject: string; text: string; headers?: Record<string, string> }> = [];
  const env = makeTestEnv(db, {
    EMAIL: {
      send: async (msg: { to: string; subject: string; text: string; headers?: Record<string, string> }) => {
        sent.push(msg);
        return { messageId: `m${sent.length}` };
      },
    } as unknown as SendEmail,
    ...overrides,
  });
  return { env, sent };
}

const EXTRAS_CONFIG: SiteConfig = {
  ...SITE_CONFIG,
  digest: { enabled: true },
  duesReminders: {
    enabled: true,
    label: 'Annual HOA dues',
    dueMonthDay: '01-01',
    daysBefore: [14, 3],
    sendHourLocal: 9,
    note: 'Mail a check to skip the card fee.',
  },
};

describe('Weekly digest', () => {
  it('emails only active opted-in residents once per week, with one-click unsubscribe, and skips quiet weeks', async () => {
    const { db, raw } = createTestD1();
    seedNeighbors(raw);
    const { env, sent } = capturingEnv(db);
    const now = new Date('2026-12-19T14:00:00Z');

    const quiet = await runWeeklyDigest(env, now, EXTRAS_CONFIG);
    assert.equal(quiet.skipped, 'no_updates');
    assert.equal(sent.length, 0);

    raw.exec(`
      INSERT INTO updates (id, slug, title, category, author_label, summary, body_paragraphs_json, published_at)
      VALUES ('u1', 'snow', 'Alley plowing Monday', 'urgent', 'Board', 'Plows run at 2 inches.', '[]', '2026-12-17 15:00:00');
      INSERT INTO updates (id, slug, title, category, author_label, summary, body_paragraphs_json, published_at)
      VALUES ('u_old', 'old', 'Old news', 'community', 'Neighbor', 'Last month.', '[]', '2026-11-01 15:00:00');
    `);
    const nextWeek = new Date('2026-12-26T14:00:00Z');
    raw.exec(`UPDATE updates SET published_at = '2026-12-24 15:00:00' WHERE id = 'u1'`);
    const out = await runWeeklyDigest(env, nextWeek, EXTRAS_CONFIG);
    assert.equal(out.skipped, null);
    assert.equal(out.updateCount, 1);
    assert.deepEqual(sent.map((m) => m.to), ['digest@example.org']);
    assert.match(sent[0].subject, /1 update$/);
    assert.match(sent[0].text, /Alley plowing Monday/);
    assert.equal(sent[0].text.includes('Old news'), false);
    assert.match(sent[0].text, /Annual HOA dues are due January 1, 2027/);
    assert.match(sent[0].headers?.['List-Unsubscribe'] || '', /unsub_digest/);

    const again = await runWeeklyDigest(env, nextWeek, EXTRAS_CONFIG);
    assert.equal(again.skipped, 'already_sent');
    assert.equal(sent.length, 1);

    const off = await runWeeklyDigest(env, new Date('2027-01-02T14:00:00Z'), { ...EXTRAS_CONFIG, digest: { enabled: false } });
    assert.equal(off.skipped, 'disabled');
  });

  it('saves the weekly digest preference through the prefs API and routes the Saturday cron to the digest', async () => {
    const { db, raw } = createTestD1();
    seedNeighbors(raw);
    const { randomHex, hmacSha256Hex, sha256Hex } = await import('../src/crypto.ts');
    const env = makeTestEnv(db);
    const token = randomHex(32);
    raw.exec(`INSERT INTO sessions (id, resident_id, token_hash, expires_at) VALUES ('ses_d', 'res_digest', '${await sha256Hex(token)}', datetime('now', '+1 day'))`);
    const cookie = `${SESSION_COOKIE}=${token}.${await hmacSha256Hex(env.SESSION_SECRET!, token)}`;
    const patch = await app.request(
      `${ORIGIN}/api/notifications/prefs`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: ORIGIN }, body: JSON.stringify({ weeklyDigest: false, smsPhone: '+13175550100' }) },
      env
    );
    assert.equal(patch.status, 200);
    const row = raw.prepare(`SELECT weekly_digest, sms_phone FROM notification_prefs WHERE resident_id = 'res_digest'`).get() as { weekly_digest: number; sms_phone: string };
    assert.equal(row.weekly_digest, 0);
    assert.equal(row.sms_phone, '');
    const got = (await (await app.request(`${ORIGIN}/api/notifications/prefs`, { headers: { Cookie: cookie } }, env)).json()) as Record<string, unknown>;
    assert.equal(got.weeklyDigest, false);

    const waits: Promise<unknown>[] = [];
    await workerEntry.scheduled!(
      { cron: DIGEST_CRON, scheduledTime: Date.now() } as ScheduledController,
      env,
      { waitUntil: (p: Promise<unknown>) => waits.push(p) } as unknown as ExecutionContext
    );
    await Promise.all(waits);
    assert.equal(waits.length, 1);
    const cleanupRows = (raw.prepare(`SELECT COUNT(*) AS c FROM digest_runs`).get() as { c: number }).c;
    assert.equal(cleanupRows, SITE_CONFIG.digest?.enabled ? 1 : 0);
  });
});

describe('Dues reminders (Workflow scheduling)', () => {
  it('runs both jobs from one cron on the Workers Free plan', () => {
    const saturday = Date.parse('2026-12-19T14:00:00Z');
    const friday = Date.parse('2026-12-18T14:00:00Z');
    assert.equal(COMBINED_CRON, '0 14 * * *');
    assert.equal(cronRunsDigest(COMBINED_CRON, saturday), true);
    assert.equal(cronRunsDigest(COMBINED_CRON, friday), false);
    assert.equal(cronRunsDaily(COMBINED_CRON), true);
    assert.equal(cronRunsDigest(DIGEST_CRON, friday), true);
    assert.equal(cronRunsDaily(DIGEST_CRON), false);
    assert.equal(cronRunsDigest(DAILY_CRON, saturday), false);
    assert.equal(cronRunsDaily(DAILY_CRON), true);
  });

  it('computes DST-aware local send times and the next recurring due date', () => {
    assert.equal(new Date(zonedTimeToUtcMs('2026-12-18', 9, 'America/Indiana/Indianapolis')).toISOString(), '2026-12-18T14:00:00.000Z');
    assert.equal(new Date(zonedTimeToUtcMs('2026-07-01', 9, 'America/Indiana/Indianapolis')).toISOString(), '2026-07-01T13:00:00.000Z');
    assert.equal(nextDueDate(new Date('2026-12-18T12:00:00Z'), '01-01', 'America/New_York'), '2027-01-01');
    assert.equal(nextDueDate(new Date('2027-01-01T12:00:00Z'), '01-01', 'America/New_York'), '2027-01-01');
    const plan = planDuesReminders('2027-01-01', [3, 14, 14, -1], 9, 'America/New_York');
    assert.deepEqual(plan.map((p) => p.daysBefore), [14, 3]);
    assert.equal(new Date(plan[0].sendAtMs).toISOString(), '2026-12-18T14:00:00.000Z');
  });

  it('starts exactly one Workflow per cycle from the daily cron and only inside the start window', async () => {
    const { db, raw } = createTestD1();
    const created: Array<{ id?: string; params?: unknown }> = [];
    const env = makeTestEnv(db, {
      DUES_WORKFLOW: { create: async (opts: { id?: string; params?: unknown }) => { created.push(opts); return { id: opts.id }; } } as unknown as WorkerEnv['DUES_WORKFLOW'],
    });
    const early = await maybeStartDuesCycle(env, new Date('2026-11-01T12:00:00Z'), EXTRAS_CONFIG);
    assert.equal(early.reason, 'not_yet');
    const first = await maybeStartDuesCycle(env, new Date('2026-12-16T12:00:00Z'), EXTRAS_CONFIG);
    assert.equal(first.started, true);
    assert.equal(first.cycleId, 'dues-2027-01-01');
    assert.deepEqual(created, [{ id: 'dues-2027-01-01', params: { cycleId: 'dues-2027-01-01', dueDate: '2027-01-01' } }]);
    const second = await maybeStartDuesCycle(env, new Date('2026-12-17T12:00:00Z'), EXTRAS_CONFIG);
    assert.equal(second.reason, 'already_started');
    assert.equal(created.length, 1);

    const failing = makeTestEnv(db, {
      DUES_WORKFLOW: { create: async () => { throw new Error('network blip'); } } as unknown as WorkerEnv['DUES_WORKFLOW'],
    });
    raw.exec(`DELETE FROM dues_cycles`);
    await assert.rejects(() => maybeStartDuesCycle(failing, new Date('2026-12-17T12:00:00Z'), EXTRAS_CONFIG), /network blip/);
    assert.equal((raw.prepare(`SELECT COUNT(*) AS c FROM dues_cycles`).get() as { c: number }).c, 0, 'claim released for retry');
    assert.equal(DAILY_CRON, '17 3 * * *');
  });

  it('sends each active, email-enabled resident one reminder per round, even when a step is retried', async () => {
    const { db, raw } = createTestD1();
    seedNeighbors(raw);
    const { env, sent } = capturingEnv(db);
    const r1 = await sendDuesReminderRound(env, 'dues-2027-01-01', '2027-01-01', 14, EXTRAS_CONFIG);
    assert.equal(r1.sent, 3);
    assert.deepEqual(sent.map((m) => m.to).sort(), ['admin@example.org', 'board.member@example.org', 'digest@example.org']);
    assert.match(sent[0].subject, /Annual HOA dues due January 1, 2027/);
    assert.match(sent[0].text, /in 14 days/);
    assert.match(sent[0].text, /doesn't know your balance/);
    assert.match(sent[0].text, new RegExp(SITE_CONFIG.officialPortal.accountUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(sent.every((m) => /^<.+\/api\/notifications\/unsubscribe\?token=/.test(m.headers?.['List-Unsubscribe'] || '')));

    const retry = await sendDuesReminderRound(env, 'dues-2027-01-01', '2027-01-01', 14, EXTRAS_CONFIG);
    assert.equal(retry.sent, 0);
    assert.equal(retry.alreadySent, 3);
    assert.equal(sent.length, 3);
  });

  it('exports the Workflow class, which sleeps until each reminder and skips ones already past', async () => {
    const mod = await import('../src/index.ts');
    assert.equal(typeof mod.DuesReminderWorkflow, 'function');
    const { db, raw } = createTestD1();
    seedNeighbors(raw);
    const { env } = capturingEnv(db);
    const wf = new mod.DuesReminderWorkflow({} as ExecutionContext, env);
    const calls: string[] = [];
    const fakeNow = Date.parse('2026-12-25T12:00:00Z'); // after the 14-day reminder, before the 3-day one
    const step = {
      do: async (name: string, a: unknown, b?: unknown) => {
        calls.push(`do:${name}`);
        const fn = (typeof a === 'function' ? a : b) as () => Promise<unknown>;
        return name.startsWith('check') ? fakeNow : fn();
      },
      sleepUntil: async (name: string) => { calls.push(`sleep:${name}`); },
    };
    if (!SITE_CONFIG.duesReminders?.enabled) return;
    const out = (await wf.run({ payload: { cycleId: 'dues-2027-01-01', dueDate: '2027-01-01' } } as never, step as never)) as { rounds: Array<{ daysBefore: number; skipped?: string }> };
    const plan = planDuesReminders('2027-01-01', SITE_CONFIG.duesReminders.daysBefore, SITE_CONFIG.duesReminders.sendHourLocal, SITE_CONFIG.timezone);
    const expectedSkips = plan.filter((p) => fakeNow > p.sendAtMs + 12 * 3600 * 1000).map((p) => p.daysBefore);
    assert.deepEqual(out.rounds.filter((r) => r.skipped).map((r) => r.daysBefore), expectedSkips);
    assert.ok(calls.some((c) => c.startsWith('sleep:')));
  });
});

class FakeInbound implements InboundEmail {
  rejected: string | null = null;
  forwardedTo: string[] = [];
  forwardHeaders: Headers[] = [];
  from: string;
  to: string;
  headers: Headers;
  rawSize: number;
  unverified: string[];
  constructor(from: string, to: string, headers: Headers, rawSize: number, unverified: string[] = []) {
    this.from = from;
    this.to = to;
    this.headers = headers;
    this.rawSize = rawSize;
    this.unverified = unverified;
  }
  setReject(reason: string) {
    this.rejected = reason;
  }
  async forward(rcpt: string, headers?: Headers) {
    if (this.unverified.includes(rcpt)) throw new Error('destination address not verified');
    this.forwardedTo.push(rcpt);
    if (headers) this.forwardHeaders.push(headers);
    return { messageId: 'f' };
  }
}

describe('board@ inbox via Email Routing', () => {
  it('forwards to the live board roster, tells unverified members, refuses loops, strangers and floods, and logs no addresses', async () => {
    const { db, raw } = createTestD1();
    seedNeighbors(raw);
    const { env, sent } = capturingEnv(db, { BOARD_INBOX_ADDRESS: 'board@oakridgecommons.example.org' });
    const subj = new Headers({ subject: 'Fence question' });

    const ok = new FakeInbound('neighbor@elsewhere.example', 'Board@OakridgeCommons.example.org', subj, 2048, ['board.member@example.org']);
    const out = await handleBoardInboxEmail(ok, env);
    assert.equal(out.outcome, 'partial');
    assert.deepEqual(ok.forwardedTo, ['admin@example.org']);
    assert.equal(ok.forwardHeaders[0].get(BOARD_INBOX_HEADER), '1');
    assert.equal(ok.rejected, null);
    assert.deepEqual(sent.map((m) => m.to), ['board.member@example.org']);
    assert.match(sent[0].text, /verified in Email Routing/);

    // Offboarding a board member changes who gets mail with no forwarding list to edit
    raw.exec(`UPDATE residents SET role = 'resident' WHERE id = 'res_board'`);
    const after = new FakeInbound('neighbor@elsewhere.example', 'board@oakridgecommons.example.org', subj, 100);
    await handleBoardInboxEmail(after, env);
    assert.deepEqual(after.forwardedTo, ['admin@example.org']);

    const loop = new FakeInbound('x@elsewhere.example', 'board@oakridgecommons.example.org', new Headers({ [BOARD_INBOX_HEADER]: '1' }), 10);
    assert.equal((await handleBoardInboxEmail(loop, env)).reason, 'loop');
    assert.ok(loop.rejected);

    const other = new FakeInbound('x@elsewhere.example', 'treasurer@oakridgecommons.example.org', subj, 10);
    assert.equal((await handleBoardInboxEmail(other, env)).reason, 'unknown_address');

    const huge = new FakeInbound('x@elsewhere.example', 'board@oakridgecommons.example.org', subj, 20 * 1024 * 1024);
    assert.equal((await handleBoardInboxEmail(huge, env)).reason, 'too_large');

    let last;
    for (let i = 0; i < 11; i++) {
      last = await handleBoardInboxEmail(new FakeInbound('spammer@elsewhere.example', 'board@oakridgecommons.example.org', subj, 10), env);
    }
    assert.equal(last?.reason, 'rate_limited');

    const disabled = new FakeInbound('x@elsewhere.example', 'board@oakridgecommons.example.org', subj, 10);
    assert.equal((await handleBoardInboxEmail(disabled, makeTestEnv(db, { BOARD_INBOX_ADDRESS: '' }))).reason, 'inbox_disabled');

    const logText = JSON.stringify(raw.prepare(`SELECT * FROM board_inbox_log`).all());
    assert.equal(logText.includes('elsewhere.example'), false, 'sender addresses are stored only as keyed hashes');
  });

  it('bounces instead of dropping mail when no board member can receive it', async () => {
    const { db, raw } = createTestD1();
    seedNeighbors(raw);
    const { env } = capturingEnv(db, { BOARD_INBOX_ADDRESS: 'board@oakridgecommons.example.org' });
    const msg = new FakeInbound('n@elsewhere.example', 'board@oakridgecommons.example.org', new Headers(), 10, ['admin@example.org', 'board.member@example.org']);
    const out = await handleBoardInboxEmail(msg, env);
    assert.equal(out.outcome, 'rejected');
    assert.ok(msg.rejected);
  });
});

describe('Telemetry edge caching & graceful degradation', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('serves partial telemetry when AQI/NWS fail and degrades to stale cache when forecast goes down', async () => {
    const cache = new MemoryCache();

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('api.open-meteo.com')) {
        return new Response(
          JSON.stringify({
            current: {
              time: '2026-12-16T22:00',
              temperature_2m: 34.4,
              apparent_temperature: 27.1,
              wind_speed_10m: 8.2,
              wind_direction_10m: 180,
              weather_code: 2,
            },
            hourly: { time: ['2026-12-16T22:00'], soil_temperature_6cm: [35.1] },
            daily: {
              temperature_2m_min: [24.0, 26.0],
              temperature_2m_max: [40.0, 42.0],
              sunrise: ['2026-12-16T07:55', '2026-12-17T07:55'],
              sunset: ['2026-12-16T17:20', '2026-12-17T17:20'],
              snowfall_sum: [0, 0],
              precipitation_sum: [0, 0.1],
              uv_index_max: [2.1, 2.2],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Upstream error', { status: 503 });
    }) as typeof fetch;

    const r1 = await handleTelemetryRequest(`${ORIGIN}/api/telemetry`, cache as unknown as Cache);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-telemetry-cache'), 'MISS');
    const d1 = (await r1.json()) as { ok: boolean; partial: boolean; tempF: number; aqi: null };
    assert.equal(d1.ok, true);
    assert.equal(d1.partial, true);
    assert.equal(d1.tempF, 34);
    assert.equal(d1.aqi, null);

    // Agent Markdown must read the same field names the telemetry endpoint emits
    const md = renderFullMarkdown(buildKnowledgeBaseFromConfig(SITE_CONFIG), ORIGIN, [], d1 as unknown as LiveTelemetrySummary);
    assert.match(md, /Trail wind: /);

    // Hit primary cache
    const r2 = await handleTelemetryRequest(`${ORIGIN}/api/telemetry`, cache as unknown as Cache);
    assert.equal(r2.headers.get('x-telemetry-cache'), 'HIT');

    // Expire primary cache, simulate full upstream outage -> must serve STALE backup
    cache.store.delete(`${ORIGIN}/api/telemetry`);
    globalThis.fetch = (async () => new Response('Down', { status: 503 })) as typeof fetch;

    const r3 = await handleTelemetryRequest(`${ORIGIN}/api/telemetry`, cache as unknown as Cache);
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-telemetry-cache'), 'STALE');
    const d3 = (await r3.json()) as { ok: boolean; stale: boolean; tempF: number };
    assert.equal(d3.ok, true);
    assert.equal(d3.stale, true);
    assert.equal(d3.tempF, 34);
  });
});

describe('AI agent public surface (llms.txt, Markdown negotiation, Well-Known, read-only MCP)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('serves llms.txt, Accept: text/markdown, Well-Known manifests, and read-only MCP with zero resident PII and noindex intact', async () => {
    const { db, raw } = createTestD1();
    const secretEmail = 'private-neighbor-secret@example.org';
    const secretPhone = '+13175559876';
    raw.exec(`
      INSERT INTO households (id, street_number, street_name, address_line, display_name, show_in_directory, show_on_map, show_email, show_phone)
      VALUES ('hh_priv', '999', 'Secret Ln', '999 Secret Ln', 'Secret Private Family', 1, 1, 1, 1);
      INSERT INTO residents (id, household_id, full_name, email, phone, role)
      VALUES ('res_priv', 'hh_priv', 'Secret Neighbor', '${secretEmail}', '${secretPhone}', 'resident');
    `);

    globalThis.fetch = (async () => new Response('Upstream error', { status: 503 })) as typeof fetch;
    const env = makeTestEnv(db, {
      ASSETS: {
        fetch: async () => new Response('<!DOCTYPE html><html><body>HTML</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      } as unknown as Fetcher,
    });

    // 1. /llms.txt + Content-Signal + noindex
    const llms = await app.request(`${ORIGIN}/llms.txt`, {}, env);
    assert.equal(llms.status, 200);
    assert.match(llms.headers.get('content-type') || '', /text\/markdown/i);
    assert.equal(llms.headers.get('content-signal'), 'search=no, ai-train=no, ai-input=yes');
    assert.equal(llms.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.ok(Number(llms.headers.get('x-markdown-tokens')) > 10);
    const llmsText = await llms.text();
    assert.match(llmsText, /\/mcp/);
    assert.equal(llmsText.includes(secretEmail), false);
    assert.equal(llmsText.includes(secretPhone), false);

    // 2. Accept: text/markdown on / returns Markdown, while text/html returns HTML with Link discovery header
    const mdHome = await app.request(`${ORIGIN}/`, { headers: { Accept: 'text/markdown' } }, env);
    assert.equal(mdHome.status, 200);
    assert.match(mdHome.headers.get('content-type') || '', /text\/markdown/i);
    assert.equal(mdHome.headers.get('vary'), 'Accept');
    assert.equal(mdHome.headers.get('x-robots-tag'), 'noindex, nofollow');
    const mdBody = await mdHome.text();
    assert.match(mdBody, /Frequently asked questions/i);
    assert.equal(mdBody.includes(secretEmail), false);
    assert.equal(mdBody.includes('Secret Private Family'), false);

    const htmlHome = await app.request(`${ORIGIN}/`, { headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } }, env);
    assert.equal(htmlHome.status, 200);
    assert.match(htmlHome.headers.get('content-type') || '', /text\/html/i);
    assert.equal(htmlHome.headers.get('vary'), 'Accept');
    assert.match(htmlHome.headers.get('link') || '', /rel="mcp-server-card"/);
    assert.match(htmlHome.headers.get('link') || '', /rel="api-catalog"/);

    // 3. Well-known discovery manifests + Agent Skill
    const cardRes = await app.request(`${ORIGIN}/.well-known/mcp/server-card.json`, {}, env);
    assert.equal(cardRes.status, 200);
    const card = (await cardRes.json()) as { transport: { endpoint: string }; authentication: { required: boolean }; privacy: { residentDirectoryExposed: boolean } };
    assert.equal(card.transport.endpoint, `${ORIGIN}/mcp`);
    assert.equal(card.authentication.required, false);
    assert.equal(card.privacy.residentDirectoryExposed, false);

    const catRes = await app.request(`${ORIGIN}/.well-known/api-catalog`, {}, env);
    assert.equal(catRes.status, 200);
    assert.match(catRes.headers.get('content-type') || '', /application\/linkset\+json/i);

    const skillIdxRes = await app.request(`${ORIGIN}/.well-known/agent-skills/index.json`, {}, env);
    assert.equal(skillIdxRes.status, 200);
    const skillMdRes = await app.request(`${ORIGIN}/agent-skills/neighborhood-assistant/SKILL.md`, {}, env);
    assert.equal(skillMdRes.status, 200);

    // 4. Stateless read-only MCP server: initialize, tools/list, tools/call, resources/read
    const mcpPost = (payload: unknown) =>
      app.request(
        `${ORIGIN}/mcp`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        env
      );

    const initRes = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    assert.equal(initJson.result.protocolVersion, '2025-06-18');

    const toolsRes = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const toolsJson = (await toolsRes.json()) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
    assert.equal(toolsJson.result.tools.length, 6);
    assert.ok(toolsJson.result.tools.every((t) => t.annotations.readOnlyHint === true));

    const faqCall = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_faq', arguments: { query: 'dues' } } });
    assert.equal(faqCall.status, 200);
    const faqText = await faqCall.text();
    assert.match(faqText, /residentDirectoryExposed/);
    assert.equal(faqText.includes(secretEmail), false);
    assert.equal(faqText.includes(secretPhone), false);

    const resRead = await mcpPost({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: `neighborhood://${SITE_CONFIG.slug}/contacts` } });
    assert.equal(resRead.status, 200);
    const resText = await resRead.text();
    assert.equal(resText.includes(secretEmail), false);
  });
});
