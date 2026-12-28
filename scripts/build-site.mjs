#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderQrSvg } from './lib/qr-svg.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { config: process.env.SITE_CONFIG || 'site.config.json', outDir: '.' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) args.config = argv[++i];
    else if (argv[i] === '--out-dir' && argv[i + 1]) args.outDir = argv[++i];
  }
  return args;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function camelToCssVar(key) {
  return '--' + key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
}

function interpolate(str, vars) {
  return String(str).replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k) =>
    vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`
  );
}

function stripHtmlForSchema(html) {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&middot;/g, '·')
    .replace(/&ndash;/g, '-')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function escapeVcard(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

export function buildContactsVcard(config) {
  const safeSlug = String(config.slug || 'neighborhood').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'neighborhood';
  const fileName = `${safeSlug}-contacts.vcf`;
  const siteName = String(config.name || 'Neighborhood').trim();
  const mgmtName = String(config.contacts?.managementName || '').trim().toLowerCase();
  const mgmtPhoneDigits = String(config.contacts?.managementPhone || '').replace(/\D/g, '');
  const mgmtEmail = String(config.contacts?.managementEmail || '').trim();
  const portalUrl = String(config.officialPortal?.feedUrl || '').trim();

  const phoneEntries = (config.contacts?.whoToCall || []).filter(
    (c) => typeof c?.href === 'string' && /^tel:/i.test(c.href.trim())
  );

  const cards = phoneEntries.map((c) => {
    const org = String(c.org || '').trim();
    const sub = String(c.sub || '').trim();
    const phone = String(c.label || c.href.replace(/^tel:/i, '')).trim();
    const phoneDigits = String(c.href || '').replace(/\D/g, '');
    const isMgmt =
      (mgmtPhoneDigits && phoneDigits === mgmtPhoneDigits) ||
      (mgmtName && org.toLowerCase() === mgmtName);

    const noteParts = [siteName];
    if (sub) noteParts.push(sub);
    if (isMgmt && portalUrl) noteParts.push(`Portal: ${portalUrl}`);

    const lines = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'N:;;;;',
      `FN:${escapeVcard(org)}`,
      `ORG:${escapeVcard(org)}`,
      'X-ABShowAs:COMPANY',
      `TEL;TYPE=WORK,VOICE:${phone}`,
    ];
    if (isMgmt && mgmtEmail) {
      lines.push(`EMAIL;TYPE=INTERNET,WORK:${mgmtEmail}`);
    }
    if (c.orgUrl && /^https?:\/\//i.test(String(c.orgUrl).trim())) {
      lines.push(`URL:${String(c.orgUrl).trim()}`);
    }
    lines.push(`NOTE:${escapeVcard(noteParts.join(' · '))}`);
    lines.push(`CATEGORIES:${escapeVcard(siteName)}`);
    lines.push('END:VCARD');
    return lines.join('\r\n');
  });

  const vcf = cards.length > 0 ? `${cards.join('\r\n')}\r\n` : '';
  return { vcf, count: cards.length, fileName };
}

function buildJsonLdScript(config) {
  const origin = String(config.origin || '').replace(/\/+$/, '');
  const graph = [
    {
      '@type': 'WebSite',
      '@id': `${origin}/#website`,
      name: config.name,
      url: `${origin}/`,
      description: `Neighbor guide, seasonal updates, public map, and FAQ for ${config.name} in ${config.cityState}.`,
      inLanguage: config.languages || ['en'],
    },
    {
      '@type': 'Organization',
      '@id': `${origin}/#organization`,
      name: config.name,
      url: `${origin}/`,
      sameAs: [config.officialPortal?.feedUrl].filter(Boolean),
      contactPoint: (config.contacts?.whoToCall || [])
        .filter((c) => typeof c.href === 'string' && c.href.startsWith('tel:'))
        .map((c) => ({
          '@type': 'ContactPoint',
          name: `${c.org} (${c.sub})`,
          telephone: c.label,
          contactType: c.sub,
        })),
    },
    {
      '@type': 'FAQPage',
      '@id': `${origin}/#faq`,
      mainEntity: (config.faq?.items || []).map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: {
          '@type': 'Answer',
          text: stripHtmlForSchema(f.bodyHtml),
        },
      })),
    },
  ];
  for (const row of config.seasonal?.fridgeDates || []) {
    const start = row.calendarEvent?.start;
    if (!start) continue;
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(start);
    if (!m) continue;
    graph.push({
      '@type': 'Event',
      name: row.title,
      description: row.desc,
      startDate: `${m[1]}-${m[2]}-${m[3]}`,
      location: {
        '@type': 'Place',
        name: row.calendarEvent?.location || config.cityState,
      },
    });
  }
  const safeJson = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
  return `<script type="application/ld+json">${safeJson}</script>`;
}

function renderTemplate(tmpl, map) {
  return tmpl.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key) =>
    map[key] !== undefined ? String(map[key]) : ''
  );
}

function buildThemeCss(theme) {
  const lines = ['/* Generated by scripts/build-site.mjs from site.config.json */', ':root {'];
  for (const [k, v] of Object.entries(theme.light || {})) {
    lines.push(`  ${camelToCssVar(k)}: ${v};`);
  }
  lines.push('}', '', 'html[data-theme="dark"] {');
  for (const [k, v] of Object.entries(theme.dark || {})) {
    lines.push(`  ${camelToCssVar(k)}: ${v};`);
  }
  lines.push('}', '');
  return lines.join('\n');
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

export function buildSite({ configPath, outDir = '.' } = {}) {
  const resolvedConfig = path.resolve(ROOT, configPath || 'site.config.json');
  if (!fs.existsSync(resolvedConfig)) {
    throw new Error(`Site config not found: ${resolvedConfig}`);
  }
  const config = JSON.parse(fs.readFileSync(resolvedConfig, 'utf8'));
  const engineI18n = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'i18n-engine.json'), 'utf8'));

  for (const reqKey of ['slug', 'name', 'shortName', 'origin', 'mailFrom', 'location', 'geo', 'seasonal', 'faq', 'spots']) {
    if (!config[reqKey]) {
      throw new Error(`Missing required key "${reqKey}" in ${resolvedConfig}`);
    }
  }

  const targetRoot = path.resolve(ROOT, outDir);
  if (targetRoot !== ROOT) {
    fs.mkdirSync(targetRoot, { recursive: true });
    for (const dir of ['src', 'public', 'migrations']) {
      copyDirRecursive(path.join(ROOT, dir), path.join(targetRoot, dir));
    }
    for (const file of ['package.json', 'tsconfig.json', 'worker-configuration.d.ts']) {
      const srcFile = path.join(ROOT, file);
      if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(targetRoot, file));
    }
    // Optional <configDir>/assets overlay (e.g., private/assets/* -> dist/public/assets/*)
    const configDirAssets = path.join(path.dirname(resolvedConfig), 'assets');
    if (fs.existsSync(configDirAssets)) {
      copyDirRecursive(configDirAssets, path.join(targetRoot, 'public', 'assets'));
    }
    const configDirPdf = path.join(path.dirname(resolvedConfig), 'Fridge-Sheet-Sample-Print.pdf');
    if (fs.existsSync(configDirPdf)) {
      fs.copyFileSync(configDirPdf, path.join(targetRoot, 'public', 'Fridge-Sheet-Sample-Print.pdf'));
    }
  }

  const indexTmpl = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
  const swTmpl = fs.readFileSync(path.join(ROOT, 'templates', 'sw.js'), 'utf8');
  const themeInitTmpl = fs.readFileSync(path.join(ROOT, 'templates', 'theme-init.js'), 'utf8');
  const appJsBytes = fs.readFileSync(path.join(ROOT, 'public', 'app.js'));
  const appCssBytes = fs.readFileSync(path.join(ROOT, 'public', 'app.css'));

  const cacheBust = createHash('sha256')
    .update(JSON.stringify(config))
    .update(indexTmpl)
    .update(appJsBytes)
    .update(appCssBytes)
    .update(JSON.stringify(engineI18n))
    .digest('hex')
    .slice(0, 10);

  // 1. src/generated/site-config.ts
  const generatedSrcDir = path.join(targetRoot, 'src', 'generated');
  fs.mkdirSync(generatedSrcDir, { recursive: true });
  const tsConfigContent =
    `// Generated by scripts/build-site.mjs from ${path.relative(ROOT, resolvedConfig)}\n` +
    `import type { SiteConfig } from '../config-types';\n\n` +
    `export const SITE_CONFIG: SiteConfig = ${JSON.stringify(config, null, 2)};\n`;
  fs.writeFileSync(path.join(generatedSrcDir, 'site-config.ts'), tsConfigContent);

  // 2. public/shared/theme.css
  const publicDir = path.join(targetRoot, 'public');
  const sharedDir = path.join(publicDir, 'shared');
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.writeFileSync(path.join(sharedDir, 'theme.css'), buildThemeCss(config.theme || { light: {}, dark: {} }));

  // 3. public/shared/site-geo.js
  fs.writeFileSync(
    path.join(sharedDir, 'site-geo.js'),
    `window.SITE_GEO = ${JSON.stringify(config.geo)};\n`
  );

  // 4. public/shared/site-config.js (safe public client config only)
  const calendarEvents = {};
  for (const row of config.seasonal.fridgeDates || []) {
    if (row.icsKey && row.calendarEvent) {
      calendarEvents[row.icsKey] = {
        t: row.calendarEvent.summary,
        l: row.calendarEvent.location,
        d: row.calendarEvent.description,
        s: row.calendarEvent.start,
        e: row.calendarEvent.end,
      };
    }
  }
  const clientConfig = {
    slug: config.slug,
    name: config.name,
    shortName: config.shortName,
    cityState: config.cityState,
    timezone: config.timezone,
    origin: config.origin,
    storagePrefix: config.storagePrefix || config.slug,
    languages: config.languages || ['en'],
    committees: config.committees || ['Board'],
    officialPortal: config.officialPortal,
    digestEnabled: Boolean(config.digest?.enabled),
    location: {
      center: config.location.center,
      defaultZoom: config.location.defaultZoom ?? 15.8,
      minZoom: config.location.minZoom ?? 13.5,
      maxZoom: config.location.maxZoom ?? 20,
      pinLabelZoom: config.location.pinLabelZoom ?? 16.75,
    },
    telemetry: config.telemetry,
    podcast: {
      enabled: Boolean(config.podcast?.enabled),
      audioUrl: config.podcast?.baselineEpisode?.audioUrl || null,
      durationSeconds: config.podcast?.baselineEpisode?.durationSeconds || 0,
      duration: config.podcast?.baselineEpisode?.duration || '0:00',
      baselineSlug: config.seasonal.slug || config.podcast?.baselineEpisode?.slug || 'winter-2026-update',
    },
    calendarEvents,
    spots: config.spots,
    spotOrder: Object.keys(config.spots || {}),
  };
  fs.writeFileSync(
    path.join(sharedDir, 'site-config.js'),
    `window.SITE_CONFIG = ${JSON.stringify(clientConfig, null, 2)};\n`
  );

  // 5. public/shared/letter-sync.js
  const baseline = config.podcast?.baselineEpisode || {};
  const fallbackParas = (config.seasonal.paragraphs || []).map((p, idx) => ({
    id: p.id || `p${idx}`,
    sig: p.id === 'p6' || idx === (config.seasonal.paragraphs || []).length - 1,
    sents: [{ id: `s${idx}`, s: null, e: null, w: [], html: p.html }],
  }));
  const introCue = baseline.introCue || { start: 0, end: 0, text: { en: '' } };
  const sentenceCues = baseline.sentenceCues || {};
  const letterParas = baseline.letterParas || fallbackParas;
  fs.writeFileSync(
    path.join(sharedDir, 'letter-sync.js'),
    `// Generated by scripts/build-site.mjs\n` +
      `export const INTRO_CUE = ${JSON.stringify(introCue)};\n` +
      `export const SENTENCE_CUES = ${JSON.stringify(sentenceCues)};\n` +
      `export const LETTER_EN_PARAS = ${JSON.stringify(letterParas)};\n`
  );

  // 6. public/shared/i18n.js
  const enabledLangs = Array.isArray(config.languages) && config.languages.length > 0 ? config.languages : ['en'];
  const langMeta = {};
  for (const code of enabledLangs) {
    if (engineI18n.langMeta[code]) langMeta[code] = engineI18n.langMeta[code];
  }
  if (!langMeta.en) langMeta.en = engineI18n.langMeta.en;

  const interpVars = {
    siteName: config.name,
    shortName: config.shortName,
    cityState: config.cityState,
    quietHoursLabel: config.notifications?.quietHoursLabel || '9 PM to 7 AM',
    timezoneLabel: config.notifications?.timezoneLabel || 'local time',
    portalName: config.officialPortal?.name || 'HOA Portal',
    managementName: config.contacts?.managementName || 'Management',
    managementPhone: config.contacts?.managementPhone || '',
  };

  // Build English UI baselines from site.config.json + engine UI strings
  const enUi = {};
  for (const [k, v] of Object.entries(engineI18n.ui.en || {})) {
    enUi[k] = interpolate(v, interpVars);
  }
  enUi.letterTitle = config.seasonal.title;
  enUi.letterDateline = config.seasonal.dateline;
  enUi.photoCaption = config.branding.heroPhoto.caption;
  enUi.photoSeason = config.branding.heroPhoto.season;
  enUi.pastUpdates = config.seasonal.archiveHeading;
  for (const item of config.seasonal.archiveItems || []) {
    enUi[item.id] = item.html;
  }
  const fridgeKeys = ['dateJan1', 'dateAug31', 'dateSpring', 'dateWorkday', 'dateSummer'];
  (config.seasonal.fridgeDates || []).forEach((row, i) => {
    const pfx = fridgeKeys[i] || `fridge${i}`;
    enUi[pfx] = row.whenHtml;
    enUi[`${pfx}Title`] = row.title;
    enUi[`${pfx}Desc`] = row.desc;
  });
  // A site's own tag wording (e.g. "Check the HOA portal") wins over the engine default in English.
  const customTag = (config.seasonal.fridgeDates || []).find((row) => row.tagLabel)?.tagLabel;
  if (customTag) enUi.postsInPortal = customTag;
  (config.contacts?.whoToCall || []).forEach((c, i) => {
    enUi[`phoneCol${i}Org`] = c.org;
    enUi[`phoneCol${i}Sub`] = c.sub;
  });
  for (const [spotId, spot] of Object.entries(config.spots || {})) {
    enUi[`pill${spotId}`] = spot.pillLabel;
  }
  enUi.answersTitle = config.faq.title;
  enUi.answersNoteHtml = config.faq.noteHtml;
  enUi.answersSearchPlaceholder = config.faq.searchPlaceholder;
  enUi.noMatchHtml = config.faq.noMatchHtml;
  enUi.preset1Title = config.notifications.presets.essentials.title;
  enUi.preset1Tag = config.notifications.presets.essentials.tag;
  enUi.preset1Desc = config.notifications.presets.essentials.desc;
  enUi.preset1Cadence = config.notifications.presets.essentials.cadence;
  enUi.preset2Title = config.notifications.presets.balanced.title;
  enUi.preset2Tag = config.notifications.presets.balanced.tag;
  enUi.preset2Desc = config.notifications.presets.balanced.desc;
  enUi.preset2Cadence = config.notifications.presets.balanced.cadence;
  enUi.preset3Title = config.notifications.presets.everything.title;
  enUi.preset3Tag = config.notifications.presets.everything.tag;
  enUi.preset3Desc = config.notifications.presets.everything.desc;
  enUi.preset3Cadence = config.notifications.presets.everything.cadence;
  enUi.footerLeft = config.footer.builtBy;
  enUi.orientationHtml =
    config.footer.orientationHtml ||
    `Neighbor-run guide for <strong>${escapeHtml(config.name)}</strong> &middot; Official billing, forms &amp; rules live on <a href="${escapeHtml(config.officialPortal.feedUrl)}" target="_blank" rel="noopener">${escapeHtml(config.officialPortal.name)} &#8599;</a>`;
  enUi.footerRightHtml =
    `Official notices &amp; rules: <a href="${escapeHtml(config.officialPortal.feedUrl)}" target="_blank" rel="noopener">${escapeHtml(config.officialPortal.name)}</a>` +
    (config.podcast?.enabled ? ` &middot; <a href="/podcast.xml">Podcast RSS</a>` : '') +
    ` &middot; ${config.contacts.managementUrl ? `<a href="${escapeHtml(config.contacts.managementUrl)}" target="_blank" rel="noopener">${escapeHtml(config.contacts.managementShortName)}</a>` : escapeHtml(config.contacts.managementShortName)}: <a href="tel:${escapeHtml(config.contacts.managementPhone.replace(/\D/g, ''))}">${escapeHtml(config.contacts.managementPhone)}</a>`;

  const uiStrings = { en: enUi };
  const letterTranslations = {};
  const qaTranslations = {};
  const spotsTranslations = {};

  for (const code of enabledLangs) {
    if (code === 'en') continue;
    const engineLoc = engineI18n.ui[code] || {};
    const siteLoc = (config.translations && config.translations[code]) || {};
    const merged = { ...enUi };
    for (const [k, v] of Object.entries(engineLoc)) {
      merged[k] = interpolate(v, interpVars);
    }
    for (const [k, v] of Object.entries(siteLoc.ui || {})) {
      merged[k] = v;
    }
    uiStrings[code] = merged;
    if (siteLoc.letter) letterTranslations[code] = siteLoc.letter;
    if (siteLoc.faq) qaTranslations[code] = siteLoc.faq;
    if (siteLoc.spots) spotsTranslations[code] = siteLoc.spots;
  }

  fs.writeFileSync(
    path.join(sharedDir, 'i18n.js'),
    `// Generated by scripts/build-site.mjs\n` +
      `export const LANG_META = ${JSON.stringify(langMeta)};\n` +
      `export const UI_STRINGS = ${JSON.stringify(uiStrings)};\n` +
      `export const LETTER_TRANSLATIONS = ${JSON.stringify(letterTranslations)};\n` +
      `export const QA_TRANSLATIONS = ${JSON.stringify(qaTranslations)};\n` +
      `export const SPOTS_TRANSLATIONS = ${JSON.stringify(spotsTranslations)};\n`
  );

  // 7. public/manifest.webmanifest
  const manifestIcons = [
    { src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    { src: config.branding.appleTouchIcon, sizes: '180x180', type: 'image/png', purpose: 'any' },
    { src: config.branding.favicon, sizes: '64x64', type: 'image/png', purpose: 'any' },
  ];
  const manifest = {
    id: '/',
    name: config.name,
    short_name: config.shortName,
    description: `Neighborhood updates, interactive map, resident directory, and low-fatigue alerts for ${config.name} in ${config.cityState}.`,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: config.theme?.themeColor || '#0C3B60',
    theme_color: config.theme?.themeColor || '#0C3B60',
    icons: manifestIcons,
  };
  fs.writeFileSync(path.join(publicDir, 'manifest.webmanifest'), JSON.stringify(manifest, null, 2) + '\n');

  // 8. public/sw.js & public/theme-init.js
  fs.writeFileSync(
    path.join(publicDir, 'sw.js'),
    renderTemplate(swTmpl, {
      SITE_NAME_JSON: JSON.stringify(config.name),
      SW_TAG_JSON: JSON.stringify(`${config.slug}-update`),
      APPLE_TOUCH_ICON_JSON: JSON.stringify(config.branding.appleTouchIcon),
      FAVICON_JSON: JSON.stringify(config.branding.favicon),
    })
  );
  fs.writeFileSync(
    path.join(publicDir, 'theme-init.js'),
    renderTemplate(themeInitTmpl, {
      THEME_STORAGE_KEY_JSON: JSON.stringify(`${config.storagePrefix || config.slug}_theme`),
      SIZE_STORAGE_KEY_JSON: JSON.stringify(`${config.storagePrefix || config.slug}_size`),
    })
  );

  // 9. public/index.html
  const originHost = new URL(config.origin).host;
  const podcastProtoUrl = `podcast://${originHost}/podcast.xml`;
  const podcastFeedUrl = `${String(config.origin || '').replace(/\/+$/, '')}/podcast.xml`;
  const podcastAppleUrl = config.podcast?.appleUrl ? String(config.podcast.appleUrl).trim() : '';
  const applePodcastAttrs = podcastAppleUrl
    ? `href="${escapeHtml(podcastAppleUrl)}" target="_blank" rel="noopener"`
    : `href="${escapeHtml(podcastProtoUrl)}" data-apple-podcast-rss`;
  const hasAudio = Boolean(config.podcast?.enabled && baseline.audioUrl);
  const audioDurClock = baseline.duration || '01:00';
  const audioDurSec = Math.round(baseline.durationSeconds || 60);

  const primaryLang = langMeta[enabledLangs[0]] || langMeta.en || { short: 'EN', native: 'English' };
  const langMenuHtml =
    enabledLangs.length > 1
      ? `      <div class="lang-menu-wrap">\n` +
        `        <button class="lang-btn" type="button" id="lang-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="lang-menu" aria-label="${escapeHtml(`${primaryLang.short}, Language: ${primaryLang.native}`)}">\n` +
        `          <span id="lang-btn-code">${escapeHtml(primaryLang.short)}</span><span class="sr-only" id="lang-btn-sr"> (Language: ${escapeHtml(primaryLang.native)})</span>\n` +
        `          <span class="lang-caret" aria-hidden="true">&#9662;</span>\n` +
        `        </button>\n` +
        `        <div class="lang-menu" id="lang-menu" role="menu" aria-label="Choose language" hidden>\n` +
        enabledLangs
          .filter((c) => langMeta[c])
          .map(
            (c, i) =>
              `          <button class="lang-opt" type="button" role="menuitemradio" aria-checked="${i === 0 ? 'true' : 'false'}" data-lang="${escapeHtml(c)}"><span>${escapeHtml(langMeta[c].native)}</span><span class="lang-opt-code">${escapeHtml(c.toUpperCase())}</span></button>`
          )
          .join('\n') +
        `\n        </div>\n      </div>`
      : '';

  const audioElementHtml = hasAudio
    ? `<audio id="letter-audio" src="${escapeHtml(baseline.audioUrl)}" preload="none"></audio>`
    : '';

  const audioPlayerHtml = hasAudio
    ? `            <div class="listen-slot" id="listen-slot">\n` +
      `              <div class="listen-box" id="audio-player" role="region" aria-label="Audio briefing player">\n` +
      `                <button class="play-btn" type="button" id="play-toggle">\n` +
      `                  <svg class="ico ico--sm" aria-hidden="true"><use id="play-ico" href="#ico-play"/></svg>\n` +
      `                  <span id="play-label" data-i18n="listen">Listen</span>\n` +
      `                </button>\n` +
      `                <div class="audio-bar-hit" id="audio-bar" role="slider" tabindex="0" aria-label="Seek audio briefing" aria-valuemin="0" aria-valuemax="${audioDurSec}" aria-valuenow="0" aria-valuetext="0:00 of ${escapeHtml(audioDurClock)}" title="Seek audio">\n` +
      `                  <div class="audio-bar-wrap"><div class="audio-bar-fill" id="audio-fill"></div></div>\n` +
      `                </div>\n` +
      `                <span class="audio-clock" id="audio-clock" aria-hidden="true">0:00 / ${escapeHtml(audioDurClock)}</span>\n` +
      `                <div class="audio-actions">\n` +
      `                  <button class="speed-btn" type="button" id="speed-btn" aria-label="Playback speed: 1x. Tap to change." title="Change playback speed">1x</button>\n` +
      `                  <button class="follow-btn" type="button" id="follow-toggle" aria-pressed="false" data-i18n="followOff" hidden>Follow text</button>\n` +
      `                  <button class="player-dismiss-btn" type="button" id="player-dismiss-btn" aria-label="Return player to top" title="Return player to top" hidden>&times;</button>\n` +
      `                </div>\n` +
      `              </div>\n` +
      `            </div>\n` +
      `            <div class="audio-intro-cue" id="audio-intro-cue" role="status" aria-live="polite" hidden></div>\n` +
      `            <div class="audio-meta-row">\n` +
      `              <span id="audio-meta-note" data-i18n="audioNoteEn">AI-voiced briefing</span>\n` +
      `              <span class="podcast-links">\n` +
      `                <a class="pod-chip" ${applePodcastAttrs}><svg class="ico ico--sm" aria-hidden="true"><use href="#ico-apple-podcasts"/></svg><span data-i18n="applePodcasts">Apple Podcasts</span></a>\n` +
      `                <button class="pod-chip" type="button" data-copy-rss><svg class="ico ico--sm" aria-hidden="true"><use href="#ico-rss"/></svg><span data-i18n="copyRss">Podcast link</span></button>\n` +
      `              </span>\n` +
      `            </div>\n` +
      `            <div class="podcast-copy-note" id="podcast-copy-note" role="status" aria-live="polite" hidden></div>`
    : '';

  const letterParasHtml = (config.seasonal.paragraphs || [])
    .map((p, idx, arr) => {
      const cls = p.id === 'p6' || idx === arr.length - 1 ? ' class="letter-sig"' : '';
      return `            <p${cls}>${p.html}</p>`;
    })
    .join('\n');

  const archiveItemsHtml = (config.seasonal.archiveItems || [])
    .map((it) => `              <li data-i18n-html="${escapeHtml(it.id)}">${it.html}</li>`)
    .join('\n');

  const fridgeRowsHtml = (config.seasonal.fridgeDates || [])
    .map((row, idx) => {
      const k = fridgeKeys[idx] || `fridge${idx}`;
      const calCell = row.icsKey
        ? `<button class="cal-btn" type="button" data-ics="${escapeHtml(row.icsKey)}" data-i18n="addToCal">Add to calendar</button>`
        : `<a class="tba-tag" href="${escapeHtml(config.officialPortal.feedUrl)}" target="_blank" rel="noopener" data-i18n="postsInPortal">${escapeHtml(row.tagLabel || `Check ${config.officialPortal.name}`)}</a>`;
      const copyAddrHtml = row.copyAddress
        ? `\n                  <button class="copy-addr-btn" type="button" data-copy-text="${escapeHtml(row.copyAddress)}" data-i18n="copyMailAddr">Copy mailing address</button>`
        : '';
      return (
        `              <tr>\n` +
        `                <th scope="row" class="col-when" data-i18n-html="${k}">${row.whenHtml}</th>\n` +
        `                <td class="col-what">\n` +
        `                  <strong data-i18n="${k}Title">${escapeHtml(row.title)}</strong>\n` +
        `                  <span data-i18n="${k}Desc">${escapeHtml(row.desc)}</span>${copyAddrHtml}\n` +
        `                </td>\n` +
        `                <td class="col-cal">${calCell}</td>\n` +
        `              </tr>`
      );
    })
    .join('\n');

  const whoToCallHtml = (config.contacts.whoToCall || [])
    .map((c, idx) => {
      const ext = c.external ? ' target="_blank" rel="noopener"' : '';
      const orgAttr = c.external ? ` data-i18n="phoneCol${idx}Org"` : '';
      const orgInner = c.orgUrl
        ? `<a href="${escapeHtml(c.orgUrl)}" target="_blank" rel="noopener">${escapeHtml(c.org)}</a>`
        : escapeHtml(c.org);
      return `            <div class="phone-row"><span class="phone-org"><strong${orgAttr}>${orgInner}</strong><small data-i18n="phoneCol${idx}Sub">${escapeHtml(c.sub)}</small></span><a href="${escapeHtml(c.href)}"${ext}>${escapeHtml(c.label)}</a></div>`;
    })
    .join('\n');

  const contactsVcard = buildContactsVcard(config);
  if (contactsVcard.count > 0) {
    fs.writeFileSync(path.join(publicDir, 'contacts.vcf'), contactsVcard.vcf, 'utf8');
  }
  const contactsSaveBarHtml =
    contactsVcard.count > 0
      ? `          <div class="phone-save-bar">\n` +
        `            <a class="phone-save-btn" id="save-contacts-btn" href="/contacts.vcf" data-save-contacts data-contacts-count="${contactsVcard.count}" data-contacts-file="${escapeHtml(contactsVcard.fileName)}" data-i18n="saveContactsBtn">${escapeHtml(enUi.saveContactsBtn)}</a>\n` +
        `            <span class="phone-save-hint" data-i18n="saveContactsHint">${escapeHtml(enUi.saveContactsHint)}</span>\n` +
        `          </div>`
      : '';

  const mapPillsHtml = Object.entries(config.spots || {})
    .map(([spotId, spot]) => {
      const swatch = spot.num ? `<span class="swatch" style="background:${escapeHtml(spot.color)}"></span>` : '';
      return `          <button class="pill-btn" type="button" data-pick="${escapeHtml(spotId)}">${swatch}<span data-i18n="pill${escapeHtml(spotId)}">${escapeHtml(spot.pillLabel)}</span></button>`;
    })
    .join('\n');

  const dirFiltersHtml = [
    `              <button class="dir-chip" type="button" data-dfilter="all" aria-pressed="true" id="dir-all-chip" data-i18n="dirAllHomes">All homes</button>`,
    ...(config.committees || []).map(
      (c) => `              <button class="dir-chip" type="button" data-dfilter="${escapeHtml(c)}" aria-pressed="false">${escapeHtml(c)}</button>`
    ),
  ].join('\n');

  const committeeOptionsHtml = [
    `            <option value="">None</option>`,
    ...(config.committees || []).map(
      (c) => `            <option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`
    ),
  ].join('\n');

  const faqItemsHtml = (config.faq.items || [])
    .map((item) => {
      const openAttr = item.defaultOpen ? ' open' : '';
      return (
        `      <details class="qa-item"${openAttr}>\n` +
        `        <summary><span class="qa-summary-left"><span class="qa-ico" aria-hidden="true"><img class="ico ico--lg" src="/assets/icons/${escapeHtml(item.icon)}.webp" width="28" height="28" loading="lazy" decoding="async" alt=""></span><span>${escapeHtml(item.q)}</span></span></summary>\n` +
        `        <div class="qa-body">\n          ${item.bodyHtml}\n        </div>\n` +
        `      </details>`
      );
    })
    .join('\n\n');

  const presetsHtml = [
    ['essentials', 'preset1', false],
    ['balanced', 'preset2', true],
    ['everything', 'preset3', false],
  ]
    .map(([key, pfx, pressed]) => {
      const p = config.notifications.presets[key];
      return (
        `          <button class="preset-card" type="button" data-preset="${key}" aria-pressed="${pressed}">\n` +
        `            <div class="preset-head">\n` +
        `              <span class="preset-title" data-i18n="${pfx}Title">${escapeHtml(p.title)}</span>\n` +
        `              <span class="preset-tag" data-i18n="${pfx}Tag">${escapeHtml(p.tag)}</span>\n` +
        `            </div>\n` +
        `            <p class="preset-desc" data-i18n="${pfx}Desc">${escapeHtml(p.desc)}</p>\n` +
        `            <span class="preset-cadence" data-i18n="${pfx}Cadence">${escapeHtml(p.cadence)}</span>\n` +
        `          </button>`
      );
    })
    .join('\n');

  const podcastCardHtml = config.podcast?.enabled
    ? `        <section class="card card--tight">\n` +
      `          <div class="rail-head">\n` +
      `            <h2><svg class="ico ico--md" aria-hidden="true"><use href="#ico-apple-podcasts"/></svg><span data-i18n="podcastCardTitle">Listen in your podcast app</span></h2>\n` +
      `          </div>\n` +
      `          <p style="font-size:0.92rem;color:var(--body);margin-bottom:14px;" data-i18n="podcastCardDesc">${escapeHtml(enUi.podcastCardDesc)}</p>\n` +
      `          <div class="podcast-links">\n` +
      `            <a class="btn-portal" ${applePodcastAttrs}><svg class="ico" aria-hidden="true"><use href="#ico-apple-podcasts"/></svg><span data-i18n="applePodcasts">Apple Podcasts</span></a>\n` +
      `            <button class="btn-ghost" type="button" data-copy-rss><svg class="ico" aria-hidden="true"><use href="#ico-rss"/></svg><span data-i18n="copyRssFeed">Copy podcast link</span></button>\n` +
      `          </div>\n` +
      `          <div class="podcast-copy-note" id="alerts-podcast-note" role="status" aria-live="polite" hidden></div>\n` +
      `        </section>`
    : '';

  const printOriginHost = String(config.origin || 'https://example.org').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const printContacts = [...(config.contacts.whoToCall || [])];
  if (config.contacts.managementEmail && !printContacts.some((c) => String(c.label).includes(config.contacts.managementEmail))) {
    printContacts.splice(1, 0, {
      org: `${config.contacts.managementShortName || config.contacts.managementName} Email`,
      orgUrl: config.contacts.managementUrl,
      sub: 'Payment plans & general HOA questions',
      label: config.contacts.managementEmail,
      href: `mailto:${config.contacts.managementEmail}`,
    });
  }
  const qrSvgHtml = renderQrSvg(config.origin || 'https://example.org', {
    color: config.theme?.light?.['--navy'] || '#0C3B60',
    ariaLabel: `QR code for ${printOriginHost}`,
  });
  const printSheetHtml =
    `  <div class="po-head">\n` +
    `    <div class="po-brand">\n` +
    `      <img class="po-logo" src="${escapeHtml(config.branding.logoLight)}" alt="${escapeHtml(config.name)}">\n` +
    `      <div class="po-brand-meta">\n` +
    `        <span class="po-brand-city">${escapeHtml(config.cityStateLong || config.cityState)}</span>\n` +
    `        <span class="po-brand-edition">${escapeHtml(config.seasonal.badge || 'Seasonal Reference')}</span>\n` +
    `      </div>\n` +
    `    </div>\n` +
    `    <div class="po-head-right">\n` +
    `      <span class="po-sheet-title">Neighborhood Reference Sheet</span>\n` +
    `      <span class="po-domain-pill"><a href="${escapeHtml(config.origin || 'https://example.org')}">${escapeHtml(printOriginHost)}</a></span>\n` +
    `    </div>\n` +
    `  </div>\n` +
    `  <div class="po-sec">\n` +
    `    <h2>Upcoming dates</h2>\n` +
    `    <div class="po-dates">\n` +
    (config.seasonal.fridgeDates || [])
      .slice(0, 4)
      .map(
        (d) =>
          `      <div class="po-date-row">\n` +
          `        <div class="po-when-badge">${d.whenHtml}</div>\n` +
          `        <div class="po-date-body"><strong>${escapeHtml(d.title)}</strong><p>${escapeHtml(d.desc)}</p></div>\n` +
          `      </div>`
      )
      .join('\n') +
    `\n    </div>\n  </div>\n` +
    `  <div class="po-sec">\n` +
    `    <h2>Who to call</h2>\n` +
    `    <div class="po-phones">\n` +
    printContacts
      .slice(0, 8)
      .map((c) => {
        const cleanVal = String(c.label || '').replace(/\s*↗$/, '');
        const smCls = cleanVal.length > 18 ? ' po-phone-val--sm' : '';
        const orgHtml = c.orgUrl ? `<a href="${escapeHtml(c.orgUrl)}">${escapeHtml(c.org)}</a>` : escapeHtml(c.org);
        const valHtml = c.href ? `<a href="${escapeHtml(c.href)}">${escapeHtml(cleanVal)}</a>` : escapeHtml(cleanVal);
        return (
          `      <div class="po-phone-card">\n` +
          `        <div class="po-phone-top"><span class="po-phone-org">${orgHtml}</span><span class="po-phone-val${smCls}">${valHtml}</span></div>\n` +
          `        <span class="po-phone-sub">${escapeHtml(c.sub)}</span>\n` +
          `      </div>`
        );
      })
      .join('\n') +
    `\n    </div>\n  </div>\n` +
    `  <div class="po-sec">\n` +
    `    <h2>Good to know this season</h2>\n` +
    `    <ol class="po-takeaways">\n` +
    (config.seasonal.printTakeaways || [])
      .map((t, i) => `      <li><span class="po-num">${i + 1}</span><span>${escapeHtml(t)}</span></li>`)
      .join('\n') +
    `\n    </ol>\n  </div>\n` +
    `  <div class="po-bottom-grid">\n` +
    `    <div class="po-info-card">\n` +
    `      <h3>Quick reference &amp; portal</h3>\n` +
    `      <p class="po-info-item"><strong>Official billing &amp; forms:</strong> Log in directly at ${escapeHtml(config.officialPortal.shortUrl)} (${escapeHtml(config.officialPortal.name)}) for dues statements, ARC forms, and signed board minutes.</p>\n` +
    `      <p class="po-info-item"><strong>Management office:</strong> ${escapeHtml(config.contacts.managementName)} &middot; ${escapeHtml(config.contacts.managementPhone)}${config.contacts.managementEmail ? ` &middot; ${escapeHtml(config.contacts.managementEmail)}` : ''}.</p>\n` +
    `      <p class="po-info-item"><strong>Low-noise alerts:</strong> Choose essentials, seasonal, or everything at ${escapeHtml(printOriginHost)} (non-urgent notifications pause overnight, ${escapeHtml(config.notifications.quietHoursLabel)}).</p>\n` +
    `    </div>\n` +
    `    <div class="po-qr-card">\n` +
    `      ${qrSvgHtml}\n` +
    `      <div class="po-qr-copy">\n` +
    `        <span class="po-qr-domain"><a href="${escapeHtml(config.origin || 'https://example.org')}">${escapeHtml(printOriginHost)}</a></span>\n` +
    `        <span class="po-qr-sub">Scan for live neighborhood tools</span>\n` +
    `        <ul class="po-qr-list">\n` +
    `          <li>Live local weather &amp; trail wind</li>\n` +
    `          <li>Audio briefing &amp; podcast RSS</li>\n` +
    `          <li>Map &amp; opt-in neighbor directory</li>\n` +
    `          <li>Low-noise alerts (${(config.languages || ['en']).length} languages)</li>\n` +
    `        </ul>\n` +
    `        <span class="po-qr-foot">Free · Private directory behind sign-in</span>\n` +
    `      </div>\n` +
    `    </div>\n` +
    `  </div>\n` +
    `  <div class="po-foot">\n` +
    `    <span>${escapeHtml(config.footer.printBy)}</span>\n` +
    `    <span>Official notices: <strong>${escapeHtml(config.officialPortal.shortUrl)}</strong></span>\n` +
    `  </div>`;

  const firstSpot = Object.values(config.spots || {})[0];
  const indexHtml = renderTemplate(indexTmpl, {
    CACHE_BUST: cacheBust,
    ROBOTS_META: config.robotsNoindex !== false ? '<meta name="robots" content="noindex, nofollow">' : '',
    THEME_COLOR: escapeHtml(config.theme?.themeColor || '#0C3B60'),
    PAGE_TITLE: escapeHtml(`${config.name} · ${config.cityState}`),
    PODCAST_LINK_TAG: config.podcast?.enabled
      ? `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(config.name)} Audio Updates" href="/podcast.xml">`
      : '',
    JSON_LD_SCRIPT: buildJsonLdScript(config),
    FAVICON: escapeHtml(config.branding.favicon),
    FAVICON_SVG_LINK: config.branding.faviconSvg ? `\n<link rel="icon" type="image/svg+xml" href="${escapeHtml(config.branding.faviconSvg)}">` : '',
    APPLE_TOUCH_ICON: escapeHtml(config.branding.appleTouchIcon),
    BRAND_ARIA_LABEL: escapeHtml(`${config.name}, ${config.cityState}`),
    LOGO_LIGHT: escapeHtml(config.branding.logoLight),
    LOGO_DARK: escapeHtml(config.branding.logoDark),
    CITY_STATE: escapeHtml(config.cityState),
    LANG_MENU_HTML: langMenuHtml,
    WEATHER_BAR_ARIA: escapeHtml(config.telemetry?.weatherBarAriaLabel || `Live ${config.cityState} weather`),
    WEATHER_LOADING: escapeHtml(config.telemetry?.weatherLoadingLabel || `Loading ${config.cityState} weather...`),
    ORIENTATION_HTML: enUi.orientationHtml,
    LETTER_TITLE: escapeHtml(config.seasonal.title),
    LETTER_DATELINE: escapeHtml(config.seasonal.dateline),
    AUDIO_ELEMENT_HTML: audioElementHtml,
    AUDIO_PLAYER_HTML: audioPlayerHtml,
    LETTER_PARAS_HTML: letterParasHtml,
    HERO_PHOTO_SRC: escapeHtml(config.branding.heroPhoto.src),
    HERO_PHOTO_ALT: escapeHtml(config.branding.heroPhoto.alt),
    HERO_PHOTO_CAPTION: escapeHtml(config.branding.heroPhoto.caption),
    HERO_PHOTO_SEASON: escapeHtml(config.branding.heroPhoto.season),
    ARCHIVE_HEADING: escapeHtml(config.seasonal.archiveHeading),
    ARCHIVE_ITEMS_HTML: archiveItemsHtml,
    ALERTS_TEASER_BODY: escapeHtml(enUi.alertsTeaserBody),
    SITE_NAME: escapeHtml(config.name),
    SHORT_NAME: escapeHtml(config.shortName),
    PORTAL_NAME: escapeHtml(config.officialPortal.name),
    FRIDGE_ROWS_HTML: fridgeRowsHtml,
    WHO_TO_CALL_HTML: whoToCallHtml,
    CONTACTS_SAVE_BAR_HTML: contactsSaveBarHtml,
    MAP_REGION_ARIA: escapeHtml(`Interactive neighborhood map of ${config.name}`),
    MAP_PILLS_HTML: mapPillsHtml,
    DEFAULT_SPOT_PHOTO: escapeHtml(firstSpot?.photo || config.branding.heroPhoto.src),
    DIR_FILTERS_HTML: dirFiltersHtml,
    ANSWERS_TITLE: escapeHtml(config.faq.title),
    ANSWERS_NOTE_HTML: config.faq.noteHtml,
    ANSWERS_SEARCH_PLACEHOLDER: escapeHtml(config.faq.searchPlaceholder),
    FAQ_ITEMS_HTML: faqItemsHtml,
    NO_MATCH_HTML: config.faq.noMatchHtml,
    ALERTS_INTRO: escapeHtml(enUi.alertsIntro),
    ALERTS_SIGNED_OUT: escapeHtml(enUi.alertsSignedOut),
    PRESETS_HTML: presetsHtml,
    PODCAST_CARD_HTML: podcastCardHtml,
    PODCAST_PROTO_URL: escapeHtml(podcastProtoUrl),
    PODCAST_FEED_URL: escapeHtml(podcastFeedUrl),
    PROMISE_2: enUi.promise2,
    PROMISE_3: enUi.promise3,
    SAMPLE_STREET_ADDR: escapeHtml(config.seasonal.addressPlaceholder?.replace(/^e\.g\.\s*/i, '') || '100 Main St'),
    FOOTER_LEFT: escapeHtml(enUi.footerLeft),
    FOOTER_RIGHT_HTML: enUi.footerRightHtml,
    MODAL_SIGNIN_INTRO: escapeHtml(enUi.modalSignInIntro),
    REQ_ADDR_PLACEHOLDER: escapeHtml(config.seasonal.addressPlaceholder || 'e.g. 100 Oakridge Way'),
    COMMITTEE_OPTIONS_HTML: committeeOptionsHtml,
    PRINT_SHEET_HTML: printSheetHtml,
  });

  fs.writeFileSync(path.join(publicDir, 'index.html'), indexHtml);

  const privacyTmplPath = path.join(ROOT, 'templates', 'privacy.html');
  if (fs.existsSync(privacyTmplPath)) {
    const privacyTmpl = fs.readFileSync(privacyTmplPath, 'utf8');
    const privacyHtml = renderTemplate(privacyTmpl, {
      CACHE_BUST: cacheBust,
      ROBOTS_META: config.robotsNoindex !== false ? '<meta name="robots" content="noindex, nofollow">' : '',
      THEME_COLOR: escapeHtml(config.theme?.themeColor || '#0C3B60'),
      SITE_NAME: escapeHtml(config.name),
      CITY_FULL: escapeHtml(config.cityFull || config.cityState),
      CITY_STATE: escapeHtml(config.cityState),
      FAVICON_PATH: escapeHtml(config.branding.favicon),
      FAVICON_SVG_LINK: config.branding.faviconSvg ? `\n<link rel="icon" type="image/svg+xml" href="${escapeHtml(config.branding.faviconSvg)}">` : '',
      LOGO_LIGHT: escapeHtml(config.branding.logoLight),
      LOGO_DARK: escapeHtml(config.branding.logoDark),
      PORTAL_NAME: escapeHtml(config.officialPortal.name),
      PORTAL_FEED_URL: escapeHtml(config.officialPortal.feedUrl),
      MAIL_FROM: escapeHtml(config.notifications?.mailFrom || `hello@${printOriginHost}`),
      BUILT_BY: escapeHtml(enUi.footerLeft),
    });
    fs.writeFileSync(path.join(publicDir, 'privacy.html'), privacyHtml);
  }

  // Keep the static-asset X-Robots-Tag and /contacts.vcf filename in public/_headers
  // in step with config.robotsNoindex and config.slug.
  const headersPath = path.join(publicDir, '_headers');
  if (fs.existsSync(headersPath)) {
    const robotsLine = '  X-Robots-Tag: noindex, nofollow';
    const lines = fs.readFileSync(headersPath, 'utf8').split('\n').filter((l) => l !== robotsLine);
    if (config.robotsNoindex !== false) {
      const permissionsIdx = lines.findIndex((l) => l.startsWith('  Permissions-Policy:'));
      lines.splice(permissionsIdx + 1, 0, robotsLine);
    }
    const vcfIdx = lines.findIndex((l) => l.trim() === '/contacts.vcf');
    if (vcfIdx >= 0) {
      for (let i = vcfIdx + 1; i < lines.length && lines[i].startsWith('  '); i++) {
        if (lines[i].trimStart().startsWith('Content-Disposition:')) {
          lines[i] = `  Content-Disposition: attachment; filename="${contactsVcard.fileName}"`;
          break;
        }
      }
    }
    fs.writeFileSync(headersPath, lines.join('\n'));
  }

  return { targetRoot, config, cacheBust };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const res = buildSite({ configPath: args.config, outDir: args.outDir });
  console.log(`Built ${res.config.name} (${res.config.slug}) -> ${res.targetRoot} [${res.cacheBust}]`);
}
