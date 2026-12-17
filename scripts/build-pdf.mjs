#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchHeadlessChrome } from './lib/cdp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const dirArgIdx = process.argv.indexOf('--public-dir');
const PUBLIC_DIR = dirArgIdx >= 0 && process.argv[dirArgIdx + 1]
  ? path.resolve(process.argv[dirArgIdx + 1])
  : path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf',
};

async function main() {
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');
    const filePath = path.resolve(PUBLIC_DIR, rel);
    if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const outPdf = path.join(PUBLIC_DIR, 'Fridge-Sheet-Sample-Print.pdf');
  const chrome = await launchHeadlessChrome();
  try {
    await chrome.navigate(`http://127.0.0.1:${addr.port}/`);
    await chrome.evaluate(`Promise.all([
      document.fonts ? document.fonts.ready : Promise.resolve(),
      ...Array.from(document.querySelectorAll('.print-only-sheet img')).map((img) => {
        img.loading = 'eager';
        return img.complete && img.naturalWidth > 0 ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; setTimeout(r, 3000); });
      })
    ])`);
    const pdf = await chrome.send('Page.printToPDF', {
      printBackground: true,
      preferCSSPageSize: true,
      paperWidth: 8.5,
      paperHeight: 11,
      displayHeaderFooter: false,
    });
    fs.writeFileSync(outPdf, Buffer.from(pdf.data, 'base64'));
    console.log(`Generated ${path.relative(ROOT, outPdf)} (${fs.statSync(outPdf).size} bytes)`);
  } finally {
    await chrome.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
