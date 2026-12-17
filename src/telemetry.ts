import type { SiteConfig } from './config-types';
import { SITE_CONFIG } from './generated/site-config';

const TELEMETRY_FRESH_CC = 'public, max-age=300, s-maxage=600, stale-while-revalidate=1800';
const TELEMETRY_STALE_CC = 'public, max-age=21600';

const WMO_CODES: Record<number, string> = {
  0: 'Clear',
  1: 'Mostly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Freezing fog',
  51: 'Light drizzle',
  53: 'Drizzle',
  55: 'Heavy drizzle',
  61: 'Light rain',
  63: 'Rain',
  65: 'Heavy rain',
  66: 'Freezing rain',
  67: 'Heavy freezing rain',
  71: 'Light snow',
  73: 'Snow',
  75: 'Heavy snow',
  77: 'Snow grains',
  80: 'Rain showers',
  81: 'Showers',
  82: 'Heavy showers',
  85: 'Snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorm',
  96: 'Storm with hail',
  99: 'Severe storm',
};

function compass(deg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

function fmtClock(isoStr: string | undefined, offsetMinutes: number): string {
  if (!isoStr || !isoStr.includes('T')) return '';
  const parts = isoStr.split('T')[1].split(':');
  let total = parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10) + (offsetMinutes || 0);
  total = ((total % 1440) + 1440) % 1440;
  const h24 = Math.floor(total / 60);
  const m = total % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
}

function trailWindSummary(speedMph: number, dirDeg: number, northDest: string): string {
  const dir = compass(dirDeg);
  const rad = (dirDeg * Math.PI) / 180;
  const northPush = -Math.cos(rad) * speedMph;
  if (Math.abs(northPush) < 2.5) {
    return `${Math.round(speedMph)} mph ${dir} (calm on the trail)`;
  }
  if (northPush > 0) {
    return `${Math.round(speedMph)} mph ${dir} (tailwind biking north to ${northDest}, headwind back)`;
  }
  return `${Math.round(speedMph)} mph ${dir} (headwind biking north to ${northDest}, tailwind back)`;
}

interface NwsAlert {
  event: string;
  headline: string;
  severity: string;
}

function alleyAndPondSummary(
  snow48: number,
  rain48: number,
  lowF: number,
  alerts: NwsAlert[],
  opts: { county: string; snowThreshold: number; freezeF: number }
) {
  if (snow48 >= opts.snowThreshold) {
    return {
      level: 'alert',
      short: `Lane plow weather (${snow48.toFixed(1)}" snow ahead)`,
      detail: `${snow48.toFixed(1)}" of snow expected over the next 48 hours (past our ${opts.snowThreshold}" lane plow threshold). Keep cars and bins clear of the lane edges.`,
    };
  }
  if (alerts.length > 0) {
    const top = alerts[0];
    return {
      level: 'alert',
      short: `${top.event} (${opts.county})`,
      detail: top.headline || `${top.event} is active for ${opts.county}.`,
    };
  }
  if (rain48 >= 0.5) {
    return {
      level: 'watch',
      short: `Rain ahead (${rain48.toFixed(2)}" in 48h)`,
      detail: `${rain48.toFixed(2)}" of rain expected in the next 48 hours. Hold off on lawn fertilizer near curbs and ponds.`,
    };
  }
  if (lowF <= opts.freezeF) {
    return {
      level: 'watch',
      short: `Freeze tonight (${Math.round(lowF)}°F) · No lane snow forecast`,
      detail: `Overnight low near ${Math.round(lowF)}°F with little snow expected (${snow48.toFixed(1)}"). Disconnect outdoor hoses and watch footbridges for slick spots.`,
    };
  }
  return {
    level: 'calm',
    short: 'No lane snow forecast · No weather alerts',
    detail: `Next 48 hours: ${snow48.toFixed(1)}" snow, ${rain48.toFixed(2)}" rain, low near ${Math.round(lowF)}°F. No active ${opts.county} weather alerts.`,
  };
}

function soilSummary(soilF: number | null | undefined) {
  if (soilF === null || soilF === undefined || Number.isNaN(soilF)) {
    return { tempF: null, short: 'Unavailable', detail: 'Soil temperature is temporarily offline.' };
  }
  const r = Math.round(soilF);
  if (r < 36) {
    return { tempF: r, short: `${r}°F (ground dormant)`, detail: `Ground is ${r}°F a few inches down, so beds are dormant for winter.` };
  }
  if (r < 50) {
    return { tempF: r, short: `${r}°F (cool-season yard work)`, detail: `Soil is ${r}°F, ready for bed cleanup, mulch, and early cool-season perennials.` };
  }
  if (r < 62) {
    return { tempF: r, short: `${r}°F (prime planting window)`, detail: `Soil is ${r}°F, a good planting window for native perennials and garden beds.` };
  }
  return { tempF: r, short: `${r}°F (warm-season watering)`, detail: `Soil is ${r}°F. Water early in the morning to save moisture and avoid runoff.` };
}

function aqiLabel(aqi: number | null | undefined): string {
  if (aqi === null || aqi === undefined) return 'Air quality checking';
  if (aqi <= 50) return `Good air (AQI ${Math.round(aqi)})`;
  if (aqi <= 100) return `Moderate air (AQI ${Math.round(aqi)})`;
  if (aqi <= 150) return `Sensitive air (AQI ${Math.round(aqi)})`;
  return `Poor air (AQI ${Math.round(aqi)})`;
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number, headers?: Record<string, string>): Promise<T | null> {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new Error(`Timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const res = await Promise.race([
      fetch(url, { headers, signal: ctrl.signal }),
      timeoutPromise,
    ]);
    if (!res.ok) {
      console.error(JSON.stringify({ event: 'telemetry_http_error', url, status: res.status }));
      return null;
    }
    return (await Promise.race([res.json(), timeoutPromise])) as T;
  } catch (err) {
    console.error(JSON.stringify({ event: 'telemetry_fetch_error', url, error: err instanceof Error ? err.message : String(err) }));
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface OpenMeteoForecast {
  current?: {
    time?: string;
    temperature_2m: number;
    apparent_temperature: number;
    wind_speed_10m: number;
    wind_direction_10m: number;
    weather_code: number;
  };
  hourly?: {
    time?: string[];
    soil_temperature_6cm?: Array<number | null>;
  };
  daily?: {
    temperature_2m_min?: Array<number | null>;
    temperature_2m_max?: Array<number | null>;
    sunrise?: string[];
    sunset?: string[];
    snowfall_sum?: Array<number | null>;
    precipitation_sum?: Array<number | null>;
    uv_index_max?: Array<number | null>;
  };
}

interface OpenMeteoAirQuality {
  current?: {
    us_aqi?: number | null;
  };
}

interface NwsAlertsResponse {
  features?: Array<{
    properties?: {
      event?: string;
      headline?: string;
      severity?: string;
    };
  }>;
}

export async function fetchSiteTelemetry(config: SiteConfig = SITE_CONFIG) {
  const t = config.telemetry;
  const lat = t.lat;
  const lon = t.lon;
  const tzParam = encodeURIComponent(t.timezone || config.timezone || 'America/New_York');

  const wxUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    '&current=temperature_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,weather_code,precipitation' +
    '&hourly=soil_temperature_6cm' +
    '&daily=temperature_2m_min,temperature_2m_max,sunrise,sunset,snowfall_sum,precipitation_sum,uv_index_max' +
    `&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch&timezone=${tzParam}&forecast_days=2`;

  const aqUrl =
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}` +
    `&current=us_aqi,pm2_5&timezone=${tzParam}`;

  const nwsUrl = `https://api.weather.gov/alerts/active?point=${lat},${lon}`;
  const ua = `${config.slug || 'neighborhood-portal'}/1.0 (${config.origin || 'https://example.org'})`;

  const [wx, aq, nws] = await Promise.all([
    fetchJsonWithTimeout<OpenMeteoForecast>(wxUrl, 3500),
    fetchJsonWithTimeout<OpenMeteoAirQuality>(aqUrl, 2500),
    fetchJsonWithTimeout<NwsAlertsResponse>(nwsUrl, 2500, {
      Accept: 'application/geo+json',
      'User-Agent': ua,
    }),
  ]);

  if (!wx || !wx.current) {
    return null;
  }

  const cur = wx.current;
  const daily = wx.daily || {};
  const snow48 = (daily.snowfall_sum || [0, 0]).reduce<number>((a, b) => a + (b || 0), 0);
  const rain48 = (daily.precipitation_sum || [0, 0]).reduce<number>((a, b) => a + (b || 0), 0);
  const minCandidates = (daily.temperature_2m_min || [cur.temperature_2m]).filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v)
  );
  const lowF = minCandidates.length ? Math.min(...minCandidates) : cur.temperature_2m;
  const highF = daily.temperature_2m_max?.[0] ?? cur.temperature_2m;
  const sunrise = fmtClock(daily.sunrise?.[0], 0);
  const sunset = fmtClock(daily.sunset?.[0], 0);
  const bikeLights = fmtClock(daily.sunset?.[0], -20);
  const uvMax = daily.uv_index_max?.[0] ?? null;

  let soilF: number | null | undefined = null;
  if (wx.hourly?.time && wx.hourly?.soil_temperature_6cm) {
    const hourPrefix = (cur.time || '').slice(0, 13);
    const idx = wx.hourly.time.findIndex((ts) => ts.startsWith(hourPrefix));
    soilF = wx.hourly.soil_temperature_6cm[idx >= 0 ? idx : 0];
  }

  const alerts: NwsAlert[] = (nws?.features || []).map((f) => ({
    event: f.properties?.event || 'Weather Alert',
    headline: f.properties?.headline || '',
    severity: f.properties?.severity || '',
  }));

  const usAqi = aq?.current?.us_aqi ?? null;

  return {
    ok: true,
    fetchedAt: Date.now(),
    partial: aq === null || nws === null,
    tempF: Math.round(cur.temperature_2m),
    feelsF: Math.round(cur.apparent_temperature),
    sky: WMO_CODES[cur.weather_code] || 'Current',
    windMph: Math.round(cur.wind_speed_10m),
    windDir: compass(cur.wind_direction_10m),
    trailWind: trailWindSummary(cur.wind_speed_10m, cur.wind_direction_10m, t.trailNorthDest || 'Town Center'),
    lowF: Math.round(lowF),
    highF: Math.round(highF),
    sunrise,
    sunset,
    bikeLights,
    uvMax: uvMax !== null ? uvMax.toFixed(1) : null,
    snow48,
    rain48,
    aqi: usAqi !== null ? Math.round(usAqi) : null,
    aqiText: aqiLabel(usAqi),
    alerts,
    alertCount: alerts.length,
    watch: alleyAndPondSummary(snow48, rain48, lowF, alerts, {
      county: t.countyLabel || 'County',
      snowThreshold: typeof t.snowThresholdInches === 'number' ? t.snowThresholdInches : 2.0,
      freezeF: typeof t.freezeWatchTempF === 'number' ? t.freezeWatchTempF : 28,
    }),
    soil: soilSummary(soilF),
  };
}

/**
 * Edge-cached neighborhood weather/AQI/NWS endpoint with stale-while-revalidate fallback.
 */
export async function handleTelemetryRequest(
  reqUrl: string,
  cache: Cache | null,
  waitUntil?: (p: Promise<unknown>) => void,
  config: SiteConfig = SITE_CONFIG
): Promise<Response> {
  const origin = new URL(reqUrl).origin;
  const freshKey = new Request(`${origin}/api/telemetry`, { method: 'GET' });
  const staleKey = new Request(`${origin}/api/telemetry?stale=1`, { method: 'GET' });

  if (cache) {
    const cached = await cache.match(freshKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set('X-Telemetry-Cache', 'HIT');
      return new Response(cached.body, { status: cached.status, headers });
    }
  }

  const payload = await fetchSiteTelemetry(config);
  if (payload) {
    const body = JSON.stringify(payload);
    const freshRes = new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': TELEMETRY_FRESH_CC,
        'X-Telemetry-Cache': 'MISS',
      },
    });
    if (cache) {
      const staleRes = new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': TELEMETRY_STALE_CC,
        },
      });
      const putPromise = Promise.all([cache.put(freshKey, freshRes.clone()), cache.put(staleKey, staleRes)]);
      if (waitUntil) waitUntil(putPromise);
      else await putPromise;
    }
    return freshRes;
  }

  if (cache) {
    const staleHit = await cache.match(staleKey);
    if (staleHit) {
      try {
        const staleJson = (await staleHit.json()) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...staleJson, stale: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=60',
            'X-Telemetry-Cache': 'STALE',
          },
        });
      } catch {
        // Ignore malformed stale cache
      }
    }
  }

  return new Response(JSON.stringify({ ok: false, error: 'Live conditions temporarily unavailable' }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Telemetry-Cache': 'ERROR',
    },
  });
}
