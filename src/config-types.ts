export interface StreetSegmentConfig {
  canonical: string;
  aliases: string[];
  minNum: number;
  maxNum: number;
  start: [number, number];
  end: [number, number];
  perpLat: number;
  perpLng: number;
  /** Optional exact rooftop/parcel coordinates keyed by street number (e.g., from county/state 911 GIS). */
  points?: Record<string, [number, number]>;
}

export interface SpotConfig {
  num: string | null;
  color: string;
  ico: string;
  pillLabel: string;
  coords: [number, number];
  zoom: number;
  photo: string;
  photoCap: string;
  photoYear: string;
  tag: string;
  name: string;
  owner: string;
  contactText: string;
  contactHref: string;
  detailHtml: string;
  season: string;
  liveKind:
    | 'alley_snow'
    | 'roads_dusk'
    | 'soil_planting'
    | 'pond_rain'
    | 'parks_soil_air'
    | 'outdoor_hours'
    | 'trail_wind'
    | 'home_weather';
  /** Index into geo.ponds (pond_rain spots) or geo.woods (parks_soil_air spots) to light only that polygon. Lets a site give each pond or park its own button. */
  geoIndex?: number;
}

export interface FridgeDateConfig {
  id: string;
  whenHtml: string;
  title: string;
  desc: string;
  icsKey?: string;
  tagLabel?: string;
  /** Optional plain-text mailing address shown as a one-tap Copy button under this date. */
  copyAddress?: string;
  calendarEvent?: {
    summary: string;
    location: string;
    description: string;
    start: string;
    end: string;
  };
}

export interface FaqItemConfig {
  id: string;
  icon: string;
  defaultOpen?: boolean;
  q: string;
  bodyHtml: string;
}

export interface LetterWordCue {
  t: string;
  s?: number;
  e?: number;
  f?: {
    b?: number;
    href?: string;
    ext?: number;
    punctAfter?: string;
  };
}

export interface LetterSentenceCue {
  id: string;
  s: number | null;
  e: number | null;
  w: LetterWordCue[];
}

export interface LetterParagraphCue {
  id: string;
  sig: boolean;
  sents: LetterSentenceCue[];
}

export interface NeighborhoodTranslation {
  ui?: Record<string, string>;
  letter?: Array<{
    p: number;
    sig?: boolean;
    segs: Array<{ id: string; html: string }>;
  }>;
  faq?: Array<{ q: string; body: string }>;
  spots?: Record<
    string,
    {
      tag?: string;
      name?: string;
      detailHtml?: string;
      season?: string;
      pillLabel?: string;
      photoCap?: string;
      owner?: string;
      contactText?: string;
    }
  >;
}

export interface SiteConfig {
  schemaVersion: number;
  slug: string;
  name: string;
  shortName: string;
  legalName: string;
  cityState: string;
  cityStateLong: string;
  county: string;
  stateZip: string;
  timezone: string;
  origin: string;
  mailFrom: string;
  mailFromName: string;
  vapidSubject: string;
  storagePrefix: string;
  cookiePrefix: string;
  robotsNoindex: boolean;
  footer: {
    builtBy: string;
    printBy: string;
    /** Optional HTML shown in the top orientation strip below the weather bar. Defaults to a plain-English neighbor-guide + official-portal notice. */
    orientationHtml?: string;
  };
  officialPortal: {
    name: string;
    shortUrl: string;
    feedUrl: string;
    accountUrl: string;
    formsUrl: string;
    resourcesUrl: string;
  };
  branding: {
    logoLight: string;
    logoDark: string;
    /** Optional vector favicon; browsers that support SVG icons use it over the PNG. */
    faviconSvg?: string;
    /** Optional spinning part of the logo, cut out as a square sprite (see scripts/build-site.mjs). */
    logoRotor?: { light: string; dark?: string; centerX: number; centerY: number; radius: number; width: number; height: number };
    appleTouchIcon: string;
    favicon: string;
    podcastCover: string;
    heroPhoto: {
      src: string;
      alt: string;
      caption: string;
      season: string;
    };
  };
  theme: {
    themeColor: string;
    light: Record<string, string>;
    dark: Record<string, string>;
  };
  languages: string[];
  committees: string[];
  location: {
    center: [number, number];
    defaultZoom: number;
    minZoom: number;
    maxZoom: number;
    pinLabelZoom: number;
    cityStripPattern: string;
    streets: StreetSegmentConfig[];
  };
  geo: {
    center: [number, number];
    streets: Array<{ name: string; coords: Array<[number, number]> }>;
    median: Array<Array<[number, number]>>;
    alleys: Array<Array<[number, number]>>;
    ponds: Array<Array<[number, number]>>;
    greenway: Array<Array<[number, number]>>;
    trailSpur: Array<Array<[number, number]>>;
    trailhead: Array<Array<[number, number]>>;
    recreation: Array<Array<[number, number]>>;
    woods: Array<Array<[number, number]>>;
  };
  telemetry: {
    lat: number;
    lon: number;
    timezone: string;
    countyLabel: string;
    trailLabel: string;
    trailNorthDest: string;
    snowThresholdInches: number;
    freezeWatchTempF: number;
    weatherBarAriaLabel: string;
    weatherLoadingLabel: string;
  };
  /** Inbound board address routed to this Worker by Email Routing (written to BOARD_INBOX_ADDRESS by setup). */
  boardInboxAddress?: string;
  /** Opt-in weekly email summary of the past week's updates (sent by the DIGEST_CRON trigger). */
  digest?: {
    enabled: boolean;
  };
  /**
   * Neighbor-run dues reminders, scheduled by a Cloudflare Workflow. They point to the official
   * portal for balances and payment; the site never holds dues amounts owed or payment details.
   */
  duesReminders?: {
    enabled: boolean;
    /** Plain-text name used in the subject, e.g. "Annual HOA dues". */
    label: string;
    /** Recurring due date as MM-DD, e.g. "01-01". */
    dueMonthDay: string;
    /** Days before the due date to email, e.g. [14, 3]. */
    daysBefore: number[];
    /** Local hour (site timezone) the reminders go out. */
    sendHourLocal: number;
    /** Plain-text note in the body, e.g. how to pay without the card fee. */
    note: string;
    /** Where to check a balance or pay. Defaults to officialPortal.accountUrl. */
    payUrl?: string;
  };
  notifications: {
    quietStartHour: number;
    quietEndHour: number;
    quietHoursLabel: string;
    timezoneLabel: string;
    presets: {
      essentials: { title: string; tag: string; desc: string; cadence: string };
      balanced: { title: string; tag: string; desc: string; cadence: string };
      everything: { title: string; tag: string; desc: string; cadence: string };
    };
  };
  podcast: {
    enabled: boolean;
    /** Optional Apple Podcasts Connect directory URL (e.g. https://podcasts.apple.com/...). When omitted, direct RSS handoff with clipboard copy is used. */
    appleUrl?: string;
    title: string;
    description: string;
    author: string;
    ownerName: string;
    ownerEmail: string;
    coverImage: string;
    baselineEpisode?: {
      slug: string;
      guidPath: string;
      title: string;
      description: string;
      audioUrl: string | null;
      lengthBytes: number;
      durationSeconds: number;
      duration: string;
      pubDate: string;
      introCue?: {
        start: number;
        end: number;
        text: Record<string, string>;
      };
      sentenceCues?: Record<string, [number, number]>;
      letterParas?: LetterParagraphCue[];
    };
  };
  seasonal: {
    slug: string;
    badge: string;
    title: string;
    dateline: string;
    greeting: string;
    signature: string;
    addressPlaceholder: string;
    archiveHeading: string;
    archiveItems: Array<{ id: string; html: string }>;
    paragraphs: Array<{ id: string; html: string }>;
    fridgeDates: FridgeDateConfig[];
    printTakeaways: string[];
  };
  contacts: {
    managementName: string;
    managementShortName: string;
    /** Optional website; the footer links the management company's name to it. */
    managementUrl?: string;
    managementPhone: string;
    managementEmail: string;
    whoToCall: Array<{
      org: string;
      /** Optional website URL for the organization name itself. */
      orgUrl?: string;
      sub: string;
      label: string;
      href: string;
      external?: boolean;
    }>;
  };
  spots: Record<string, SpotConfig>;
  faq: {
    title: string;
    noteHtml: string;
    searchPlaceholder: string;
    noMatchHtml: string;
    items: FaqItemConfig[];
  };
  translations?: Record<string, NeighborhoodTranslation>;
}
