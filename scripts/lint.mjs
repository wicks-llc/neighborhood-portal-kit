#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const errors = [];

function fail(msg) {
  errors.push(msg);
}

function stripJsoncComments(raw) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const nxt = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && nxt === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && nxt === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

// 1. Validate required privacy docs and JSON configs
for (const rel of ['PRIVACY.md', 'templates/privacy.html', 'public/privacy.html']) {
  if (!fs.existsSync(path.join(ROOT, rel))) {
    fail(`Missing required privacy file: ${rel}`);
  }
}
for (const rel of ['package.json', 'tsconfig.json', 'site.config.json', 'src/i18n-engine.json', 'public/manifest.webmanifest']) {
  const full = path.join(ROOT, rel);
  try {
    JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (err) {
    fail(`Invalid JSON in ${rel}: ${err.message}`);
  }
}

// 2. Validate wrangler.example.jsonc hygiene & bindings
try {
  const raw = fs.readFileSync(path.join(ROOT, 'wrangler.example.jsonc'), 'utf8');
  const w = JSON.parse(stripJsoncComments(raw));
  if (!w.observability?.enabled || !w.observability?.traces?.enabled) {
    fail('wrangler.example.jsonc must set observability.enabled = true and observability.traces.enabled = true');
  }
  if (!Array.isArray(w.d1_databases) || w.d1_databases.length === 0) {
    fail('wrangler.example.jsonc must define DB binding in d1_databases');
  }
  for (const db of w.d1_databases || []) {
    if (db.database_id && /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(db.database_id)) {
      fail(`wrangler.example.jsonc must not embed a real database_id UUID (${db.database_id})`);
    }
  }
  if (Array.isArray(w.routes) && w.routes.length > 0) {
    fail('wrangler.example.jsonc must not contain hardcoded production routes');
  }
  if (!Array.isArray(w.send_email) || !w.send_email.some((e) => e.name === 'EMAIL')) {
    fail('wrangler.example.jsonc must declare EMAIL send_email binding');
  }
  if (!Array.isArray(w.triggers?.crons) || w.triggers.crons.length === 0) {
    fail('wrangler.example.jsonc must configure triggers.crons for D1 hygiene');
  }
} catch (err) {
  fail(`Invalid wrangler.example.jsonc: ${err.message}`);
}

// 3. Syntax-check first-party JS / MJS scripts
function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.wrangler' || entry.name === 'dist' || entry.name === 'private') {
      continue;
    }
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

const files = walk(ROOT);
const forbiddenDumpExt = /\.(csv|sqlite|sqlite3|db|local\.sql)$/i;
for (const f of files) {
  const rel = path.relative(ROOT, f);
  if (forbiddenDumpExt.test(rel) && !rel.startsWith('tests/')) {
    fail(`Data dump file must never live in repo: ${rel}`);
  }
  if ((f.endsWith('.js') || f.endsWith('.mjs')) && !rel.startsWith('templates/') && !rel.includes('maplibre-gl')) {
    try {
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    } catch (err) {
      fail(`Syntax error in ${rel}: ${err.stderr?.toString() || err.message}`);
    }
  }
}

// 4. Secrets, hardcoded D1 ID, and anti-pattern scan across workspace source files
const forbiddenPatterns = [
  { name: 'Private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'Cloudflare API token pattern', re: /\bCF_API_TOKEN\s*=\s*["']?[A-Za-z0-9_-]{24,}/ },
  { name: 'Resend live API key pattern', re: /\bre_[A-Za-z0-9_]{24,}\b/ },
  { name: 'Hardcoded SESSION_SECRET hex literal', re: /\bSESSION_SECRET\s*=\s*["']?[0-9a-f]{32,}/i },
  { name: 'Hardcoded D1 database_id UUID', re: /"database_id"\s*:\s*"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/i },
];

const privatePatternsPath = path.join(ROOT, 'private', 'lint-patterns.json');
if (fs.existsSync(privatePatternsPath)) {
  try {
    const custom = JSON.parse(fs.readFileSync(privatePatternsPath, 'utf8'));
    if (Array.isArray(custom)) {
      for (const entry of custom) {
        if (entry?.name && entry?.pattern) {
          forbiddenPatterns.push({ name: String(entry.name), re: new RegExp(entry.pattern, entry.flags || 'i') });
        }
      }
    }
  } catch (err) {
    fail(`Invalid private/lint-patterns.json: ${err.message}`);
  }
}

const consumerEmailRe =
  /[A-Za-z0-9._%+-]+@(?:gmail|yahoo|icloud|aol|hotmail|outlook|sbcglobal|comcast|me|protonmail|live|msn)\.(?:com|net)/i;
const trackerRe =
  /(?:googletagmanager\.com|google-analytics\.com|connect\.facebook\.net|fbevents\.js|cdn\.segment\.com|static\.hotjar\.com|cdn\.mxpnl\.com|posthog\.com)/i;
const piiLogRe =
  /console\.(?:log|error|warn)\s*\([^\n;]*(?:\b(?:resident|user|row|body)\.email\b|\b(?:resident|user|row|body)\.phone\b|\bsms_phone\b|\botpCode\b|\bsessionToken\b)/;

for (const f of files) {
  const rel = path.relative(ROOT, f);
  if (rel === 'scripts/lint.mjs') continue;
  if (/\.(png|jpg|jpeg|webp|avif|mp3|pdf|woff2|gif)$/i.test(rel)) continue;
  const text = fs.readFileSync(f, 'utf8');
  for (const pat of forbiddenPatterns) {
    if (pat.re.test(text)) {
      fail(`Privacy/secrets lint (${pat.name}) matched in ${rel}`);
    }
  }
  if (!rel.startsWith('tests/') && consumerEmailRe.test(text)) {
    fail(`Personal consumer email address found in ${rel} (keep personal emails out of public files and git)`);
  }
  if ((rel.startsWith('public/') || rel.startsWith('templates/')) && rel.endsWith('.html') && trackerRe.test(text)) {
    fail(`Third-party analytics or tracking script found in ${rel}`);
  }
  if (rel.startsWith('src/') && /\bMath\.random\s*\(/.test(text)) {
    fail(`Anti-pattern: Math.random() used in ${rel}; use crypto.getRandomValues()`);
  }
  if (rel.startsWith('src/') && piiLogRe.test(text)) {
    fail(`Potential PII logging in ${rel}: never log raw resident email, phone, OTP, or session tokens`);
  }
}

// 5. Strict CSP HTML check (no executable inline <script> or on*= event handlers; non-executable application/ld+json allowed)
for (const htmlRel of ['templates/index.html', 'templates/privacy.html', 'public/index.html', 'public/privacy.html']) {
  const html = fs.readFileSync(path.join(ROOT, htmlRel), 'utf8');
  if (/<script(?![^>]*\bsrc=)(?![^>]*\btype=["']application\/ld\+json["'])[^>]*>/i.test(html)) {
    fail(`Inline <script> tag found in ${htmlRel} (breaks strict CSP script-src 'self')`);
  }
  if (/\son(?:click|load|submit|change|input|keydown|keyup|error)=/i.test(html)) {
    fail(`Inline event handler attribute found in ${htmlRel} (breaks strict CSP)`);
  }
}

// 6. Verify _headers CSP matches Worker STRICT_CSP
const headersTxt = fs.readFileSync(path.join(ROOT, 'public', '_headers'), 'utf8');
const workerTxt = fs.readFileSync(path.join(ROOT, 'src', 'index.ts'), 'utf8');
const hdrCsp = headersTxt.match(/Content-Security-Policy:\s*(.+)/)?.[1]?.trim();
const wrkCsp = workerTxt.match(/STRICT_CSP\s*=\s*\n?\s*"([^"]+)"/)?.[1]?.trim();
if (!hdrCsp || !wrkCsp || hdrCsp !== wrkCsp) {
  fail(`CSP mismatch between public/_headers and src/index.ts STRICT_CSP`);
}
if (!/Cache-Control.*no-store/i.test(workerTxt)) {
  fail(`src/index.ts must preserve Cache-Control: no-store on private API routes`);
}

// 7. _headers must only reference assets that ship in public/ (catches leftovers from private deployments)
for (const line of headersTxt.split('\n')) {
  const route = line.trim();
  if (!route.startsWith('/') || route.includes('*') || route === '/' || route === '/privacy') continue;
  if (!fs.existsSync(path.join(ROOT, 'public', route))) {
    fail(`public/_headers references ${route}, which does not exist in public/`);
  }
}

// 8. Vendored MapLibre bundle must match the version and hashes recorded by `npm run vendor:maplibre`
const vendoredMaplibre = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).vendored?.['maplibre-gl'];
if (!vendoredMaplibre?.version || !vendoredMaplibre?.sha256) {
  fail('package.json "vendored.maplibre-gl" is missing (run npm run vendor:maplibre)');
} else {
  for (const [f, expected] of Object.entries(vendoredMaplibre.sha256)) {
    const vendored = path.join(ROOT, 'public', 'shared', f);
    const actual = fs.existsSync(vendored) ? createHash('sha256').update(fs.readFileSync(vendored)).digest('hex') : '';
    if (actual !== expected) {
      fail(`public/shared/${f} does not match maplibre-gl ${vendoredMaplibre.version} (run npm run vendor:maplibre)`);
    }
  }
}

if (errors.length > 0) {
  console.error('Lint failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}
console.log(`Lint passed (${files.length} workspace files checked, zero PII/secrets or CSP issues).`);
