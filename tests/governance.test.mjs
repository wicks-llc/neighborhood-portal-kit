import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_getMiniflareWorkerOptions } from 'wrangler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let mf;
let db;
let bundledWorker;
let siteConfig;
let ORIGIN;
let SESSION_COOKIE;

async function applyMigrations(d1) {
  const migDir = path.join(ROOT, 'migrations');
  const files = (await fs.readdir(migDir)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = await fs.readFile(path.join(migDir, file), 'utf8');
    const statements = [];
    let current = '';
    let inTrigger = false;
    for (const rawLine of sql.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('--')) continue;
      current += rawLine + '\n';
      if (/^CREATE\s+TRIGGER/i.test(trimmed)) inTrigger = true;
      if (inTrigger) {
        if (/^END;$/i.test(trimmed)) {
          statements.push(current.trim());
          current = '';
          inTrigger = false;
        }
      } else if (trimmed.endsWith(';')) {
        statements.push(current.trim());
        current = '';
      }
    }
    if (current.trim()) statements.push(current.trim());
    for (const stmt of statements) {
      await d1.prepare(stmt).run();
    }
  }
}

async function seedResident({
  id,
  householdId,
  fullName,
  email,
  phone = '+19375550100',
  role = 'resident',
  status = 'active',
  addressLine,
  streetName = 'Oakridge Way',
  streetNumber = '118',
  showInDirectory = 1,
  showOnMap = 1,
  showEmail = 1,
  showPhone = 0,
}) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO households
       (id, street_number, street_name, address_line, lat, lng, display_name,
        show_in_directory, show_on_map, show_email, show_phone, status, source)
       VALUES (?, ?, ?, ?, 39.7445, -83.8058, ?, ?, ?, ?, ?, 'active', 'manual')`
    )
    .bind(householdId, streetNumber, streetName, addressLine, fullName, showInDirectory, showOnMap, showEmail, showPhone)
    .run();

  await db
    .prepare(
      `INSERT INTO residents (id, household_id, full_name, email, phone, show_email, show_phone, role, status, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`
    )
    .bind(id, householdId, fullName, email.toLowerCase(), phone, showEmail, showPhone, role, status)
    .run();
}

const TEST_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';

async function createSignedCookieForEmail(email) {
  const code = '424242';
  const normalized = email.trim().toLowerCase();
  const encoder = new TextEncoder();
  // Mirror the Worker's keyed OTP hash: HMAC-SHA256(SESSION_SECRET, "otp:<email>:<code>")
  const hmacKey = await crypto.subtle.importKey('raw', encoder.encode(TEST_SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const codeDigest = await crypto.subtle.sign('HMAC', hmacKey, encoder.encode(`otp:${normalized}:${code}`));
  const codeHash = Array.from(new Uint8Array(codeDigest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  const linkDigest = await crypto.subtle.digest('SHA-256', encoder.encode(`link_${normalized}_${Math.random()}`));
  const linkHash = Array.from(new Uint8Array(linkDigest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  const id = `tok_${Math.random().toString(16).slice(2, 14)}`;

  await db
    .prepare(
      `INSERT INTO auth_tokens (id, email, code_hash, link_token_hash, expires_at, attempts)
       VALUES (?, ?, ?, ?, datetime('now', '+15 minutes'), 0)`
    )
    .bind(id, normalized, codeHash, linkHash)
    .run();

  const res = await mf.dispatchFetch(`${ORIGIN}/api/auth/verify-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: ORIGIN,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ email: normalized, code }),
  });
  assert.equal(res.status, 200, `Expected 200 signing in ${normalized}, got ${res.status}`);
  const setCookie = res.headers.get('set-cookie') || '';
  const escaped = SESSION_COOKIE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = setCookie.match(new RegExp(`(${escaped}=[^;]+)`));
  assert.ok(match, 'Session cookie must be returned');
  return match[1];
}

async function api(pathName, { method = 'GET', cookie, body, headers = {} } = {}) {
  const reqHeaders = {
    Origin: ORIGIN,
    'Sec-Fetch-Site': 'same-origin',
    ...headers,
  };
  if (cookie) reqHeaders.Cookie = cookie;
  if (body !== undefined && !reqHeaders['Content-Type']) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  const res = await mf.dispatchFetch(`${ORIGIN}${pathName}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, headers: res.headers, data };
}

before(async () => {
  siteConfig = JSON.parse(await fs.readFile(path.join(ROOT, 'site.config.json'), 'utf8'));
  ORIGIN = siteConfig.origin;
  const prefix = siteConfig.cookiePrefix || siteConfig.slug.replace(/[^a-z0-9]/gi, '_');
  SESSION_COOKIE = `__Host-${prefix}_session`;

  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/index.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['browser', 'module', 'main'],
    external: ['cloudflare:*'],
  });
  bundledWorker = built.outputFiles[0].text;

  const { workerOptions } = unstable_getMiniflareWorkerOptions(path.join(ROOT, 'wrangler.example.jsonc'));
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundledWorker,
      compatibilityDate: workerOptions.compatibilityDate,
      compatibilityFlags: workerOptions.compatibilityFlags,
      d1Databases: { DB: 'test-portal-db' },
      assets: workerOptions.assets,
      bindings: {
        ...workerOptions.bindings,
        SESSION_SECRET: TEST_SESSION_SECRET,
      },
    })
  );

  db = await mf.getD1Database('DB');
  await applyMigrations(db);
});

after(async () => {
  if (mf) await mf.dispose();
});

test('1. Immutable admin_audit_log blocks UPDATE and DELETE at the SQLite trigger layer', async () => {
  await db
    .prepare(
      `INSERT INTO admin_audit_log (id, actor_email, actor_role, action, target_type, target_id, reason)
       VALUES ('aud_immut_1', 'seed@example.org', 'admin', 'role.changed', 'resident', 'res_1', 'Bootstrap test')`
    )
    .run();

  await assert.rejects(
    async () => {
      await db.prepare(`UPDATE admin_audit_log SET reason = 'tampered' WHERE id = 'aud_immut_1'`).run();
    },
    /immutable/i
  );

  await assert.rejects(
    async () => {
      await db.prepare(`DELETE FROM admin_audit_log WHERE id = 'aud_immut_1'`).run();
    },
    /immutable/i
  );
});

test('2. Privacy, CSRF, security headers, and public audio/RSS regressions stay intact', async () => {
  const health = await api('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(health.headers.get('content-security-policy') || '', /default-src 'self'/);

  // Directory strictly 401 when signed out
  const unauthDir = await api('/api/directory');
  assert.equal(unauthDir.status, 401);

  // Admin endpoints strictly 403 when signed out
  const unauthAdm = await api('/api/admin/overview');
  assert.equal(unauthAdm.status, 403);

  // Cross-origin CSRF blocked
  const csrfRes = await api('/api/auth/request', {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    body: { email: 'nobody@example.org' },
  });
  assert.equal(csrfRes.status, 403);

  // Neutral login message prevents email enumeration
  const enumRes = await api('/api/auth/request', {
    method: 'POST',
    body: { email: 'not-in-db@example.org' },
  });
  assert.equal(enumRes.status, 200);
  assert.ok(enumRes.data.message.includes(siteConfig.shortName));

  // Audio HTTP 206 byte-range streaming & podcast RSS
  const audioPath = siteConfig.podcast.baselineEpisode.audioUrl;
  const audioRes = await mf.dispatchFetch(`${ORIGIN}${audioPath}`, {
    headers: { Range: 'bytes=0-1023' },
  });
  assert.equal(audioRes.status, 206);
  assert.match(audioRes.headers.get('content-range') || '', /^bytes 0-1023\/\d+$/);

  const rssRes = await mf.dispatchFetch(`${ORIGIN}/podcast.xml`);
  assert.equal(rssRes.status, 200);
  const rssText = await rssRes.text();
  assert.ok(rssText.includes(`<enclosure url="${ORIGIN}${audioPath}"`));
});

test('3. RBAC separation, board handoff, last-admin guard, and instant session revocation', async () => {
  await seedResident({
    id: 'res_admin_1',
    householdId: 'hh_admin_1',
    fullName: 'Alice Admin',
    email: 'alice@example.org',
    role: 'admin',
    addressLine: '110 Oakridge Way',
    streetName: 'Oakridge Way',
    streetNumber: '110',
  });
  await seedResident({
    id: 'res_board_1',
    householdId: 'hh_board_1',
    fullName: 'Bob Board',
    email: 'bob@example.org',
    role: 'board',
    addressLine: '114 Oakridge Way',
    streetName: 'Oakridge Way',
    streetNumber: '114',
  });
  await seedResident({
    id: 'res_norm_1',
    householdId: 'hh_norm_1',
    fullName: 'Cara Neighbor',
    email: 'cara@example.org',
    role: 'resident',
    addressLine: '118 Oakridge Way',
    streetName: 'Oakridge Way',
    streetNumber: '118',
  });

  const adminCookie = await createSignedCookieForEmail('alice@example.org');
  const boardCookie = await createSignedCookieForEmail('bob@example.org');
  const resCookie1 = await createSignedCookieForEmail('cara@example.org');
  const resCookie2 = await createSignedCookieForEmail('cara@example.org');

  // Resident blocked from admin routes
  assert.equal((await api('/api/admin/overview', { cookie: resCookie1 })).status, 403);
  assert.equal((await api('/api/admin/residents', { cookie: resCookie1 })).status, 403);

  // Board CAN view overview, roster, audit logs, and publish updates
  const boardOverview = await api('/api/admin/overview', { cookie: boardCookie });
  assert.equal(boardOverview.status, 200);
  assert.equal(boardOverview.data.currentRole, 'board');

  const boardPub = await api('/api/admin/updates', {
    method: 'POST',
    cookie: boardCookie,
    body: {
      title: 'Spring mulch delivery notice',
      category: 'seasonal',
      authorLabel: 'Bob Board',
      isOfficial: true,
      aiAssisted: false,
      sendNotifications: false,
      bodyText: 'Mulch arrives Friday morning along Oakridge Way.',
    },
  });
  assert.equal(boardPub.status, 200);

  // Board CANNOT escalate roles, revoke sessions, offboard, or apply privacy overrides
  const escAttempt = await api('/api/admin/residents/res_board_1/role', {
    method: 'PATCH',
    cookie: boardCookie,
    body: { role: 'admin', reason: 'Self promotion test' },
  });
  assert.equal(escAttempt.status, 403);
  assert.equal(
    (await api('/api/admin/residents/res_norm_1/offboard', {
      method: 'POST',
      cookie: boardCookie,
      body: { reason: 'Unauthorized attempt' },
    })).status,
    403
  );

  // Last-admin guard: Alice is the ONLY active admin, so she cannot demote or offboard herself
  const lastDemote = await api('/api/admin/residents/res_admin_1/role', {
    method: 'PATCH',
    cookie: adminCookie,
    body: { role: 'board', reason: 'Try leaving no admin' },
  });
  assert.equal(lastDemote.status, 409);
  assert.match(lastDemote.data.error, /last active admin/i);

  const lastOffboard = await api('/api/admin/residents/res_admin_1/offboard', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: 'Try offboarding last admin' },
  });
  assert.equal(lastOffboard.status, 409);

  // Board handoff step 1: Alice promotes Bob to admin
  const promoteBob = await api('/api/admin/residents/res_board_1/role', {
    method: 'PATCH',
    cookie: adminCookie,
    body: { role: 'admin', reason: 'Annual board transition handoff' },
  });
  assert.equal(promoteBob.status, 200);
  assert.equal(promoteBob.data.toRole, 'admin');

  // Board handoff step 2: Now Alice can safely step down to resident (and her session revokes immediately)
  const stepDown = await api('/api/admin/residents/res_admin_1/role', {
    method: 'PATCH',
    cookie: adminCookie,
    body: { role: 'resident', reason: 'Board term ended' },
  });
  assert.equal(stepDown.status, 200);
  assert.equal(stepDown.data.selfDemoted, true);
  assert.ok(stepDown.data.sessionsRevoked >= 1);

  // Alice's old cookie is immediately revoked
  const aliceAfter = await api('/api/auth/me', { cookie: adminCookie });
  assert.equal(aliceAfter.data.authenticated, false);
  assert.equal((await api('/api/admin/overview', { cookie: adminCookie })).status, 403);

  // Bob (now the sole active admin) revokes all of Cara's 2 active sessions
  const revokeCara = await api('/api/admin/residents/res_norm_1/revoke-sessions', {
    method: 'POST',
    cookie: boardCookie,
    body: { reason: 'Lost tablet safety precaution' },
  });
  assert.equal(revokeCara.status, 200);
  assert.equal(revokeCara.data.sessionsRevoked, 2);
  assert.equal((await api('/api/directory', { cookie: resCookie1 })).status, 401);
  assert.equal((await api('/api/directory', { cookie: resCookie2 })).status, 401);

  // Cara signs back in twice and tests self-service logout-all
  const caraA = await createSignedCookieForEmail('cara@example.org');
  const caraB = await createSignedCookieForEmail('cara@example.org');
  const logoutAll = await api('/api/auth/logout-all', { method: 'POST', cookie: caraA });
  assert.equal(logoutAll.status, 200);
  assert.equal(logoutAll.data.revokedCount, 2);
  assert.equal((await api('/api/directory', { cookie: caraB })).status, 401);
});

test('4. Resident offboarding preserves update attribution, blocks login, hides household, and supports restore', async () => {
  await seedResident({
    id: 'res_depart_1',
    householdId: 'hh_depart_1',
    fullName: 'Dan Departing',
    email: 'dan@example.org',
    role: 'board',
    addressLine: '420 Timberline Ln',
    streetName: 'Timberline Ln',
    streetNumber: '420',
  });

  const adminCookie = await createSignedCookieForEmail('bob@example.org');
  const danCookie = await createSignedCookieForEmail('dan@example.org');

  // Dan publishes an update while on the board
  const pubRes = await api('/api/admin/updates', {
    method: 'POST',
    cookie: danCookie,
    body: {
      title: 'Basin inspection complete',
      category: 'community',
      authorLabel: 'Dan Departing',
      isOfficial: false,
      aiAssisted: false,
      sendNotifications: false,
      bodyText: 'Pump inspected and running smoothly.',
    },
  });
  assert.equal(pubRes.status, 200);

  // Add push subscription for Dan to verify cleanup on offboard
  await db
    .prepare(
      `INSERT INTO push_subscriptions (id, resident_id, endpoint, p256dh, auth)
       VALUES ('psh_dan_1', 'res_depart_1', 'https://fcm.googleapis.com/fcm/send/dan-test', 'p256dh', 'auth')`
    )
    .run();

  const previewBefore = await api('/api/admin/updates/preview', {
    method: 'POST',
    cookie: adminCookie,
    body: { category: 'urgent' },
  });
  assert.equal(previewBefore.data.matchedResidents, 4);

  // Offboard Dan
  const offRes = await api('/api/admin/residents/res_depart_1/offboard', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: 'Sold 420 Timberline Ln and moved out' },
  });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.data.householdArchived, true);
  assert.ok(offRes.data.sessionsRevoked >= 1);

  // Dan's session is dead and cannot request new OTP
  assert.equal((await api('/api/directory', { cookie: danCookie })).status, 401);
  await api('/api/auth/request', { method: 'POST', body: { email: 'dan@example.org' } });
  const tokCount = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM auth_tokens WHERE email = 'dan@example.org'`)
    .first('cnt');
  assert.equal(tokCount, 0);

  // Push subscriptions & notification channels disabled
  const pushCnt = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE resident_id = 'res_depart_1'`)
    .first('cnt');
  assert.equal(pushCnt, 0);
  const prefsRow = await db
    .prepare(`SELECT email_enabled, push_enabled, sms_enabled FROM notification_prefs WHERE resident_id = 'res_depart_1'`)
    .first();
  assert.equal(prefsRow.email_enabled, 0);

  // Excluded from directory and recipient count preview
  const dirAfter = await api('/api/directory', { cookie: adminCookie });
  assert.equal(
    dirAfter.data.households.some((h) => h.id === 'hh_depart_1'),
    false,
    'Archived household must not appear in directory'
  );
  const previewAfter = await api('/api/admin/updates/preview', {
    method: 'POST',
    cookie: adminCookie,
    body: { category: 'urgent' },
  });
  assert.equal(previewAfter.data.matchedResidents, 3);

  // Historical update attribution is preserved intact
  const updatesFeed = await api('/api/updates');
  const dansUpdate = updatesFeed.data.updates.find((u) => u.id === pubRes.data.id);
  assert.ok(dansUpdate);
  assert.equal(dansUpdate.authorLabel, 'Dan Departing');

  // Restore Dan: reactivated as 'resident', household active but stays hidden until opt-in
  const restoreRes = await api('/api/admin/residents/res_depart_1/restore', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: 'Moved back to neighborhood' },
  });
  assert.equal(restoreRes.status, 200);
  const danRow = await db.prepare(`SELECT status, role FROM residents WHERE id = 'res_depart_1'`).first();
  assert.equal(danRow.status, 'active');
  assert.equal(danRow.role, 'resident');
  const hhRow = await db.prepare(`SELECT status, show_in_directory FROM households WHERE id = 'hh_depart_1'`).first();
  assert.equal(hhRow.status, 'active');
  assert.equal(hhRow.show_in_directory, 0);
});

test('5. Privacy consent boundaries and logged privacy overrides', async () => {
  const adminCookie = await createSignedCookieForEmail('bob@example.org');
  const caraCookie = await createSignedCookieForEmail('cara@example.org');

  // Cara opts in and records privacy consent
  const selfSave = await api('/api/directory/me', {
    method: 'PATCH',
    cookie: caraCookie,
    body: {
      bioNote: 'Happy to share extra tomato seedlings',
      showInDirectory: true,
      showOnMap: true,
      showEmail: true,
      showPhone: false,
    },
  });
  assert.equal(selfSave.status, 200);

  const meAfter = await api('/api/auth/me', { cookie: caraCookie });
  assert.ok(meAfter.data.household.privacyConsentedAt);

  // Admin CANNOT force-enable showPhone = true on Cara's household
  const forceEnable = await api('/api/admin/households/hh_norm_1/privacy', {
    method: 'PATCH',
    cookie: adminCookie,
    body: { showPhone: true, reason: 'Admin trying to force expose phone' },
  });
  assert.equal(forceEnable.status, 403);
  assert.match(forceEnable.data.error, /consent boundary/i);

  // Admin CAN suppress visibility and lock household with a logged reason
  const suppress = await api('/api/admin/households/hh_norm_1/privacy', {
    method: 'PATCH',
    cookie: adminCookie,
    body: {
      showInDirectory: false,
      showOnMap: false,
      privacyLocked: true,
      clearBioNote: true,
      reason: 'Resident requested urgent directory removal by phone',
    },
  });
  assert.equal(suppress.status, 200);

  // While locked, Cara cannot re-enable directory visibility
  const lockedTry = await api('/api/directory/me', {
    method: 'PATCH',
    cookie: caraCookie,
    body: { showInDirectory: true },
  });
  assert.equal(lockedTry.status, 403);

  // Verify privacy.overridden is recorded in immutable audit log
  const logs = await api('/api/admin/audit-logs?action=privacy.overridden', { cookie: adminCookie });
  assert.equal(logs.status, 200);
  assert.ok(logs.data.logs.length >= 1);
  assert.equal(logs.data.logs[0].target_id, 'hh_norm_1');
});

test('6. Roster CSV column parsing fix, dry-run diff preview, turnover hygiene, and access request consent', async () => {
  const adminCookie = await createSignedCookieForEmail('bob@example.org');

  // Offboard hh_depart_1 completely to test address turnover when a new buyer moves in
  await api('/api/admin/households/hh_depart_1/offboard', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: 'Home sold to new buyer' },
  });

  // "Email Address" comes BEFORE "Street Address" to guard against substring-matching regressions
  const csv = [
    '\uFEFFName,Email Address,Street Address,Cell Phone,Committee',
    '"Doe, Jane & John",jane.new@example.org,142 Oakridge Way,937-555-0199,Social',
    'New Buyer,buyer@example.org,420 Timberline Ln,937-555-0200,',
    'Unknown Street Neighbor,unknown@example.org,123 Nowhere Rd,,',
    'Dan Returning,dan@example.org,420 Timberline Ln,,',
  ].join('\n');

  // Step 1: Dry-run preview must make ZERO DB writes
  const preview = await api('/api/admin/directory/import/preview', {
    method: 'POST',
    cookie: adminCookie,
    body: { csv, initialVisibility: 'hidden' },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.dryRun, true);
  assert.equal(preview.data.summary.newHouseholds, 2);
  assert.equal(preview.data.summary.reactivatedHouseholds, 1);
  assert.equal(preview.data.summary.newResidents, 3);
  assert.equal(preview.data.summary.archivedMatches, 1);
  assert.ok(preview.data.warnings.some((w) => w.reason === 'unrecognized_street'));
  assert.ok(preview.data.warnings.some((w) => w.reason === 'archived_match'));
  assert.ok(preview.data.missingFromCsv.some((m) => m.email === 'alice@example.org'));

  // Verify 142 Oakridge Way was NOT written during preview
  const preCheck = await db
    .prepare(`SELECT id FROM households WHERE address_line = '142 Oakridge Way'`)
    .first();
  assert.equal(preCheck, null);

  // Step 2: Apply import (hidden by default; do not overwrite existing Alice/Bob visibility)
  const applied = await api('/api/admin/directory/import', {
    method: 'POST',
    cookie: adminCookie,
    body: { csv, dryRun: false, initialVisibility: 'hidden' },
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.data.householdsUpserted, 2);
  assert.equal(applied.data.householdsReactivated, 1);
  assert.equal(applied.data.residentsUpserted, 3);
  assert.equal(applied.data.archivedMatchesSkipped, 1);

  // New household starts hidden (opt-in consent boundary)
  const janeHh = await db
    .prepare(`SELECT show_in_directory, show_on_map, show_email, show_phone FROM households WHERE address_line = '142 Oakridge Way'`)
    .first();
  assert.equal(janeHh.show_in_directory, 0);
  assert.equal(janeHh.show_email, 0);

  // Archived Dan stays archived, while new buyer at 420 Timberline Ln is active and never sees Dan in directory
  const danCheck = await db.prepare(`SELECT status FROM residents WHERE email = 'dan@example.org'`).first();
  assert.equal(danCheck.status, 'archived');
  const buyerCookie = await createSignedCookieForEmail('buyer@example.org');
  const buyerDir = await api('/api/directory', { cookie: buyerCookie });
  const buyerHome = buyerDir.data.households.find((h) => h.addressLine === '420 Timberline Ln');
  assert.ok(buyerHome);
  assert.deepEqual(buyerHome.emails, []);
  await api('/api/directory/me', {
    method: 'PATCH',
    cookie: buyerCookie,
    body: { showEmail: true },
  });
  const buyerDirOptIn = await api('/api/directory', { cookie: buyerCookie });
  const buyerHomeOptIn = buyerDirOptIn.data.households.find((h) => h.addressLine === '420 Timberline Ln');
  assert.deepEqual(buyerHomeOptIn.emails, ['buyer@example.org']);

  // Access request opt-in boundary + double-review guard
  const reqAccess = await api('/api/auth/request-access', {
    method: 'POST',
    body: {
      fullName: 'Evan Requesting',
      email: 'evan@example.org',
      addressLine: '160 Cedar Creek Dr',
      optInDirectory: false,
    },
  });
  assert.equal(reqAccess.status, 200);

  const overview = await api('/api/admin/overview', { cookie: adminCookie });
  const evanReq = overview.data.pendingRequests.find((r) => r.email === 'evan@example.org');
  assert.ok(evanReq);

  const approve1 = await api(`/api/admin/access-requests/${evanReq.id}/decision`, {
    method: 'POST',
    cookie: adminCookie,
    body: { decision: 'approve' },
  });
  assert.equal(approve1.status, 200);

  const approve2 = await api(`/api/admin/access-requests/${evanReq.id}/decision`, {
    method: 'POST',
    cookie: adminCookie,
    body: { decision: 'approve' },
  });
  assert.equal(approve2.status, 409);

  const evanHh = await db
    .prepare(`SELECT show_in_directory FROM households WHERE address_line = '160 Cedar Creek Dr'`)
    .first();
  assert.equal(evanHh.show_in_directory, 0);
});

test('7. Partial household offboard, household offboard last-admin guard, CSV archive sync, and OTP lockout regression', async () => {
  const adminCookie = await createSignedCookieForEmail('bob@example.org');

  // Seed two residents sharing one household
  await seedResident({
    id: 'res_pair_a',
    householdId: 'hh_pair_1',
    fullName: 'Pat Pair',
    email: 'pat@example.org',
    role: 'resident',
    addressLine: '620 Meadowbrook Ct',
    streetName: 'Meadowbrook Ct',
    streetNumber: '620',
  });
  await seedResident({
    id: 'res_pair_b',
    householdId: 'hh_pair_1',
    fullName: 'Quinn Pair',
    email: 'quinn@example.org',
    role: 'resident',
    addressLine: '620 Meadowbrook Ct',
    streetName: 'Meadowbrook Ct',
    streetNumber: '620',
  });

  // Offboard only Pat: household must remain active because Quinn still lives there
  const offPat = await api('/api/admin/residents/res_pair_a/offboard', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: 'Household member moved out' },
  });
  assert.equal(offPat.status, 200);
  assert.equal(offPat.data.householdArchived, false);

  const quinnCookie = await createSignedCookieForEmail('quinn@example.org');
  const quinnDir = await api('/api/directory', { cookie: quinnCookie });
  const pairHome = quinnDir.data.households.find((h) => h.id === 'hh_pair_1');
  assert.ok(pairHome);
  assert.deepEqual(pairHome.emails, ['quinn@example.org']);

  // Household offboard of the sole active admin is blocked (409)
  const hhLastAdmin = await api('/api/admin/households/hh_board_1/offboard', {
    method: 'POST',
    cookie: adminCookie,
    body: { reason: 'Should fail on last admin household' },
  });
  assert.equal(hhLastAdmin.status, 409);

  // CSV archiveMissingIds: board is forbidden (403), admin succeeds
  await api('/api/admin/residents/res_norm_1/role', {
    method: 'PATCH',
    cookie: adminCookie,
    body: { role: 'board', reason: 'Temporary board test' },
  });
  const caraBoardCookie = await createSignedCookieForEmail('cara@example.org');
  const csvSync = 'Name,Email,Address\nBob Board,bob@example.org,114 Oakridge Way';
  const boardArchiveAttempt = await api('/api/admin/directory/import', {
    method: 'POST',
    cookie: caraBoardCookie,
    body: {
      csv: csvSync,
      dryRun: false,
      initialVisibility: 'hidden',
      archiveResidentIds: ['res_pair_b'],
      archiveReason: 'Board cannot archive',
    },
  });
  assert.equal(boardArchiveAttempt.status, 403);

  const adminArchiveSync = await api('/api/admin/directory/import', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      csv: csvSync,
      dryRun: false,
      initialVisibility: 'hidden',
      archiveResidentIds: ['res_pair_b'],
      archiveReason: 'Confirmed move-out in annual roster sync',
    },
  });
  assert.equal(adminArchiveSync.status, 200);
  assert.equal(adminArchiveSync.data.archivedMissingCount, 1);

  // Per-email 5-request/15m rate limit applies identically to roster AND non-roster emails (zero enumeration)
  const freshIp1 = { 'cf-connecting-ip': '203.0.113.77' };
  const freshIp2 = { 'cf-connecting-ip': '203.0.113.78' };
  for (let i = 0; i < 5; i++) {
    const rKnown = await api('/api/auth/request', {
      method: 'POST',
      headers: freshIp1,
      body: { email: 'bob@example.org' },
    });
    assert.equal(rKnown.status, 200);
    const rUnknown = await api('/api/auth/request', {
      method: 'POST',
      headers: freshIp2,
      body: { email: 'nobody-enum-check@example.org' },
    });
    assert.equal(rUnknown.status, 200);
  }
  const emailRateLimit = await api('/api/auth/request', {
    method: 'POST',
    headers: freshIp1,
    body: { email: 'bob@example.org' },
  });
  assert.equal(emailRateLimit.status, 429);
  const unknownRateLimit = await api('/api/auth/request', {
    method: 'POST',
    headers: freshIp2,
    body: { email: 'nobody-enum-check@example.org' },
  });
  assert.equal(unknownRateLimit.status, 429);

  // Resident cannot spoof the Board badge in directory profile
  await db.prepare(`DELETE FROM rate_limits WHERE bucket_key LIKE 'auth_verify_ip:%'`).run();
  const evanCookie = await createSignedCookieForEmail('evan@example.org');
  const spoofAttempt = await api('/api/directory/me', {
    method: 'PATCH',
    cookie: evanCookie,
    body: { committeeRole: 'Board' },
  });
  assert.equal(spoofAttempt.status, 403);

  // OTP 5-attempt brute-force lockout + IP rate limit check on evan@example.org (active)
  const freshIp = { 'cf-connecting-ip': '203.0.113.79' };
  const evanReq = await api('/api/auth/request', {
    method: 'POST',
    headers: freshIp,
    body: { email: 'evan@example.org' },
  });
  assert.equal(evanReq.status, 200);
  for (let i = 0; i < 6; i++) {
    const miss = await api('/api/auth/verify-code', {
      method: 'POST',
      headers: freshIp,
      body: { email: 'evan@example.org', code: '000000' },
    });
    assert.equal(miss.status, 401);
  }
  const lockedTok = await db
    .prepare(`SELECT attempts FROM auth_tokens WHERE email = 'evan@example.org' ORDER BY created_at DESC LIMIT 1`)
    .first();
  assert.ok(lockedTok && lockedTok.attempts >= 5);

  // Hitting verify-code rate limit returns 429
  let hit429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await api('/api/auth/verify-code', {
      method: 'POST',
      headers: freshIp,
      body: { email: 'evan@example.org', code: '000000' },
    });
    if (r.status === 429) {
      hit429 = true;
      break;
    }
  }
  assert.equal(hit429, true);
});

test('8. Multi-adult household: per-person email/phone privacy and guarded self-service invites', async () => {
  await db.prepare(`DELETE FROM rate_limits`).run();

  const unauthInvite = await api('/api/household/invite', {
    method: 'POST',
    body: { fullName: 'Unauth Guest', email: 'unauth-guest@example.org' },
  });
  assert.equal(unauthInvite.status, 401);

  await seedResident({
    id: 'res_multi_a',
    householdId: 'hh_multi_1',
    fullName: 'Sam Neighbor',
    email: 'sam@example.org',
    phone: '+19375550141',
    role: 'resident',
    addressLine: '218 Maple Ln',
    streetName: 'Maple Ln',
    streetNumber: '218',
    showInDirectory: 1,
    showOnMap: 1,
    showEmail: 1,
    showPhone: 1,
  });

  const adminCookie = await createSignedCookieForEmail('bob@example.org');
  const samCookie = await createSignedCookieForEmail('sam@example.org');

  const invRes = await api('/api/household/invite', {
    method: 'POST',
    cookie: samCookie,
    body: { fullName: 'Morgan Neighbor', email: 'morgan@example.org' },
  });
  assert.equal(invRes.status, 201);
  assert.equal(invRes.data.ok, true);
  assert.equal(invRes.data.member.email, 'morgan@example.org');

  const morganRow = await db
    .prepare(`SELECT household_id, role, status, show_email, show_phone, source, invited_by_resident_id FROM residents WHERE email = 'morgan@example.org'`)
    .first();
  assert.equal(morganRow.household_id, 'hh_multi_1');
  assert.equal(morganRow.role, 'resident');
  assert.equal(morganRow.status, 'active');
  assert.equal(morganRow.show_email, 0);
  assert.equal(morganRow.show_phone, 0);
  assert.equal(morganRow.source, 'household_invite');
  assert.equal(morganRow.invited_by_resident_id, 'res_multi_a');

  const inviteAudit = await db
    .prepare(`SELECT action, actor_email, target_type FROM admin_audit_log WHERE action = 'household.member_invited' ORDER BY created_at DESC LIMIT 1`)
    .first();
  assert.ok(inviteAudit);
  assert.equal(inviteAudit.actor_email, 'sam@example.org');
  assert.equal(inviteAudit.target_type, 'resident');

  const samMe = await api('/api/auth/me', { cookie: samCookie });
  assert.equal(samMe.status, 200);
  assert.equal(samMe.data.resident.showEmail, true);
  assert.equal(samMe.data.resident.showPhone, true);
  assert.equal(samMe.data.household.members.length, 2);

  const dir1 = await api('/api/directory', { cookie: adminCookie });
  const multiHome1 = dir1.data.households.find((h) => h.id === 'hh_multi_1');
  assert.ok(multiHome1);
  assert.deepEqual(multiHome1.emails, ['sam@example.org']);
  assert.deepEqual(multiHome1.phones, ['(937) 555-0141']);

  const morganCookie = await createSignedCookieForEmail('morgan@example.org');
  const morganMe = await api('/api/auth/me', { cookie: morganCookie });
  assert.equal(morganMe.data.resident.showEmail, false);
  assert.equal(morganMe.data.resident.showPhone, false);

  const morganUpdate = await api('/api/directory/me', {
    method: 'PATCH',
    cookie: morganCookie,
    body: { phone: '+19375550142', showEmail: true, showPhone: true },
  });
  assert.equal(morganUpdate.status, 200);

  const samHideEmail = await api('/api/directory/me', {
    method: 'PATCH',
    cookie: samCookie,
    body: { showEmail: false },
  });
  assert.equal(samHideEmail.status, 200);

  const dir2 = await api('/api/directory', { cookie: adminCookie });
  const multiHome2 = dir2.data.households.find((h) => h.id === 'hh_multi_1');
  assert.deepEqual(multiHome2.emails, ['morgan@example.org']);
  assert.deepEqual(multiHome2.phones.sort(), ['(937) 555-0141', '(937) 555-0142']);

  const adminLock = await api('/api/admin/households/hh_multi_1/privacy', {
    method: 'PATCH',
    cookie: adminCookie,
    body: {
      showEmail: false,
      showPhone: false,
      privacyLocked: true,
      reason: 'Safety suppression test for multi-adult home',
    },
  });
  assert.equal(adminLock.status, 200);

  const dirLocked = await api('/api/directory', { cookie: samCookie });
  const multiLocked = dirLocked.data.households.find((h) => h.id === 'hh_multi_1');
  assert.deepEqual(multiLocked.emails, []);
  assert.deepEqual(multiLocked.phones, []);

  const morganBlocked = await api('/api/directory/me', {
    method: 'PATCH',
    cookie: morganCookie,
    body: { showEmail: true },
  });
  assert.equal(morganBlocked.status, 403);

  const lockedInvite = await api('/api/household/invite', {
    method: 'POST',
    cookie: samCookie,
    body: { fullName: 'Third Adult', email: 'third@example.org' },
  });
  assert.equal(lockedInvite.status, 403);

  await api('/api/admin/households/hh_multi_1/privacy', {
    method: 'PATCH',
    cookie: adminCookie,
    body: { privacyLocked: false, reason: 'Unlock household for guardrail tests' },
  });

  const dupSame = await api('/api/household/invite', {
    method: 'POST',
    cookie: samCookie,
    body: { fullName: 'Morgan Again', email: 'morgan@example.org' },
  });
  assert.equal(dupSame.status, 409);

  const dupOtherHh = await api('/api/household/invite', {
    method: 'POST',
    cookie: samCookie,
    body: { fullName: 'Bob Elsewhere', email: 'bob@example.org' },
  });
  assert.equal(dupOtherHh.status, 409);

  const archivedInvite = await api('/api/household/invite', {
    method: 'POST',
    cookie: samCookie,
    body: { fullName: 'Pat Archived', email: 'pat@example.org' },
  });
  assert.equal(archivedInvite.status, 409);

  for (let i = 3; i <= 6; i++) {
    await db.prepare(`DELETE FROM rate_limits WHERE bucket_key LIKE 'hh_invite_%'`).run();
    const r = await api('/api/household/invite', {
      method: 'POST',
      cookie: samCookie,
      body: { fullName: `Adult ${i}`, email: `adult${i}@example.org` },
    });
    assert.equal(r.status, 201, `Expected adult ${i} to succeed`);
  }

  await db.prepare(`DELETE FROM rate_limits WHERE bucket_key LIKE 'hh_invite_%'`).run();
  const capRes = await api('/api/household/invite', {
    method: 'POST',
    cookie: samCookie,
    body: { fullName: 'Adult 7', email: 'adult7@example.org' },
  });
  assert.equal(capRes.status, 409);
});
