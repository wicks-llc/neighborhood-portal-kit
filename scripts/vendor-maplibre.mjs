#!/usr/bin/env node
// Copies the pinned maplibre-gl bundle from node_modules into public/shared so the Map tab
// can lazy-load it from our own origin (strict CSP script-src 'self'). Run after upgrading maplibre-gl.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(ROOT, 'node_modules', 'maplibre-gl', 'dist');
const files = ['maplibre-gl.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl.css'];

if (!fs.existsSync(dist)) {
  console.error('node_modules/maplibre-gl is missing. Run npm ci first.');
  process.exit(1);
}
for (const f of files) {
  fs.copyFileSync(path.join(dist, f), path.join(ROOT, 'public', 'shared', f));
}
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'maplibre-gl', 'package.json'), 'utf8'));
console.log(`Vendored maplibre-gl ${version} into public/shared/.`);
