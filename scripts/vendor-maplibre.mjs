#!/usr/bin/env node
// Vendors MapLibre GL into public/shared so the Map tab lazy-loads it from our own origin
// (strict CSP script-src 'self') without keeping a 40 MB devDependency installed.
//
//   npm run vendor:maplibre            re-vendor the version pinned in package.json "vendored"
//   npm run vendor:maplibre -- 6.23.0  upgrade, then commit public/shared/* and package.json
//
// The tarball comes from the npm registry with its published integrity checked by npm pack;
// the SHA-256 of each copied file is recorded in package.json and verified by `npm run lint`.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_PATH = path.join(ROOT, 'package.json');
const FILES = ['maplibre-gl.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl.css'];

const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
const version = process.argv[2] || pkg.vendored?.['maplibre-gl']?.version;
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('Pass an exact maplibre-gl version, e.g. npm run vendor:maplibre -- 6.22.0');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maplibre-vendor-'));
try {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const tarball = execFileSync(npm, ['pack', `maplibre-gl@${version}`, '--silent', '--pack-destination', tmp], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  })
    .trim()
    .split('\n')
    .pop();
  execFileSync('tar', ['-xzf', path.join(tmp, tarball), '-C', tmp]);

  const sha256 = {};
  for (const f of FILES) {
    const src = path.join(tmp, 'package', 'dist', f);
    const dest = path.join(ROOT, 'public', 'shared', f);
    fs.copyFileSync(src, dest);
    sha256[f] = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
  }

  pkg.vendored = { ...(pkg.vendored || {}), 'maplibre-gl': { version, sha256 } };
  fs.writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`Vendored maplibre-gl ${version} into public/shared/ and recorded hashes in package.json.`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
