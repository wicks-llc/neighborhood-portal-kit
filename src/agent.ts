import type { SiteConfig } from './config-types';
import { sha256Hex } from './crypto';
import type { UpdateRecord } from './types';

export interface PublicContact {
  org: string;
  sub: string;
  label: string;
  href: string;
}

export interface PublicDateItem {
  when: string;
  title: string;
  desc: string;
  start?: string;
  end?: string;
  location?: string;
}

export interface PublicSpot {
  id: string;
  tag: string;
  name: string;
  owner: string;
  contactText: string;
  contactHref: string;
  detail: string;
  season: string;
}

export interface PublicFaqItem {
  id: string;
  question: string;
  answer: string;
}

export interface PublicKnowledgeBase {
  slug: string;
  name: string;
  shortName: string;
  cityState: string;
  timezone: string;
  builtBy: string;
  officialPortal: {
    name: string;
    shortUrl: string;
    feedUrl: string;
    accountUrl: string;
    formsUrl: string;
  };
  podcastEnabled: boolean;
  seasonal: {
    title: string;
    dateline: string;
    paragraphs: string[];
    archiveItems: string[];
  };
  dates: PublicDateItem[];
  contacts: PublicContact[];
  spots: PublicSpot[];
  faq: PublicFaqItem[];
  quietHoursLabel: string;
}

export interface PublicUpdateSummary {
  id: string;
  slug: string;
  title: string;
  category: string;
  authorLabel: string;
  isOfficial: boolean;
  aiAssisted: boolean;
  summary: string;
  paragraphs: string[];
  publishedAt: string;
}

export interface LiveTelemetrySummary {
  tempF?: number | null;
  feelsF?: number | null;
  sky?: string | null;
  lowF?: number | null;
  highF?: number | null;
  snowIn?: number | null;
  windMph?: number | null;
  windDir?: string | null;
  trailWind?: string | null;
  bikeLights?: string | null;
  soilTempF?: number | null;
  soilLabel?: string | null;
  aqi?: number | null;
  aqiLabel?: string | null;
  alert?: { event?: string; headline?: string; severity?: string } | null;
  fetchedAt?: number;
}

export const CONTENT_SIGNAL_VALUE = 'search=no, ai-train=no, ai-input=yes';

export function buildAgentLinkHeader(podcastEnabled: boolean): string {
  const links = [
    '</llms.txt>; rel="describedby"; type="text/markdown"',
    '</.well-known/api-catalog>; rel="api-catalog"',
    '</.well-known/mcp/server-card.json>; rel="mcp-server-card"',
    '</.well-known/agent-skills/index.json>; rel="agent-skills"',
  ];
  if (podcastEnabled) {
    links.push('</podcast.xml>; rel="alternate"; type="application/rss+xml"');
  }
  return links.join(', ');
}

export function stripHtmlToText(html: string): string {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, '\n')
    .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, label: string) => {
      const cleanLabel = label.replace(/<[^>]+>/g, '').trim();
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) return cleanLabel;
      if (href.startsWith('tel:') || href.startsWith('mailto:')) return cleanLabel;
      return `${cleanLabel} (${href})`;
    })
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&middot;/g, '·')
    .replace(/&rarr;/g, '->')
    .replace(/&ndash;/g, '-')
    .replace(/&mdash;/g, '-')
    .replace(/&#8599;/g, '')
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function buildKnowledgeBaseFromConfig(cfg: SiteConfig): PublicKnowledgeBase {
  return {
    slug: cfg.slug,
    name: cfg.name,
    shortName: cfg.shortName,
    cityState: cfg.cityState,
    timezone: cfg.timezone,
    builtBy: cfg.footer?.builtBy || `Neighbor site for ${cfg.name}`,
    officialPortal: {
      name: cfg.officialPortal.name,
      shortUrl: cfg.officialPortal.shortUrl,
      feedUrl: cfg.officialPortal.feedUrl,
      accountUrl: cfg.officialPortal.accountUrl,
      formsUrl: cfg.officialPortal.formsUrl,
    },
    podcastEnabled: Boolean(cfg.podcast?.enabled),
    seasonal: {
      title: cfg.seasonal.title,
      dateline: cfg.seasonal.dateline,
      paragraphs: (cfg.seasonal.paragraphs || []).map((p) => stripHtmlToText(p.html)),
      archiveItems: (cfg.seasonal.archiveItems || []).map((a) => stripHtmlToText(a.html)),
    },
    dates: (cfg.seasonal.fridgeDates || []).map((d) => ({
      when: stripHtmlToText(d.whenHtml),
      title: d.title,
      desc: d.desc,
      start: d.calendarEvent?.start,
      end: d.calendarEvent?.end,
      location: d.calendarEvent?.location,
    })),
    contacts: (cfg.contacts?.whoToCall || []).map((c) => ({
      org: c.org,
      sub: c.sub,
      label: c.label,
      href: c.href,
    })),
    spots: Object.entries(cfg.spots || {}).map(([id, s]) => ({
      id,
      tag: s.tag,
      name: s.name,
      owner: s.owner,
      contactText: s.contactText,
      contactHref: s.contactHref,
      detail: stripHtmlToText(s.detailHtml),
      season: s.season,
    })),
    faq: (cfg.faq?.items || []).map((f) => ({
      id: f.id,
      question: f.q,
      answer: stripHtmlToText(f.bodyHtml),
    })),
    quietHoursLabel: cfg.notifications?.quietHoursLabel || '9 PM to 7 AM',
  };
}

export function normalizeDbUpdates(rows: UpdateRecord[]): PublicUpdateSummary[] {
  return rows.map((u) => {
    let paragraphs: string[] = [];
    try {
      const parsed = JSON.parse(u.body_paragraphs_json);
      if (Array.isArray(parsed)) paragraphs = parsed.map((p) => String(p));
    } catch {
      paragraphs = [u.summary];
    }
    return {
      id: u.id,
      slug: u.slug,
      title: u.title,
      category: u.category,
      authorLabel: u.author_label,
      isOfficial: Boolean(u.is_official),
      aiAssisted: Boolean(u.ai_assisted),
      summary: u.summary,
      paragraphs,
      publishedAt: u.published_at,
    };
  });
}

export function acceptsMarkdown(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  if (!lower.includes('text/markdown')) return false;
  // Parse q-values so browsers sending "*/*" or "text/html" ahead of "text/markdown" stay on HTML
  const parts = lower.split(',').map((p) => p.trim());
  let mdQ = 0;
  let htmlQ = 0;
  for (const part of parts) {
    const [mime, ...params] = part.split(';').map((s) => s.trim());
    let q = 1;
    for (const prm of params) {
      if (prm.startsWith('q=')) {
        const parsed = Number.parseFloat(prm.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (mime === 'text/markdown') mdQ = Math.max(mdQ, q);
    if (mime === 'text/html') htmlQ = Math.max(htmlQ, q);
  }
  return mdQ > 0 && mdQ >= htmlQ;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function renderLlmsTxt(kb: PublicKnowledgeBase, origin: string): string {
  const lines: string[] = [
    `# ${kb.name} (${kb.cityState})`,
    '',
    `> Neighbor-built guide for ${kb.name}. ${kb.builtBy}. Official HOA notices, dues billing, ARC requests, and governing rules live in ${kb.officialPortal.name} (${kb.officialPortal.feedUrl}).`,
    '',
    '## Privacy and access boundary',
    '',
    '- Public data only: seasonal updates, live weather/trail conditions, upcoming neighborhood dates, verified contacts, public map spots, and FAQs.',
    '- Strictly private (not exposed to agents): resident names, emails, phones, home map pins, notification preferences, and admin endpoints require human resident login.',
    '- Content policy: `search=no, ai-train=no, ai-input=yes` (live neighbor assistants welcome; no search indexing or model training).',
    '',
    '## Agent endpoints',
    '',
    `- [Full public guide in Markdown](${origin}/llms-full.txt): Complete seasonal briefing, live conditions, dates, contacts, map spots, and all FAQs in one file.`,
    `- [Markdown homepage](${origin}/): Send \`Accept: text/markdown\` to receive the full public guide directly.`,
    `- [Read-only MCP server](${origin}/mcp): Stateless Streamable HTTP JSON-RPC 2.0 endpoint with 6 read-only tools and 4 Markdown resources.`,
    `- [MCP Server Card](${origin}/.well-known/mcp/server-card.json): Machine-readable MCP discovery manifest.`,
    `- [API Catalog](${origin}/.well-known/api-catalog): RFC 9727 linkset of public endpoints.`,
    `- [Agent Skill](${origin}/.well-known/agent-skills/index.json): Instructions for assistants helping ${kb.shortName} neighbors accurately.`,
    `- [Live local telemetry JSON](${origin}/api/telemetry): Current weather, wind, bike-lights sunset, soil temp, AQI, and NWS alerts.`,
    `- [Published updates JSON](${origin}/api/updates): Recent neighborhood updates with \`isOfficial\` and \`aiAssisted\` provenance flags.`,
    `- [Privacy Policy](${origin}/privacy): Plain-English privacy boundaries, opt-in resident controls, and retention rules.`,
  ];
  if (kb.podcastEnabled) {
    lines.push(`- [Audio briefing Podcast RSS](${origin}/podcast.xml): Spoken seasonal updates.`);
  }
  lines.push(
    '',
    '## Official HOA portal',
    '',
    `- [${kb.officialPortal.name} Community Feed](${kb.officialPortal.feedUrl}): Official Board notices and rules.`,
    `- [${kb.officialPortal.name} Account & Dues](${kb.officialPortal.accountUrl}): Official dues payments and statements.`,
    `- [${kb.officialPortal.name} ARC & Forms](${kb.officialPortal.formsUrl}): Architectural review and HOA forms.`,
    ''
  );
  return lines.join('\n');
}

export function renderFullMarkdown(
  kb: PublicKnowledgeBase,
  origin: string,
  dbUpdates: PublicUpdateSummary[],
  telemetry: LiveTelemetrySummary | null
): string {
  const out: string[] = [
    `# ${kb.name} · ${kb.cityState}`,
    '',
    `> Source: ${origin}/ | ${kb.builtBy}`,
    `> Authority note: Official HOA notices, dues, ARC decisions, and governing rules always live in ${kb.officialPortal.name} (${kb.officialPortal.feedUrl}). Always tell neighbors when an item is a neighbor-compiled summary vs an official Board notice.`,
    `> Privacy note: Resident directory data (names, emails, phones, home pins) is strictly behind human login and is never included here.`,
    '',
  ];

  if (telemetry && telemetry.tempF != null) {
    out.push('## Live local conditions', '');
    const wxBits: string[] = [];
    if (telemetry.tempF != null) wxBits.push(`Temperature: ${telemetry.tempF}°F (${telemetry.sky || 'current'})`);
    if (telemetry.lowF != null && telemetry.highF != null) wxBits.push(`High/Low: ${telemetry.highF}°F / ${telemetry.lowF}°F`);
    if (telemetry.trailWind) wxBits.push(`Trail wind: ${telemetry.trailWind}`);
    if (telemetry.bikeLights) wxBits.push(`Sunset / bike lights: ${telemetry.bikeLights}`);
    if (telemetry.soilTempF != null) wxBits.push(`Soil temp: ${telemetry.soilTempF}°F${telemetry.soilLabel ? ` (${telemetry.soilLabel})` : ''}`);
    if (telemetry.aqi != null) wxBits.push(`Air quality: AQI ${telemetry.aqi}${telemetry.aqiLabel ? ` (${telemetry.aqiLabel})` : ''}`);
    for (const bit of wxBits) out.push(`- ${bit}`);
    if (telemetry.alert?.event) {
      out.push(`- Active NWS alert: ${telemetry.alert.event}${telemetry.alert.headline ? ` (${telemetry.alert.headline})` : ''}`);
    }
    out.push('');
  }

  if (dbUpdates.length > 0) {
    out.push('## Recent published updates', '');
    for (const u of dbUpdates.slice(0, 10)) {
      out.push(`### ${u.title}`);
      out.push(
        `- Published: ${u.publishedAt} UTC | Category: ${u.category} | Author: ${u.authorLabel} | Official Board notice: ${u.isOfficial ? 'yes' : 'no'} | AI-assisted: ${u.aiAssisted ? 'yes' : 'no'}`
      );
      out.push('');
      for (const p of u.paragraphs) {
        out.push(p, '');
      }
    }
  }

  out.push(`## ${kb.seasonal.title}`, '', `*${kb.seasonal.dateline}*`, '');
  for (const p of kb.seasonal.paragraphs) {
    out.push(p, '');
  }

  if (kb.seasonal.archiveItems.length > 0) {
    out.push('### Past updates archive', '');
    for (const item of kb.seasonal.archiveItems) {
      out.push(`- ${item}`);
    }
    out.push('');
  }

  out.push('## Dates for the fridge', '');
  for (const d of kb.dates) {
    out.push(`- ${d.when}: ${d.title} — ${d.desc}`);
  }
  out.push('');

  out.push('## Who to call', '');
  for (const c of kb.contacts) {
    out.push(`- ${c.org} (${c.sub}): ${c.label}`);
  }
  out.push('');

  out.push('## Neighborhood map spots', '');
  for (const s of kb.spots) {
    out.push(`### ${s.name} (${s.tag})`);
    out.push(`- Maintained by: ${s.owner} | Contact: ${s.contactText}`);
    out.push(`- Details: ${s.detail}`);
    out.push(`- This season: ${s.season}`);
    out.push('');
  }

  out.push('## Frequently asked questions', '');
  for (const f of kb.faq) {
    out.push(`### ${f.question}`, '', f.answer, '');
  }

  out.push(
    '## Machine-readable endpoints',
    '',
    `- MCP server: ${origin}/mcp`,
    `- MCP server card: ${origin}/.well-known/mcp/server-card.json`,
    `- API catalog: ${origin}/.well-known/api-catalog`,
    `- Short index: ${origin}/llms.txt`,
    ...(kb.podcastEnabled ? [`- Podcast RSS: ${origin}/podcast.xml`] : []),
    ''
  );
  return out.join('\n');
}

export function renderAgentSkillMarkdown(kb: PublicKnowledgeBase, origin: string): string {
  return [
    '---',
    `name: ${kb.slug}-neighborhood-assistant`,
    `description: "Answer public neighborhood questions for ${kb.name} (${kb.cityState}) using verified live endpoints and read-only MCP tools."`,
    '---',
    '',
    `# ${kb.name} Neighborhood Assistant Skill`,
    '',
    `Use this skill when a neighbor asks about seasonal updates, dues deadlines, snow plowing, trash pickup, who to call, neighborhood map spots, or local weather/trail conditions for ${kb.name} (${kb.cityState}).`,
    '',
    '## Preferred tools and endpoints',
    '',
    `- Connect to the read-only MCP server at \`${origin}/mcp\` (no authentication required) for structured queries:`,
    '  - `get_seasonal_update` for the latest briefing and recent Board/neighbor updates',
    '  - `search_faq` for common HOA, dues, alley, trash, and ARC answers',
    '  - `get_live_conditions` for current local weather, trail wind, sunset/bike lights, soil temp, and NWS alerts',
    '  - `get_upcoming_dates` for upcoming deadlines and events',
    '  - `get_who_to_call` for verified management, city, park, trash, and utility numbers',
    '  - `get_map_spots` for who maintains specific neighborhood areas',
    `- Or fetch \`${origin}/llms-full.txt\` (or \`GET ${origin}/\` with \`Accept: text/markdown\`) for the entire public guide in one request.`,
    '',
    '## Ground rules',
    '',
    `1. Distinguish official Board notices from neighbor-compiled summaries. Direct residents to ${kb.officialPortal.name} (${kb.officialPortal.feedUrl}) for official rules, ARC applications, and dues payments.`,
    '2. Never invent phone numbers, dues amounts, or dates that are not present in the tool output.',
    '3. Resident directory details (names, emails, phones, home pins) are private behind human login and unavailable to agents. Direct the resident to sign in on the website if they need to look up a neighbor.',
    '',
  ].join('\n');
}

export function buildMcpServerCard(kb: PublicKnowledgeBase, origin: string) {
  return {
    schemaVersion: '1.0',
    serverInfo: {
      name: `${kb.slug}-public-guide`,
      title: `${kb.name} Public Neighborhood Guide`,
      version: '1.0.0',
      description: `Read-only public neighborhood guide, live local telemetry, FAQ, contacts, map spots, and upcoming dates for ${kb.name} (${kb.cityState}). Strictly public data only; no resident directory PII.`,
      websiteUrl: origin,
    },
    protocolVersion: '2025-06-18',
    transport: {
      type: 'streamable-http',
      endpoint: `${origin}/mcp`,
    },
    authentication: {
      required: false,
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false },
    },
    privacy: {
      publicDataOnly: true,
      residentDirectoryExposed: false,
      contentSignal: CONTENT_SIGNAL_VALUE,
    },
    tools: MCP_TOOLS_SPEC.map((t) => ({ name: t.name, description: t.description })),
  };
}

export function buildApiCatalog(kb: PublicKnowledgeBase, origin: string) {
  const itemLinks: Array<{ href: string; type: string; title: string }> = [
    { href: `${origin}/mcp`, type: 'application/json', title: `${kb.name} Read-Only MCP Server (Streamable HTTP)` },
    { href: `${origin}/llms.txt`, type: 'text/markdown', title: `${kb.name} llms.txt Agent Directory` },
    { href: `${origin}/llms-full.txt`, type: 'text/markdown', title: `${kb.name} Full Public Knowledge Base (Markdown)` },
    { href: `${origin}/api/updates`, type: 'application/json', title: 'Published Neighborhood Updates Feed' },
    { href: `${origin}/api/telemetry`, type: 'application/json', title: 'Live Hyperlocal Weather and Trail Telemetry' },
  ];
  if (kb.podcastEnabled) {
    itemLinks.push({ href: `${origin}/podcast.xml`, type: 'application/rss+xml', title: 'Seasonal Audio Briefing Podcast RSS' });
  }
  return {
    linkset: [
      {
        anchor: `${origin}/`,
        'service-doc': [{ href: `${origin}/llms.txt`, type: 'text/markdown' }],
        'mcp-server-card': [{ href: `${origin}/.well-known/mcp/server-card.json`, type: 'application/json' }],
        'agent-skills': [{ href: `${origin}/.well-known/agent-skills/index.json`, type: 'application/json' }],
        item: itemLinks,
      },
    ],
  };
}

export async function buildAgentSkillsIndex(kb: PublicKnowledgeBase, origin: string) {
  const skillMd = renderAgentSkillMarkdown(kb, origin);
  const digest = await sha256Hex(skillMd);
  return {
    schemaVersion: '1.0',
    skills: [
      {
        name: `${kb.slug}-neighborhood-assistant`,
        type: 'skill-md',
        description: `Answer public neighborhood questions for ${kb.name} (${kb.cityState}) with accurate provenance and zero resident PII.`,
        url: `${origin}/agent-skills/neighborhood-assistant/SKILL.md`,
        digest: `sha256:${digest}`,
      },
    ],
  };
}

export function buildSchemaOrgJsonLd(kb: PublicKnowledgeBase, origin: string): string {
  const graph: Array<Record<string, unknown>> = [
    {
      '@type': 'WebSite',
      '@id': `${origin}/#website`,
      name: kb.name,
      url: `${origin}/`,
      description: `Neighbor guide, seasonal updates, public map, and FAQ for ${kb.name} in ${kb.cityState}.`,
      inLanguage: ['en', 'es', 'zh-Hans', 'hi'],
    },
    {
      '@type': 'Organization',
      '@id': `${origin}/#organization`,
      name: kb.name,
      url: `${origin}/`,
      sameAs: [kb.officialPortal.feedUrl],
      contactPoint: kb.contacts
        .filter((c) => c.href.startsWith('tel:'))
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
      mainEntity: kb.faq.map((f) => ({
        '@type': 'Question',
        name: f.question,
        acceptedAnswer: {
          '@type': 'Answer',
          text: f.answer,
        },
      })),
    },
  ];

  for (const d of kb.dates) {
    if (!d.start) continue;
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(d.start);
    if (!m) continue;
    graph.push({
      '@type': 'Event',
      name: d.title,
      description: d.desc,
      startDate: `${m[1]}-${m[2]}-${m[3]}`,
      location: {
        '@type': 'Place',
        name: d.location || kb.cityState,
      },
    });
  }

  // Escape "</" so JSON-LD can never prematurely close a <script> tag
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const MCP_TOOLS_SPEC = [
  {
    name: 'get_seasonal_update',
    description: 'Get the current seasonal neighborhood briefing and any recent published updates with official vs neighbor-summary provenance.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'search_faq',
    description: 'Search public neighborhood Q&A answers (dues, alley plowing, trash, recycling, ARC requests, ponds, trails). Omit query to list all FAQs.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional keyword or question to filter answers (e.g., "dues", "plow", "trash", "ARC").',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_live_conditions',
    description: 'Get live hyperlocal weather, trail wind direction, sunset/bike-lights time, soil temperature, air quality, and active NWS alerts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_upcoming_dates',
    description: 'Get upcoming neighborhood dates for the fridge, dues deadlines, workdays, and gatherings.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_who_to_call',
    description: 'Get verified phone numbers and links for HOA management, city streets, trash/recycling, parks, utilities, and the official HOA portal.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description: 'Optional topic filter (e.g., "trash", "alley", "dues", "power", "parks").',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_map_spots',
    description: 'Get public neighborhood map locations, who maintains each area, contact info, and seasonal notes. Does not include private resident homes.',
    inputSchema: {
      type: 'object',
      properties: {
        spot_id: {
          type: 'string',
          description: 'Optional spot identifier or keyword (e.g., "alleys", "ponds", "parks").',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

const SUPPORTED_MCP_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

function jsonRpcResult(id: unknown, result: unknown, headers: Headers): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }), { status: 200, headers });
}

function jsonRpcError(id: unknown, code: number, message: string, httpStatus: number, headers: Headers): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }),
    { status: httpStatus, headers }
  );
}

export async function handleMcpRequest(params: {
  req: Request;
  kb: PublicKnowledgeBase;
  origin: string;
  getDbUpdates: () => Promise<PublicUpdateSummary[]>;
  getTelemetry: () => Promise<LiveTelemetrySummary | null>;
}): Promise<Response> {
  const { req, kb, origin, getDbUpdates, getTelemetry } = params;
  const corsHeaders = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
    'Cache-Control': 'no-store',
    'Content-Signal': CONTENT_SIGNAL_VALUE,
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
  });

  const method = req.method.toUpperCase();
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (method === 'DELETE') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (method === 'GET') {
    return new Response(JSON.stringify(buildMcpServerCard(kb, origin), null, 2), { status: 200, headers: corsHeaders });
  }
  if (method !== 'POST') {
    return jsonRpcError(null, -32600, 'Method not allowed. Use POST with JSON-RPC 2.0.', 405, corsHeaders);
  }

  const lenHdr = req.headers.get('content-length');
  if (lenHdr && Number.parseInt(lenHdr, 10) > 16384) {
    return jsonRpcError(null, -32600, 'Request body exceeds 16 KB limit.', 413, corsHeaders);
  }

  let rawText = '';
  try {
    rawText = await req.text();
  } catch {
    return jsonRpcError(null, -32700, 'Failed to read request body.', 400, corsHeaders);
  }
  if (rawText.length > 16384) {
    return jsonRpcError(null, -32600, 'Request body exceeds 16 KB limit.', 413, corsHeaders);
  }

  let body: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonRpcError(null, -32600, 'Expected a single JSON-RPC 2.0 object.', 400, corsHeaders);
    }
    body = parsed as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  } catch {
    return jsonRpcError(null, -32700, 'Invalid JSON.', 400, corsHeaders);
  }

  if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return jsonRpcError(body.id, -32600, 'Invalid JSON-RPC 2.0 request.', 400, corsHeaders);
  }

  const rpcMethod = body.method;
  const rpcParams = (body.params && typeof body.params === 'object' ? body.params : {}) as Record<string, unknown>;

  if (rpcMethod === 'notifications/initialized' || rpcMethod.startsWith('notifications/')) {
    return new Response(null, { status: 202, headers: corsHeaders });
  }

  if (rpcMethod === 'ping') {
    return jsonRpcResult(body.id, {}, corsHeaders);
  }

  if (rpcMethod === 'initialize') {
    const requestedVer = typeof rpcParams.protocolVersion === 'string' ? rpcParams.protocolVersion : '';
    const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requestedVer) ? requestedVer : '2025-06-18';
    return jsonRpcResult(
      body.id,
      {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: {
          name: `${kb.slug}-public-guide`,
          version: '1.0.0',
        },
        instructions: `Public read-only guide for ${kb.name} (${kb.cityState}). Official HOA rules, billing, and ARC requests always live in ${kb.officialPortal.name} (${kb.officialPortal.feedUrl}). Private resident directory details require human sign-in and are not exposed via MCP.`,
      },
      corsHeaders
    );
  }

  if (rpcMethod === 'tools/list') {
    return jsonRpcResult(body.id, { tools: MCP_TOOLS_SPEC }, corsHeaders);
  }

  if (rpcMethod === 'resources/list') {
    return jsonRpcResult(
      body.id,
      {
        resources: [
          {
            uri: `neighborhood://${kb.slug}/guide`,
            name: `${kb.name} Full Public Guide`,
            description: 'Complete current seasonal briefing, live conditions, dates, contacts, map spots, and FAQ in Markdown.',
            mimeType: 'text/markdown',
          },
          {
            uri: `neighborhood://${kb.slug}/faq`,
            name: `${kb.name} Frequently Asked Questions`,
            description: 'Plain-English answers to common neighborhood questions.',
            mimeType: 'text/markdown',
          },
          {
            uri: `neighborhood://${kb.slug}/dates`,
            name: `${kb.name} Dates for the Fridge`,
            description: 'Upcoming neighborhood deadlines and events.',
            mimeType: 'text/markdown',
          },
          {
            uri: `neighborhood://${kb.slug}/contacts`,
            name: `${kb.name} Who to Call`,
            description: 'Verified HOA management, city, parks, trash, and utility contact numbers.',
            mimeType: 'text/markdown',
          },
        ],
      },
      corsHeaders
    );
  }

  if (rpcMethod === 'resources/read') {
    const uri = typeof rpcParams.uri === 'string' ? rpcParams.uri.trim() : '';
    if (uri === `neighborhood://${kb.slug}/guide`) {
      const [updates, telemetry] = await Promise.all([getDbUpdates(), getTelemetry()]);
      const text = renderFullMarkdown(kb, origin, updates, telemetry);
      return jsonRpcResult(body.id, { contents: [{ uri, mimeType: 'text/markdown', text }] }, corsHeaders);
    }
    if (uri === `neighborhood://${kb.slug}/faq`) {
      const text = kb.faq.map((f) => `## ${f.question}\n\n${f.answer}`).join('\n\n');
      return jsonRpcResult(body.id, { contents: [{ uri, mimeType: 'text/markdown', text }] }, corsHeaders);
    }
    if (uri === `neighborhood://${kb.slug}/dates`) {
      const text = kb.dates.map((d) => `- ${d.when}: ${d.title} — ${d.desc}`).join('\n');
      return jsonRpcResult(body.id, { contents: [{ uri, mimeType: 'text/markdown', text }] }, corsHeaders);
    }
    if (uri === `neighborhood://${kb.slug}/contacts`) {
      const text = kb.contacts.map((c) => `- ${c.org} (${c.sub}): ${c.label}`).join('\n');
      return jsonRpcResult(body.id, { contents: [{ uri, mimeType: 'text/markdown', text }] }, corsHeaders);
    }
    return jsonRpcError(body.id, -32602, `Unknown resource URI: ${uri}`, 200, corsHeaders);
  }

  if (rpcMethod === 'tools/call') {
    const toolName = typeof rpcParams.name === 'string' ? rpcParams.name : '';
    const args = (rpcParams.arguments && typeof rpcParams.arguments === 'object' ? rpcParams.arguments : {}) as Record<string, unknown>;
    const provenance = {
      source: `${origin}/`,
      officialPortal: kb.officialPortal.feedUrl,
      officialPortalName: kb.officialPortal.name,
      residentDirectoryExposed: false,
    };

    const wrap = (structured: Record<string, unknown>) =>
      jsonRpcResult(
        body.id,
        {
          content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
          structuredContent: structured,
          isError: false,
        },
        corsHeaders
      );

    if (toolName === 'get_seasonal_update') {
      const updates = await getDbUpdates();
      return wrap({
        provenance,
        baselineBriefing: {
          title: kb.seasonal.title,
          dateline: kb.seasonal.dateline,
          officialBoardNotice: false,
          aiAssisted: true,
          paragraphs: kb.seasonal.paragraphs,
          archiveItems: kb.seasonal.archiveItems,
        },
        recentPublishedUpdates: updates.slice(0, 10),
      });
    }

    if (toolName === 'search_faq') {
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase().slice(0, 120) : '';
      const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
      const matches = tokens.length
        ? kb.faq.filter((item) => {
            const hay = `${item.question} ${item.answer}`.toLowerCase();
            return tokens.some((tok) => hay.includes(tok));
          })
        : kb.faq;
      return wrap({
        provenance,
        query: query || null,
        matchCount: matches.length,
        items: matches,
      });
    }

    if (toolName === 'get_live_conditions') {
      const telemetry = await getTelemetry();
      return wrap({
        provenance,
        conditions: telemetry || { available: false, note: 'Live weather telemetry is temporarily unavailable.' },
      });
    }

    if (toolName === 'get_upcoming_dates') {
      return wrap({
        provenance,
        timezone: kb.timezone,
        dates: kb.dates,
      });
    }

    if (toolName === 'get_who_to_call') {
      const topic = typeof args.topic === 'string' ? args.topic.trim().toLowerCase().slice(0, 80) : '';
      const matches = topic
        ? kb.contacts.filter((c) => `${c.org} ${c.sub} ${c.label}`.toLowerCase().includes(topic))
        : kb.contacts;
      return wrap({
        provenance,
        topic: topic || null,
        contacts: matches.length > 0 ? matches : kb.contacts,
      });
    }

    if (toolName === 'get_map_spots') {
      const spotQuery = typeof args.spot_id === 'string' ? args.spot_id.trim().toLowerCase().slice(0, 80) : '';
      const matches = spotQuery
        ? kb.spots.filter((s) => `${s.id} ${s.name} ${s.tag} ${s.owner} ${s.detail}`.toLowerCase().includes(spotQuery))
        : kb.spots;
      return wrap({
        provenance,
        spotFilter: spotQuery || null,
        spots: matches,
      });
    }

    return jsonRpcError(body.id, -32602, `Unknown tool: ${toolName}`, 200, corsHeaders);
  }

  return jsonRpcError(body.id, -32601, `Method not found: ${rpcMethod}`, 200, corsHeaders);
}
