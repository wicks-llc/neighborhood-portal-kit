#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildSite } from './build-site.mjs';
import { bootstrapAdmin } from './bootstrap-admin.mjs';
import { generateSessionSecret, generateVapidKeys } from './vapid.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', 'wrangler');

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'neighborhood-portal';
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

function runWrangler(args, opts = {}) {
  return execFileSync(WRANGLER, args, { cwd: ROOT, stdio: opts.capture ? 'pipe' : 'inherit', encoding: 'utf8', input: opts.input });
}

function checkCloudflareAuth() {
  const res = spawnSync(WRANGLER, ['whoami'], { cwd: ROOT, encoding: 'utf8' });
  if (res.status !== 0) return { loggedIn: false, detail: (res.stderr || res.stdout || '').trim() };
  return { loggedIn: !/not authenticated|unauthenticated/i.test(res.stdout || ''), detail: (res.stdout || '').trim() };
}

function ensureLocalDevVars(overwrite = false) {
  const devVarsPath = path.join(ROOT, '.dev.vars');
  if (fs.existsSync(devVarsPath) && !overwrite) {
    const existing = fs.readFileSync(devVarsPath, 'utf8');
    const parsed = {};
    for (const line of existing.split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
      if (m) parsed[m[1]] = m[2].trim();
    }
    if (parsed.SESSION_SECRET && parsed.VAPID_PUBLIC_KEY && parsed.VAPID_PRIVATE_KEY) {
      return { created: false, path: devVarsPath, vars: parsed };
    }
  }
  const vapid = generateVapidKeys();
  const vars = {
    SESSION_SECRET: generateSessionSecret(),
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
  };
  const body = Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';
  fs.writeFileSync(devVarsPath, body, { mode: 0o600 });
  return { created: true, path: devVarsPath, vars };
}

function writeWranglerConfig({ name, dbName, databaseId, customDomain, siteConfig }) {
  const exampleRaw = fs.readFileSync(path.join(ROOT, 'wrangler.example.jsonc'), 'utf8');
  const parsed = JSON.parse(stripJsoncComments(exampleRaw));
  parsed.name = name;
  parsed.d1_databases = [
    {
      binding: 'DB',
      database_name: dbName,
      ...(databaseId ? { database_id: databaseId } : {}),
      migrations_dir: 'migrations',
    },
  ];
  if (customDomain) {
    const cleanHost = customDomain.replace(/^https?:\/\//i, '').replace(/\/+.*$/, '').trim();
    if (cleanHost) {
      parsed.routes = [
        { pattern: cleanHost, custom_domain: true },
        ...(cleanHost.split('.').length === 2 ? [{ pattern: `www.${cleanHost}`, custom_domain: true }] : []),
      ];
    }
  } else {
    delete parsed.routes;
  }
  if (Array.isArray(parsed.workflows)) {
    parsed.workflows = parsed.workflows.map((wf) =>
      wf.binding === 'DUES_WORKFLOW' ? { ...wf, name: `${name}-dues-reminders` } : wf
    );
  }
  parsed.vars = {
    SITE_NAME: siteConfig.name,
    SITE_SHORT_NAME: siteConfig.shortName,
    SITE_CITY: siteConfig.cityState,
    PUBLIC_ORIGIN: siteConfig.origin,
    MAIL_FROM: siteConfig.mailFrom,
    MAIL_FROM_NAME: siteConfig.mailFromName || siteConfig.name,
    VAPID_SUBJECT: siteConfig.vapidSubject || `mailto:${siteConfig.mailFrom}`,
    TIMEZONE: siteConfig.timezone,
    ROBOTS_NOINDEX: siteConfig.robotsNoindex === false ? 'false' : 'true',
    BOARD_INBOX_ADDRESS: siteConfig.boardInboxAddress || '',
  };
  const outPath = path.join(ROOT, 'wrangler.jsonc');
  fs.writeFileSync(outPath, JSON.stringify(parsed, null, 2) + '\n');
  return outPath;
}

async function promptWithDefault(rl, label, fallback) {
  const ans = (await rl.question(`${label} [${fallback}]: `)).trim();
  return ans || fallback;
}

async function promptYesNo(rl, label, defaultYes = true) {
  const hint = defaultYes ? 'Y/n' : 'y/N';
  const ans = (await rl.question(`${label} (${hint}): `)).trim().toLowerCase();
  if (!ans) return defaultYes;
  return ans === 'y' || ans === 'yes';
}

async function main() {
  const args = process.argv.slice(2);
  const localOnlyQuick = args.includes('--local-only');

  if (!fs.existsSync(WRANGLER)) {
    console.error('Wrangler not found. Run `npm install` first.');
    process.exit(1);
  }

  const configPath = path.join(ROOT, 'site.config.json');
  const siteConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  if (localOnlyQuick) {
    console.log('Running local-only quick bootstrap...');
    if (!fs.existsSync(path.join(ROOT, 'wrangler.jsonc'))) {
      writeWranglerConfig({
        name: siteConfig.slug,
        dbName: `${siteConfig.slug}-db`,
        databaseId: '',
        customDomain: '',
        siteConfig,
      });
    }
    ensureLocalDevVars(false);
    buildSite({ configPath: 'site.config.json', outDir: '.' });
    runWrangler(['types', '-c', 'wrangler.jsonc', '--strict-vars=false']);
    runWrangler(['d1', 'migrations', 'apply', 'DB', '--local', '-y']);
    console.log('Local D1, .dev.vars, wrangler.jsonc, and public assets are ready. Run `npm run dev`.');
    return;
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log('\nNeighborhood Portal Setup Wizard');
    console.log('================================\n');

    const customize = await promptYesNo(rl, 'Customize neighborhood settings in site.config.json now?', true);
    if (customize) {
      siteConfig.name = await promptWithDefault(rl, 'Neighborhood / HOA name', siteConfig.name);
      siteConfig.shortName = await promptWithDefault(rl, 'Short name', siteConfig.name.split(/\s+/)[0] || siteConfig.shortName);
      siteConfig.slug = slugify(await promptWithDefault(rl, 'Worker & database slug', slugify(siteConfig.name)));
      siteConfig.storagePrefix = siteConfig.slug.replace(/-/g, '_');
      siteConfig.cookiePrefix = siteConfig.slug.replace(/-/g, '_');
      siteConfig.cityState = await promptWithDefault(rl, 'City, ST', siteConfig.cityState);
      siteConfig.timezone = await promptWithDefault(rl, 'IANA timezone (e.g. America/New_York, America/Chicago)', siteConfig.timezone);
      siteConfig.origin = (await promptWithDefault(rl, 'Production origin URL', siteConfig.origin)).replace(/\/+$/, '');
      const originHost = new URL(siteConfig.origin).host;
      siteConfig.mailFrom = await promptWithDefault(rl, 'Sending email address (verified in Cloudflare Email Sending)', `hello@${originHost}`);
      siteConfig.mailFromName = siteConfig.name;
      siteConfig.vapidSubject = `mailto:${siteConfig.mailFrom}`;
      if (siteConfig.podcast) {
        siteConfig.podcast.title = siteConfig.name;
        siteConfig.podcast.ownerName = siteConfig.name;
        siteConfig.podcast.ownerEmail = siteConfig.mailFrom;
      }
      const centerStr = await promptWithDefault(rl, 'Map center lat,lng', siteConfig.location.center.join(','));
      const [latStr, lngStr] = centerStr.split(',').map((v) => parseFloat(v.trim()));
      if (Number.isFinite(latStr) && Number.isFinite(lngStr)) {
        siteConfig.location.center = [latStr, lngStr];
        siteConfig.geo.center = [latStr, lngStr];
        siteConfig.telemetry.lat = latStr;
        siteConfig.telemetry.lon = lngStr;
      }
      siteConfig.telemetry.timezone = siteConfig.timezone;

      fs.writeFileSync(configPath, JSON.stringify(siteConfig, null, 2) + '\n');
      console.log('Saved site.config.json.');
    }

    console.log('\n[1/6] Building site assets and typed Worker config...');
    buildSite({ configPath: 'site.config.json', outDir: '.' });

    console.log('\n[2/6] Generating SESSION_SECRET and P-256 VAPID keys (.dev.vars)...');
    const devResult = ensureLocalDevVars(false);
    console.log(devResult.created ? 'Created .dev.vars with fresh SESSION_SECRET and VAPID keys.' : 'Kept existing .dev.vars secrets.');

    const workerName = slugify(await promptWithDefault(rl, '\nCloudflare Worker name', siteConfig.slug));
    const dbName = slugify(await promptWithDefault(rl, 'Cloudflare D1 database name', `${workerName}-db`));
    const customDomain = (await rl.question('Custom domain for Cloudflare route (leave blank for *.workers.dev): ')).trim();

    writeWranglerConfig({ name: workerName, dbName, databaseId: '', customDomain, siteConfig });
    runWrangler(['types', '-c', 'wrangler.jsonc', '--strict-vars=false']);

    console.log('\n[3/6] Applying local D1 migrations...');
    runWrangler(['d1', 'migrations', 'apply', 'DB', '--local', '-y']);

    const addLocalAdmin = await promptYesNo(rl, 'Bootstrap a local admin user for `npm run dev`?', true);
    if (addLocalAdmin) {
      const aName = await promptWithDefault(rl, 'Local admin full name', 'Alex Rivera');
      const aEmail = await promptWithDefault(rl, 'Local admin email', 'admin@example.org');
      const aAddr = await promptWithDefault(rl, 'Local admin street address', siteConfig.seasonal.addressPlaceholder?.replace(/^e\.g\.\s*/i, '') || '118 Oakridge Way');
      bootstrapAdmin({ name: aName, email: aEmail, address: aAddr, role: 'admin', local: true });
    }

    console.log('\n[4/6] Checking Cloudflare account authentication...');
    const auth = checkCloudflareAuth();
    if (!auth.loggedIn) {
      console.log('Not authenticated with Wrangler yet. Run `npx wrangler login` when ready for cloud provisioning.');
      console.log('Local development is ready right now: run `npm run dev`.\n');
      return;
    }

    const doRemote = await promptYesNo(rl, 'Create/link remote Cloudflare D1 database, upload secrets, and deploy now?', false);
    if (!doRemote) {
      console.log('Skipped remote provisioning. Run `npm run dev` for local preview or re-run `npm run setup` when ready to deploy.');
      return;
    }

    let databaseId = '';
    const existingListRaw = runWrangler(['d1', 'list', '--json'], { capture: true });
    try {
      const existingDbs = JSON.parse(existingListRaw);
      const found = Array.isArray(existingDbs) ? existingDbs.find((d) => d.name === dbName) : null;
      if (found && found.uuid) {
        databaseId = found.uuid;
        console.log(`Found existing D1 database ${dbName} (${databaseId}).`);
      }
    } catch {
      // Ignore JSON parse fallback
    }

    if (!databaseId) {
      console.log(`Creating remote D1 database "${dbName}"...`);
      runWrangler(['d1', 'create', dbName]);
      const refreshedRaw = runWrangler(['d1', 'list', '--json'], { capture: true });
      const refreshed = JSON.parse(refreshedRaw);
      const created = Array.isArray(refreshed) ? refreshed.find((d) => d.name === dbName) : null;
      if (!created?.uuid) {
        throw new Error(`Could not resolve UUID for created D1 database "${dbName}"`);
      }
      databaseId = created.uuid;
    }

    writeWranglerConfig({ name: workerName, dbName, databaseId, customDomain, siteConfig });

    console.log('\n[5/6] Applying remote D1 migrations & uploading secrets...');
    runWrangler(['d1', 'migrations', 'apply', 'DB', '--remote', '-y']);

    for (const key of ['SESSION_SECRET', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) {
      console.log(`Uploading secret ${key}...`);
      runWrangler(['secret', 'put', key], { input: `${devResult.vars[key]}\n` });
    }

    const mailDomain = siteConfig.mailFrom.split('@')[1];
    if (mailDomain && !mailDomain.endsWith('.example.org')) {
      console.log(`\nChecking Cloudflare Email Sending onboarding for ${mailDomain}...`);
      const enableEmail = await promptYesNo(rl, `Run \`wrangler email sending enable ${mailDomain}\` now?`, true);
      if (enableEmail) {
        spawnSync(WRANGLER, ['email', 'sending', 'enable', mailDomain], { cwd: ROOT, stdio: 'inherit' });
      }
      console.log('Reminder: confirm SPF, DKIM, and DMARC TXT records in Cloudflare DNS for reliable inbox delivery.');
    }

    console.log('\n[6/6] Deploying Worker...');
    runWrangler(['deploy']);

    const addRemoteAdmin = await promptYesNo(rl, 'Bootstrap your first production admin resident in remote D1?', true);
    if (addRemoteAdmin) {
      const rName = await rl.question('Production admin full name: ');
      const rEmail = await rl.question('Production admin email: ');
      const rAddr = await rl.question('Production admin street address: ');
      const rPhone = await rl.question('Production admin phone (optional): ');
      bootstrapAdmin({ name: rName, email: rEmail, address: rAddr, phone: rPhone, role: 'admin', remote: true });
    }

    console.log(`\nSetup complete! Visit ${siteConfig.origin} and sign in with your admin email.`);
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});
