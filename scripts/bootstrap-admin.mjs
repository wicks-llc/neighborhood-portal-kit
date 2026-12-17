#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAndGeocodeWithConfig } from './lib/geocode.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    name: '',
    email: '',
    address: '',
    phone: '',
    role: 'admin',
    committee: 'Board',
    remote: false,
    local: true,
    config: 'site.config.json',
    wranglerConfig: 'wrangler.jsonc',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name' && argv[i + 1]) opts.name = argv[++i];
    else if (a === '--email' && argv[i + 1]) opts.email = argv[++i];
    else if (a === '--address' && argv[i + 1]) opts.address = argv[++i];
    else if (a === '--phone' && argv[i + 1]) opts.phone = argv[++i];
    else if (a === '--role' && argv[i + 1]) opts.role = argv[++i];
    else if (a === '--committee' && argv[i + 1]) opts.committee = argv[++i];
    else if (a === '--config' && argv[i + 1]) opts.config = argv[++i];
    else if (a === '--wrangler-config' && argv[i + 1]) opts.wranglerConfig = argv[++i];
    else if (a === '--remote') {
      opts.remote = true;
      opts.local = false;
    } else if (a === '--local') {
      opts.local = true;
      opts.remote = false;
    }
  }
  return opts;
}

function sqlStr(val) {
  const clean = String(val ?? '').replace(/\0/g, '');
  return `'${clean.replace(/'/g, "''")}'`;
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return String(raw || '').trim();
}

export function bootstrapAdmin(opts) {
  const name = String(opts.name || '').trim();
  const email = String(opts.email || '').trim().toLowerCase();
  const address = String(opts.address || '').trim();
  const phone = normalizePhone(opts.phone || '');
  const role = ['resident', 'board', 'admin'].includes(opts.role) ? opts.role : 'admin';
  const committee = String(opts.committee ?? 'Board').trim();

  if (!name || !email || !email.includes('@') || !address) {
    throw new Error('Required: --name, --email, and --address');
  }

  const siteConfig = JSON.parse(fs.readFileSync(path.resolve(ROOT, opts.config || 'site.config.json'), 'utf8'));
  const geo = parseAndGeocodeWithConfig(address, siteConfig);
  const hhId = `hh_${randomBytes(8).toString('hex')}`;
  const resId = `res_${randomBytes(8).toString('hex')}`;
  const unsubToken = randomBytes(18).toString('hex');
  const qStart = siteConfig.notifications?.quietStartHour ?? 21;
  const qEnd = siteConfig.notifications?.quietEndHour ?? 7;

  const sql = [
    `INSERT OR IGNORE INTO households (id, street_number, street_name, address_line, lat, lng, display_name, committee_role)`,
    `VALUES (${sqlStr(hhId)}, ${geo.streetNumber ? sqlStr(geo.streetNumber) : 'NULL'}, ${sqlStr(geo.streetName)}, ${sqlStr(geo.addressLine)}, ${geo.lat}, ${geo.lng}, ${sqlStr(name)}, ${sqlStr(committee)});`,
    '',
    `INSERT INTO residents (id, household_id, full_name, email, phone, role, verified_at)`,
    `VALUES (${sqlStr(resId)}, (SELECT id FROM households WHERE LOWER(address_line) = LOWER(${sqlStr(geo.addressLine)})), ${sqlStr(name)}, ${sqlStr(email)}, ${sqlStr(phone)}, ${sqlStr(role)}, datetime('now'))`,
    `ON CONFLICT(email) DO UPDATE SET full_name = excluded.full_name, role = excluded.role, verified_at = COALESCE(residents.verified_at, datetime('now')), updated_at = datetime('now');`,
    '',
    `INSERT OR IGNORE INTO notification_prefs (resident_id, preset, email_enabled, push_enabled, sms_enabled, quiet_start_hour, quiet_end_hour, unsubscribe_token)`,
    `VALUES ((SELECT id FROM residents WHERE email = ${sqlStr(email)}), 'balanced', 1, 0, 0, ${Number(qStart)}, ${Number(qEnd)}, ${sqlStr(unsubToken)});`,
    '',
  ].join('\n');

  const tmpFile = path.join(os.tmpdir(), `hoa-bootstrap-${randomBytes(6).toString('hex')}.sql`);
  fs.writeFileSync(tmpFile, sql, { mode: 0o600 });
  try {
    const wranglerBin = path.join(ROOT, 'node_modules', '.bin', 'wrangler');
    const args = ['d1', 'execute', 'DB', opts.remote ? '--remote' : '--local', '--file', tmpFile];
    if (opts.wranglerConfig) {
      args.push('-c', path.resolve(ROOT, opts.wranglerConfig));
    }
    execFileSync(wranglerBin, args, { cwd: ROOT, stdio: 'inherit' });
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }

  return { email, addressLine: geo.addressLine, role, target: opts.remote ? 'remote' : 'local' };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const out = bootstrapAdmin(opts);
    console.log(`Bootstrapped ${out.role} ${out.email} at ${out.addressLine} (${out.target} D1).`);
  } catch (err) {
    console.error(err.message);
    console.error('Usage: node scripts/bootstrap-admin.mjs --name "Alex Rivera" --email "alex@example.org" --address "118 Oakridge Way" [--role admin] [--local|--remote]');
    process.exit(1);
  }
}
