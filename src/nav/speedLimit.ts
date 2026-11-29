/**
 * OSM speed-limit lookup for the navigation layer.
 *
 * Posts a small Overpass QL query for ways carrying `maxspeed` (or a directional
 * variant) near a WGS84 point, keeps the nearest way centre inside the requested
 * radius, and converts the tag to km/h. Successful numeric results are memoised
 * per geohash-7 cell and ten-minute time bucket; failures are never cached so a
 * transient outage cannot pin the cockpit to "unavailable" for ten minutes.
 */
import { encodeGeohash, haversineM } from '../core/geohash';
import type { NavPoint } from './types';

/** Public Overpass interpreter endpoint; CORS-enabled and key-free. Override with VITE_OVERPASS_URL. */
export const OVERPASS_ENDPOINT =
  import.meta.env?.VITE_OVERPASS_URL?.trim() || 'https://overpass-api.de/api/interpreter';
/** How long a successful lookup stays fresh (ms). */
export const SPEED_LIMIT_CACHE_TTL_MS = 10 * 60_000;
/** Default search radius around the vehicle (m). */
export const DEFAULT_SPEED_LIMIT_RADIUS_M = 80;

const REQUEST_TIMEOUT_MS = 8_000;
const TIMEOUT_ERROR = `OSM lookup timed out after ${REQUEST_TIMEOUT_MS / 1000} s`;
const MAX_CACHE_ENTRIES = 256;
const MAX_PLAUSIBLE_KMH = 300;
const MPH_TO_KMH = 1.609344;
const KNOT_TO_KMH = 1.852;

/**
 * Conservative implicit urban limits (km/h). Only values that are uniform enough
 * to be safe are mapped; unknown country tags deliberately return null.
 */
const URBAN_DEFAULTS_KMH: Readonly<Record<string, number>> = {
  'at:urban': 50,
  'be:urban': 50,
  'ch:urban': 50,
  'cz:urban': 50,
  'de:urban': 50,
  'dk:urban': 50,
  'es:urban': 50,
  'fi:urban': 50,
  'fr:urban': 50,
  'gb:urban': 48.3,
  'hr:urban': 50,
  'hu:urban': 50,
  'ie:urban': 50,
  'it:urban': 50,
  'lu:urban': 50,
  'nl:urban': 50,
  'no:urban': 50,
  'pl:urban': 50,
  'pt:urban': 50,
  'ro:urban': 50,
  'se:urban': 50,
  'si:urban': 50,
  'sk:urban': 50,
};

/** Where a limit came from; `unavailable` means no usable numeric limit. */
export type SpeedLimitSource = 'osm' | 'cached' | 'unavailable';

/** Result of an OSM speed-limit lookup; limit is km/h, null when unknown. */
export interface SpeedLimitResult {
  limitKmh: number | null;
  source: SpeedLimitSource;
  roadName?: string;
  wayId?: number;
  distanceM?: number;
  raw?: string;
  error?: string;
}

/** Minimal Overpass way shape: id, WGS84 centre, and string tags. */
export interface OverpassWay {
  id: number;
  center: NavPoint;
  tags: Record<string, string>;
}

/** A way and its haversine distance (m) from the query point. */
export interface NearestWayMatch {
  way: OverpassWay;
  distanceM: number;
}

/** Lookup knobs; `fetchImpl` and `now` exist for deterministic tests. */
export interface SpeedLimitLookupOptions {
  signal?: AbortSignal;
  radiusM?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface CacheEntry {
  result: SpeedLimitResult;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/**
 * Parse an OSM `maxspeed` value into km/h.
 * Accepts plain numbers, mph/km/h/knots, `walk`, `CC:urban`, and `CC:zoneNN`;
 * `none`, `signals`, conditional, or unknown values return null (unknown, not unlimited).
 */
export function parseMaxspeed(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!value) return null;
  if (value === 'walk') return 5;
  if (value === 'none' || value === 'signals' || value === 'variable' || value === 'implicit') {
    return null;
  }

  const urban = URBAN_DEFAULTS_KMH[value];
  if (urban !== undefined) return urban;

  const zone = /^[a-z]{2}:zone(\d{1,3})$/.exec(value);
  if (zone) return plausibleKmh(Number(zone[1]));

  const match = /^(\d{1,3}(?:[.,]\d{1,2})?)\s*(km\/h|kmh|kph|mph|knots?|kn|kt)?$/.exec(value);
  if (!match) return null;
  const amount = Number(match[1].replace(',', '.'));
  const unit = match[2];
  let factor = 1;
  if (unit === 'mph') factor = MPH_TO_KMH;
  else if (unit === 'knot' || unit === 'knots' || unit === 'kn' || unit === 'kt') {
    factor = KNOT_TO_KMH;
  }
  return plausibleKmh(amount * factor);
}

/**
 * Pick the nearest way centre to a WGS84 point.
 * Returns null when no way centre is within `radiusM` metres (default 80 m).
 */
export function pickNearestWay(
  ways: readonly OverpassWay[],
  point: NavPoint,
  radiusM: number = DEFAULT_SPEED_LIMIT_RADIUS_M,
): NearestWayMatch | null {
  if (!isValidPoint(point)) return null;
  const radius = normalizeRadius(radiusM);
  let best: NearestWayMatch | null = null;
  for (const way of ways) {
    const center = way?.center;
    if (!center || !isValidPoint(center)) continue;
    const distanceM = haversineM(point, center);
    if (distanceM <= radius && (best === null || distanceM < best.distanceM)) {
      best = { way, distanceM };
    }
  }
  return best;
}

/** Drop all memoised lookups (tests, logout, or a manual refresh). */
export function clearSpeedLimitCache(): void {
  cache.clear();
}

/**
 * Look up the nearest OSM speed limit around a WGS84 point.
 * Never throws: network, HTTP, parse, timeout and abort failures return
 * `{ limitKmh: null, source: 'unavailable', error }`. Radius is clamped to 1–1000 m.
 */
export async function lookupSpeedLimit(
  point: NavPoint,
  options: SpeedLimitLookupOptions = {},
): Promise<SpeedLimitResult> {
  if (!isValidPoint(point)) return unavailable('invalid coordinates');
  const callerSignal = options.signal;
  if (callerSignal?.aborted) return unavailable('aborted');

  const nowMs = options.now ?? Date.now;
  const requestedAt = nowMs();
  const radiusM = normalizeRadius(options.radiusM);
  const cacheKey = `${encodeGeohash(point.lat, point.lon, 7)}:${Math.floor(
    requestedAt / SPEED_LIMIT_CACHE_TTL_MS,
  )}`;
  const cached = readCache(cacheKey, requestedAt);
  if (cached) return cached;

  const fetcher = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (typeof fetcher !== 'function') return unavailable('fetch unavailable');

  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;
  const onAbort = (): void => {
    callerAborted = true;
    controller.abort();
  };
  callerSignal?.addEventListener('abort', onAbort, { once: true });
  if (callerSignal?.aborted) onAbort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    const response = await fetcher(OVERPASS_ENDPOINT, {
      method: 'POST',
      mode: 'cors',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: buildOverpassQuery(point, radiusM) }).toString(),
      signal: controller.signal,
    });
    if (timedOut) return unavailable(TIMEOUT_ERROR);
    if (callerAborted) return unavailable('aborted');
    if (!response.ok) return unavailable(`Overpass HTTP ${response.status}`);

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      if (timedOut) return unavailable(TIMEOUT_ERROR);
      if (callerAborted) return unavailable('aborted');
      return unavailable('invalid Overpass JSON');
    }
    if (timedOut) return unavailable(TIMEOUT_ERROR);
    if (callerAborted) return unavailable('aborted');

    const elements = readElements(payload);
    if (elements === null) return unavailable('invalid Overpass response');
    const ways: OverpassWay[] = [];
    for (const element of elements) {
      const way = coerceWay(element);
      if (way) ways.push(way);
    }

    const match = pickNearestWay(ways, point, radiusM);
    if (!match) return unavailable(`no OSM maxspeed way within ${radiusM} m`);

    const result = resultForWay(match);
    cacheResult(cacheKey, result, requestedAt);
    return result;
  } catch (error) {
    if (timedOut) return unavailable(TIMEOUT_ERROR);
    if (callerAborted) return unavailable('aborted');
    return unavailable(shortErrorMessage(error));
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onAbort);
  }
}

/** True for finite WGS84 coordinates inside the legal latitude/longitude range. */
function isValidPoint(point: NavPoint): boolean {
  return (
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon) &&
    point.lat >= -90 &&
    point.lat <= 90 &&
    point.lon >= -180 &&
    point.lon <= 180
  );
}

/** Clamp a caller radius to 1–1000 m, falling back to the default for non-finite input. */
function normalizeRadius(radiusM: number | undefined): number {
  if (typeof radiusM !== 'number' || !Number.isFinite(radiusM)) {
    return DEFAULT_SPEED_LIMIT_RADIUS_M;
  }
  return Math.min(1000, Math.max(1, Math.round(radiusM)));
}

/** Reject zero, negative and implausibly fast values; round to 0.1 km/h. */
function plausibleKmh(kmh: number): number | null {
  if (!Number.isFinite(kmh) || kmh <= 0 || kmh > MAX_PLAUSIBLE_KMH) return null;
  return Math.round(kmh * 10) / 10;
}

/** Build the Overpass QL union for primary and directional maxspeed tags. */
function buildOverpassQuery(point: NavPoint, radiusM: number): string {
  const lat = point.lat.toFixed(7);
  const lon = point.lon.toFixed(7);
  const around = `(around:${radiusM},${lat},${lon})`;
  return [
    '[out:json][timeout:8];',
    '(',
    `  way["highway"]["maxspeed"]${around};`,
    `  way["highway"]["maxspeed:forward"]${around};`,
    `  way["highway"]["maxspeed:backward"]${around};`,
    ');',
    'out tags center;',
  ].join('\n');
}

/** Validate one Overpass element as a way with an in-range centre and string tags. */
function coerceWay(element: unknown): OverpassWay | null {
  if (!element || typeof element !== 'object') return null;
  const record = element as Record<string, unknown>;
  if (record.type !== 'way' || typeof record.id !== 'number' || !Number.isFinite(record.id)) {
    return null;
  }
  const centerRecord = record.center;
  if (!centerRecord || typeof centerRecord !== 'object') return null;
  const center = centerRecord as Record<string, unknown>;
  if (typeof center.lat !== 'number' || typeof center.lon !== 'number') return null;
  const point: NavPoint = { lat: center.lat, lon: center.lon };
  if (!isValidPoint(point)) return null;

  const tags: Record<string, string> = {};
  const rawTags = record.tags;
  if (rawTags && typeof rawTags === 'object') {
    for (const [key, value] of Object.entries(rawTags)) {
      if (typeof value === 'string') tags[key] = value;
    }
  }
  if (!tags.highway) return null;
  return { id: record.id, center: point, tags };
}

/** Build a result from a matched way, taking the lowest parseable limit tag. */
function resultForWay(match: NearestWayMatch): SpeedLimitResult {
  const tags = match.way.tags;
  const candidates = [tags.maxspeed, tags['maxspeed:forward'], tags['maxspeed:backward']].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );

  let raw: string | undefined;
  let limitKmh: number | null = null;
  for (const candidate of candidates) {
    const parsed = parseMaxspeed(candidate);
    if (parsed === null) continue;
    if (limitKmh === null || parsed < limitKmh) {
      limitKmh = parsed;
      raw = candidate;
    }
  }
  if (raw === undefined) raw = candidates[0];

  const result: SpeedLimitResult = {
    limitKmh,
    source: 'osm',
    wayId: match.way.id,
    distanceM: Math.round(match.distanceM * 10) / 10,
  };
  const roadName = tags.name ?? tags.ref;
  if (roadName) result.roadName = roadName;
  if (raw !== undefined) result.raw = raw;
  return result;
}

/** Extract `elements` from an Overpass JSON payload, or null when malformed. */
function readElements(payload: unknown): unknown[] | null {
  if (!payload || typeof payload !== 'object') return null;
  const elements = (payload as { elements?: unknown }).elements;
  return Array.isArray(elements) ? elements : null;
}

/** Return a cached result as source `cached`, or null when missing/expired. */
function readCache(key: string, nowMs: number): SpeedLimitResult | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (nowMs >= entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return { ...entry.result, source: 'cached' };
}

/** Memoise numeric results only; unknown/unavailable lookups are retried next time. */
function cacheResult(key: string, result: SpeedLimitResult, nowMs: number): void {
  if (result.limitKmh === null) return;
  pruneCache(nowMs);
  cache.set(key, { result, expiresAt: nowMs + SPEED_LIMIT_CACHE_TTL_MS });
}

/** Drop expired entries and bound memory with least-recently-inserted eviction. */
function pruneCache(nowMs: number): void {
  for (const [key, entry] of cache) {
    if (nowMs >= entry.expiresAt) cache.delete(key);
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/** Format a failure result. */
function unavailable(error: string): SpeedLimitResult {
  return { limitKmh: null, source: 'unavailable', error };
}

/** Keep transport error text short enough for a cockpit readout. */
function shortErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message) return message.length > 140 ? `${message.slice(0, 137)}...` : message;
  }
  return 'network error';
}
