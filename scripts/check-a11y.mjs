#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessChrome } from './lib/cdp.mjs';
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hoa-a11y-'));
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
    ['dev', '-c', wranglerCfgPath, '--env-file', devVarsPath, '--local', '--persist-to', persistDir, '--port', String(port), '--ip', '127.0.0.1'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const baseUrl = `http://127.0.0.1:${port}`;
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
  throw new Error('wrangler dev failed to boot for a11y test');
}

async function main() {
  const axeSource = fs.readFileSync(path.join(ROOT, 'node_modules', 'axe-core', 'axe.min.js'), 'utf8');
  const srv = await startTempWorker();
  const chrome = await launchHeadlessChrome();

  const violations = [];
  try {
    await chrome.setViewport(1280, 900);
    await chrome.navigate(`${srv.baseUrl}/`);
    await chrome.evaluate('document.fonts && document.fonts.ready');
    await chrome.evaluate(axeSource);

    const tabs = ['season', 'map', 'answers', 'alerts'];
    const themes = ['light', 'dark'];

    for (const theme of themes) {
      await chrome.evaluate(`for (let i = 0; i < 3 && document.documentElement.dataset.themePref !== '${theme}'; i++) document.getElementById('theme-cycle-btn').click();`);
      await chrome.evaluate(`document.getAnimations().forEach((a) => { try { a.finish(); } catch {} });`);
      await new Promise((r) => setTimeout(r, 150));
      for (const tab of tabs) {
        await chrome.evaluate(`document.getElementById('tab-${tab}').click();`);
        await chrome.evaluate(`document.getAnimations().forEach((a) => { try { a.finish(); } catch {} });`);
        await new Promise((r) => setTimeout(r, 150));
        await chrome.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
        const res = await chrome.evaluate(`
          axe.run(document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
            exclude: [['.maplibregl-canvas-container'], ['.maplibregl-ctrl-attrib']]
          }).then(r => r.violations.map(v => ({
            id: v.id,
            impact: v.impact,
            description: v.description,
            nodes: v.nodes.map(n => n.target.join(' '))
          })))
        `);
        if (Array.isArray(res) && res.length > 0) {
          for (const v of res) {
            violations.push({ theme, tab, ...v });
          }
        }
      }
    }

    // Check mobile viewport + sign-in modal open
    await chrome.setViewport(390, 844);
    await chrome.evaluate(`for (let i = 0; i < 3 && document.documentElement.dataset.themePref !== 'light'; i++) document.getElementById('theme-cycle-btn').click();`);
    await chrome.evaluate(`document.getElementById('tab-season').click();`);
    await chrome.evaluate(`document.getElementById('auth-btn').click();`);
    await chrome.evaluate(`document.getAnimations().forEach((a) => { try { a.finish(); } catch {} });`);
    await new Promise((r) => setTimeout(r, 200));
    await chrome.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const modalViolations = await chrome.evaluate(`
      axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }
      }).then(r => r.violations.map(v => ({
        id: v.id,
        impact: v.impact,
        description: v.description,
        nodes: v.nodes.map(n => n.target.join(' '))
      })))
    `);
    for (const v of modalViolations || []) {
      violations.push({ theme: 'light', tab: 'modal-mobile', ...v });
    }

    if (violations.length > 0) {
      console.error('Accessibility violations found:\n' + JSON.stringify(violations, null, 2));
      process.exit(1);
    }
    console.log('axe-core WCAG 2.2 AA check passed across light/dark themes, all 4 tabs, and mobile modal.');
  } finally {
    await chrome.close();
    await srv.cleanup();
  }
}

main().catch((err) => {
  console.error('a11y check failed:', err);
  process.exit(1);
});
