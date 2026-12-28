#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSessionSecret, generateVapidKeys } from './vapid.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', 'wrangler');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function stripJsonc(raw) {
  return raw.replace(/^\s*\/\/.*$/gm, '');
}

async function startTempWorker() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hoa-sec-'));
  const persistDir = path.join(tmpDir, 'state');
  const devVarsPath = path.join(tmpDir, '.dev.vars');
  const wranglerCfgPath = path.join(tmpDir, 'wrangler.json');

  const vapid = generateVapidKeys();
  fs.writeFileSync(
    devVarsPath,
    `SESSION_SECRET=${generateSessionSecret()}\nVAPID_PUBLIC_KEY=${vapid.publicKey}\nVAPID_PRIVATE_KEY=${vapid.privateKey}\n`
  );

  const exampleCfg = JSON.parse(stripJsonc(fs.readFileSync(path.join(ROOT, 'wrangler.example.jsonc'), 'utf8')));
  exampleCfg.main = path.join(ROOT, 'src', 'index.ts');
  exampleCfg.assets.directory = path.join(ROOT, 'public');
  exampleCfg.d1_databases[0].migrations_dir = path.join(ROOT, 'migrations');
  fs.writeFileSync(wranglerCfgPath, JSON.stringify(exampleCfg, null, 2));

  execFileSync(
    WRANGLER,
    ['d1', 'migrations', 'apply', 'DB', '--local', '-y', '-c', wranglerCfgPath, '--persist-to', persistDir],
    { cwd: ROOT, stdio: 'pipe' }
  );

  const port = await getFreePort();
  const proc = spawn(
    WRANGLER,
    [
      'dev',
      '-c',
      wranglerCfgPath,
      '--env-file',
      devVarsPath,
      '--local',
      '--persist-to',
      persistDir,
      '--port',
      String(port),
      '--ip',
      '127.0.0.1',
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const baseUrl = `http://127.0.0.1:${port}`;
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });

  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) {
        return {
          baseUrl,
          cleanup: async () => {
            proc.kill('SIGTERM');
            await new Promise((r) => setTimeout(r, 300));
            if (!proc.killed) proc.kill('SIGKILL');
            fs.rmSync(tmpDir, { recursive: true, force: true });
          },
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  proc.kill('SIGKILL');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  throw new Error(`wrangler dev failed to boot on ${baseUrl}:\n${logs}`);
}

async function main() {
  const srv = await startTempWorker();
  try {
    const base = srv.baseUrl;
    const siteCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));

    // 1. HTML + CSP + Security headers
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const csp = rootRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"), 'CSP missing default-src self');
    assert.ok(csp.includes("script-src 'self'"), 'CSP missing script-src self');
    assert.ok(!csp.includes("'unsafe-eval'"), 'CSP must not allow unsafe-eval');
    assert.equal(rootRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rootRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    const html = await rootRes.text();
    assert.ok(html.includes(siteCfg.name), 'Root HTML missing configured neighborhood name');

    // 2. Health & config endpoints
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.site, siteCfg.name);
    assert.equal(health.pushConfigured, true);

    const ncfg = await fetch(`${base}/api/notifications/config`).then((r) => r.json());
    assert.equal(ncfg.pushSupported, true);
    assert.ok(typeof ncfg.vapidPublicKey === 'string' && ncfg.vapidPublicKey.length > 60);

    // 3. Private endpoints strictly reject unauthenticated callers
    const dirRes = await fetch(`${base}/api/directory`);
    assert.equal(dirRes.status, 401);

    const admRes = await fetch(`${base}/api/admin/overview`);
    assert.equal(admRes.status, 403);

    const updPostRes = await fetch(`${base}/api/admin/updates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', bodyText: 'Body' }),
    });
    assert.equal(updPostRes.status, 403);

    // 4. CSRF protection blocks cross-origin / cross-site POSTs
    const csrfOriginRes = await fetch(`${base}/api/auth/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ email: 'nobody@example.org' }),
    });
    assert.equal(csrfOriginRes.status, 403);

    const csrfFetchSiteRes = await fetch(`${base}/api/auth/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ email: 'nobody@example.org' }),
    });
    assert.equal(csrfFetchSiteRes.status, 403);

    // 5. Auth login endpoint returns neutral message without leaking existence
    const loginRes = await fetch(`${base}/api/auth/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ email: 'nonexistent@example.org' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.ok, true);
    assert.ok(loginJson.message.includes(siteCfg.shortName));

    // 6. Updates API returns 200
    const updatesRes = await fetch(`${base}/api/updates`);
    assert.equal(updatesRes.status, 200);

    // 7. Podcast RSS 2.0 feed returns valid XML with enclosure
    const podRes = await fetch(`${base}/podcast.xml`);
    assert.equal(podRes.status, 200);
    assert.ok((podRes.headers.get('content-type') || '').includes('application/rss+xml'));
    const podXml = await podRes.text();
    assert.ok(podXml.includes(`<title>${siteCfg.podcast.title}</title>`));
    assert.ok(podXml.includes(siteCfg.podcast.baselineEpisode.audioUrl));

    // 8. HTTP 206 Byte-Range audio streaming + 416 handling
    const audioUrl = `${base}${siteCfg.podcast.baselineEpisode.audioUrl}`;
    const rangeRes = await fetch(audioUrl, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(rangeRes.status, 206);
    assert.ok((rangeRes.headers.get('content-range') || '').startsWith('bytes 0-1023/'));
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    const chunk = await rangeRes.arrayBuffer();
    assert.equal(chunk.byteLength, 1024);

    const badRangeRes = await fetch(audioUrl, { headers: { Range: 'bytes=999999999-' } });
    assert.equal(badRangeRes.status, 416);

    // 9. Multi-contact vCard bundle returns text/vcard attachment with valid vCards
    const vcfRes = await fetch(`${base}/contacts.vcf`);
    assert.equal(vcfRes.status, 200);
    assert.ok((vcfRes.headers.get('content-type') || '').includes('text/vcard'), 'contacts.vcf must serve text/vcard');
    assert.ok((vcfRes.headers.get('content-disposition') || '').includes('.vcf'), 'contacts.vcf must set .vcf attachment filename');
    const vcfText = await vcfRes.text();
    assert.ok(vcfText.startsWith('BEGIN:VCARD\r\nVERSION:3.0\r\n'), 'contacts.vcf must start with vCard 3.0 header');
    assert.ok(vcfText.includes('END:VCARD\r\n'));

    console.log('All security, CSP, CSRF, auth, RSS, vCard, and HTTP 206 smoke checks passed.');
  } finally {
    await srv.cleanup();
  }
}

main().catch((err) => {
  console.error('Security smoke check failed:', err);
  process.exit(1);
});
