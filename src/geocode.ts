import type { SiteConfig } from './config-types';
import { SITE_CONFIG } from './generated/site-config';

export interface ParsedAddress {
  streetNumber: string | null;
  streetName: string;
  addressLine: string;
  lat: number;
  lng: number;
  matchedStreet: boolean;
  exactMatch?: boolean;
}

function interpolateFromKnownPoints(
  points: Record<string, [number, number]>,
  numVal: number
): [number, number] | null {
  const entries = Object.entries(points)
    .map(([k, v]) => ({ num: parseInt(k, 10), coord: v }))
    .filter((e) => !Number.isNaN(e.num))
    .sort((a, b) => a.num - b.num);
  if (entries.length === 0) return null;
  if (entries.length === 1) return entries[0].coord;

  const sameParity = entries.filter((e) => e.num % 2 === numVal % 2);
  const pool = sameParity.length >= 2 ? sameParity : entries;

  let lower = pool[0];
  let upper = pool[pool.length - 1];
  for (const e of pool) {
    if (e.num <= numVal) lower = e;
    if (e.num >= numVal) {
      upper = e;
      break;
    }
  }
  if (lower.num === upper.num) {
    lower = entries[0];
    upper = entries[entries.length - 1];
    for (const e of entries) {
      if (e.num <= numVal) lower = e;
      if (e.num >= numVal) {
        upper = e;
        break;
      }
    }
  }
  if (lower.num === upper.num) return lower.coord;
  const t = Math.max(0, Math.min(1, (numVal - lower.num) / (upper.num - lower.num)));
  return [
    Number((lower.coord[0] + (upper.coord[0] - lower.coord[0]) * t).toFixed(6)),
    Number((lower.coord[1] + (upper.coord[1] - lower.coord[1]) * t).toFixed(6)),
  ];
}

export function parseAndGeocodeAddress(
  rawAddress: string,
  config: SiteConfig = SITE_CONFIG
): ParsedAddress {
  const stripPattern = config.location?.cityStripPattern;
  let cleaned = rawAddress;
  if (stripPattern) {
    try {
      cleaned = cleaned.replace(new RegExp(stripPattern, 'i'), '');
    } catch {
      // Ignore malformed custom strip regex
    }
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  const match = cleaned.match(/^(\d+[A-Za-z]?)\s+(.+)$/);
  const streetNumber = match ? match[1] : null;
  const rawStreet = (match ? match[2] : cleaned).trim();
  const streetLower = rawStreet.toLowerCase().replace(/\./g, '');

  const streets = config.location?.streets || [];
  const seg = streets.find((s) =>
    s.aliases.some((alias) => streetLower === alias || streetLower.startsWith(alias + ' '))
  );

  const [centerLat, centerLng] = config.location?.center || [39.7445, -83.8058];

  if (!seg) {
    // Fallback near configured neighborhood center with slight deterministic jitter
    let hash = 0;
    for (let i = 0; i < cleaned.length; i++) hash = (hash * 31 + cleaned.charCodeAt(i)) | 0;
    const jLat = ((hash & 0xff) / 255 - 0.5) * 0.0014;
    const jLng = (((hash >> 8) & 0xff) / 255 - 0.5) * 0.0024;
    return {
      streetNumber,
      streetName: rawStreet || config.name,
      addressLine: cleaned || config.name,
      lat: Number((centerLat + jLat).toFixed(6)),
      lng: Number((centerLng + jLng).toFixed(6)),
      matchedStreet: false,
      exactMatch: false,
    };
  }

  const numKey = streetNumber ? streetNumber.replace(/[^0-9]/g, '') : '';
  if (seg.points && Object.keys(seg.points).length > 0) {
    const exact = numKey ? seg.points[numKey] : undefined;
    if (exact) {
      return {
        streetNumber,
        streetName: seg.canonical,
        addressLine: streetNumber ? `${streetNumber} ${seg.canonical}` : seg.canonical,
        lat: Number(exact[0].toFixed(6)),
        lng: Number(exact[1].toFixed(6)),
        matchedStreet: true,
        exactMatch: true,
      };
    }
    const parsedNum = numKey ? parseInt(numKey, 10) : NaN;
    if (!Number.isNaN(parsedNum)) {
      const interp = interpolateFromKnownPoints(seg.points, parsedNum);
      if (interp) {
        return {
          streetNumber,
          streetName: seg.canonical,
          addressLine: streetNumber ? `${streetNumber} ${seg.canonical}` : seg.canonical,
          lat: interp[0],
          lng: interp[1],
          matchedStreet: true,
          exactMatch: false,
        };
      }
    }
  }

  const numVal = streetNumber ? parseInt(streetNumber, 10) : Math.round((seg.minNum + seg.maxNum) / 2);
  const clamped = Math.max(seg.minNum, Math.min(seg.maxNum, isNaN(numVal) ? seg.minNum : numVal));
  const t = seg.maxNum === seg.minNum ? 0.5 : (clamped - seg.minNum) / (seg.maxNum - seg.minNum);
  const side = isNaN(numVal) ? 1 : numVal % 2 === 0 ? 1 : -1;

  const lat = seg.start[0] + (seg.end[0] - seg.start[0]) * t + seg.perpLat * side;
  const lng = seg.start[1] + (seg.end[1] - seg.start[1]) * t + seg.perpLng * side;

  return {
    streetNumber,
    streetName: seg.canonical,
    addressLine: streetNumber ? `${streetNumber} ${seg.canonical}` : seg.canonical,
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    matchedStreet: true,
    exactMatch: false,
  };
}
