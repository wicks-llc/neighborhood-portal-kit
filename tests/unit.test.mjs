import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseAndGeocodeWithConfig } from '../scripts/lib/geocode.mjs';
import { buildContactsVcard } from '../scripts/build-site.mjs';
import { generateSessionSecret, generateVapidKeys } from '../scripts/vapid.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Load Worker sources directly: Node strips TypeScript types natively and
// tests/register-ts.mjs resolves the extensionless relative imports.
function loadTsModules() {
  return {
    outDir: path.join(ROOT, 'src'),
    cleanup: () => {},
  };
}

test('VAPID P-256 key generation produces valid RFC 8292 keys importable by WebCrypto', async () => {
  const { publicKey, privateKey } = generateVapidKeys();
  const secret = generateSessionSecret();
  assert.equal(secret.length, 64);

  const pubRaw = Buffer.from(publicKey, 'base64url');
  assert.equal(pubRaw.length, 65);
  assert.equal(pubRaw[0], 0x04);

  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: pubRaw.subarray(1, 33).toString('base64url'),
    y: pubRaw.subarray(33, 65).toString('base64url'),
    d: privateKey,
    ext: true,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode('test'));
  assert.equal(sig.byteLength, 64);
});

test('Shared geocoder places configured streets deterministically and matches TypeScript geocoder', async () => {
  const siteCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));
  const mjsRes = parseAndGeocodeWithConfig('140 Oakridge Way, Cedarville, OH', siteCfg);
  assert.equal(mjsRes.streetNumber, '140');
  assert.equal(mjsRes.streetName, 'Oakridge Way');
  assert.equal(mjsRes.addressLine, '140 Oakridge Way');

  const compiled = loadTsModules();
  try {
    const geoMod = await import(pathToFileURL(path.join(compiled.outDir, 'geocode.ts')).href);
    const tsRes = geoMod.parseAndGeocodeAddress('140 Oakridge Way, Cedarville, OH');
    assert.deepEqual(tsRes, mjsRes);

    const fallbackRes = geoMod.parseAndGeocodeAddress('999 Unknown Trail');
    assert.ok(Math.abs(fallbackRes.lat - siteCfg.location.center[0]) < 0.01);
    assert.ok(Math.abs(fallbackRes.lng - siteCfg.location.center[1]) < 0.01);
  } finally {
    compiled.cleanup();
  }
});

test('Crypto, delivery preset, quiet hours, and email templates use configured neighborhood', async () => {
  const compiled = loadTsModules();
  try {
    const cryptoMod = await import(pathToFileURL(path.join(compiled.outDir, 'crypto.ts')).href);
    const delivMod = await import(pathToFileURL(path.join(compiled.outDir, 'delivery.ts')).href);
    const siteCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));

    assert.equal(cryptoMod.timingSafeEqual('abc123', 'abc123'), true);
    assert.equal(cryptoMod.timingSafeEqual('abc123', 'abc124'), false);
    assert.equal(cryptoMod.makeInitials('The Riveras & Co'), 'RC');
    assert.equal(cryptoMod.makeInitials(''), 'HH');
    assert.equal(cryptoMod.normalizePhone('937-555-0140'), '+19375550140');
    assert.equal(cryptoMod.formatPhoneDisplay('+19375550140'), '(937) 555-0140');

    assert.equal(delivMod.shouldDeliverForPreset('essentials', 'urgent'), true);
    assert.equal(delivMod.shouldDeliverForPreset('essentials', 'seasonal'), false);
    assert.equal(delivMod.shouldDeliverForPreset('balanced', 'seasonal'), true);
    assert.equal(delivMod.shouldDeliverForPreset('balanced', 'community'), false);
    assert.equal(delivMod.shouldDeliverForPreset('everything', 'community'), true);

    const loginEmail = delivMod.buildLoginEmail(siteCfg.origin, '123456', `${siteCfg.origin}/api/auth/verify?token=abc`);
    assert.ok(loginEmail.subject.includes(siteCfg.name));
    assert.ok(loginEmail.html.includes('123456'));
    assert.ok(!/sunrise|carmel|enumerate/i.test(loginEmail.html));

    const updateEmail = delivMod.buildUpdateEmail(
      siteCfg.origin,
      {
        id: 'upd_1',
        slug: 'snow-alert',
        title: 'Lane Plows Out',
        category: 'urgent',
        author_label: 'Board',
        is_official: 1,
        ai_assisted: 0,
        audio_url: null,
        audio_duration: null,
        summary: 'Plows start at 6am',
        body_paragraphs_json: '["Plows start at 6am."]',
        published_at: '2026-12-16 12:00:00',
        published_by_resident_id: null,
        notified_email_count: 0,
        notified_push_count: 0,
        notified_sms_count: 0,
      },
      ['Plows start at 6am.'],
      `${siteCfg.origin}/api/notifications/unsubscribe?token=xyz`
    );
    assert.ok(updateEmail.subject.startsWith('[Urgent] Lane Plows Out'));
    assert.ok(updateEmail.html.includes(siteCfg.shortName));
    assert.ok(!/sunrise|carmel|enumerate/i.test(updateEmail.html));
  } finally {
    compiled.cleanup();
  }
});

test('buildContactsVcard produces multi-contact vCard 3.0 with CRLF and company metadata', () => {
  const siteCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));
  const res = buildContactsVcard(siteCfg);
  const expectedTelCount = siteCfg.contacts.whoToCall.filter((c) => String(c.href || '').startsWith('tel:')).length;

  assert.equal(res.count, expectedTelCount);
  assert.equal(res.fileName, `${siteCfg.slug}-contacts.vcf`);
  assert.ok(res.vcf.includes('\r\n'));
  assert.equal((res.vcf.match(/BEGIN:VCARD\r\n/g) || []).length, expectedTelCount);
  assert.equal((res.vcf.match(/END:VCARD\r\n/g) || []).length, expectedTelCount);
  assert.ok(res.vcf.includes('VERSION:3.0\r\n'));
  assert.ok(res.vcf.includes('X-ABShowAs:COMPANY\r\n'));
  assert.ok(res.vcf.includes(`EMAIL;TYPE=INTERNET,WORK:${siteCfg.contacts.managementEmail}\r\n`));
  assert.ok(!/sunrise|carmel|enumerate/i.test(res.vcf));
});
