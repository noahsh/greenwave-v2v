/**
 * Photon (OSM) forward geocoding with a strictly offline direct-coordinate path.
 * Network calls are CORS-safe, key-free and bounded by a 9 s abortable timeout.
 */
import { haversineM } from '../core/geohash';
import type { GeocodeResult, NavPoint } from './types';

const configuredPhoton = import.meta.env?.VITE_PHOTON_URL?.trim();
const PHOTON_ENDPOINT = configuredPhoton
  ? configuredPhoton.endsWith('/')
    ? configuredPhoton
    : `${configuredPhoton}/`
  : 'https://photon.komoot.io/api/';
const GEOCODE_TIMEOUT_MS = 9_000;
const RESULT_LIMIT = 6;
const COORDINATE_QUERY =
  /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(?:,|\s)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const valueAsText = (value: unknown): string => {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

const isFinitePoint = (point: NavPoint | undefined): point is NavPoint =>
  Boolean(
    point &&
      Number.isFinite(point.lat) &&
      Number.isFinite(point.lon) &&
      point.lat >= -90 &&
      point.lat <= 90 &&
      point.lon >= -180 &&
      point.lon <= 180,
  );

/** Rounded geodesic distance from an optional bias point, or undefined when no valid point exists. */
function distanceFrom(near: NavPoint | undefined, point: NavPoint): number | undefined {
  if (!isFinitePoint(near)) return undefined;
  return Math.round(haversineM(near, point));
}

/** Read a GeoJSON Point's [lon, lat], rejecting malformed or out-of-range coordinates. */
function parseLonLat(value: unknown): { lat: number; lon: number } | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const lon = value[0];
  const lat = value[1];
  if (typeof lon !== 'number' || typeof lat !== 'number') return null;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return null;
  return { lat, lon };
}

/** Map Photon's single-letter OSM entity codes onto readable GeoJSON-style names. */
function normalizeOsmType(value: string): string {
  const lower = value.toLowerCase();
  if (lower === 'n' || lower === 'node') return 'node';
  if (lower === 'w' || lower === 'way') return 'way';
  if (lower === 'r' || lower === 'relation') return 'relation';
  return lower;
}

/** Build a display name plus a readable address label from Photon properties. */
function describePlace(
  properties: Record<string, unknown>,
  point: NavPoint,
): { name: string; label: string } {
  const name = textOf(properties.name) || textOf(properties.title);
  const street = textOf(properties.street);
  const houseNumber = textOf(properties.housenumber);
  const streetLine = [houseNumber, street].filter((part) => part.length > 0).join(' ');
  const city = textOf(properties.city) || textOf(properties.district);
  const state = textOf(properties.state);
  const country = textOf(properties.country);

  let primary = name;
  if (!primary || (street && primary.toLowerCase() === street.toLowerCase())) {
    primary = streetLine || primary;
  }
  if (!primary) primary = city || state || country;

  const parts: string[] = [];
  const pushPart = (value: string): void => {
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (parts.some((part) => part.toLowerCase() === key)) return;
    parts.push(trimmed);
  };

  pushPart(primary);
  if (
    name &&
    streetLine &&
    primary === name &&
    street &&
    !name.toLowerCase().includes(street.toLowerCase())
  ) {
    pushPart(streetLine);
  }
  for (const value of [city, state, country]) {
    if (!value) continue;
    const key = value.toLowerCase();
    if (parts.some((part) => part.toLowerCase().includes(key))) continue;
    pushPart(value);
  }

  const label = parts.join(', ') || `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`;
  return { name: primary || label, label };
}

function parsePhotonPayload(payload: unknown, near?: NavPoint): GeocodeResult[] {
  if (!isRecord(payload) || !Array.isArray(payload.features)) {
    throw new Error('Photon geocoder returned an unexpected payload');
  }
  const results: GeocodeResult[] = [];
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();

  for (let index = 0; index < payload.features.length && results.length < RESULT_LIMIT; index++) {
    const feature: unknown = payload.features[index];
    if (!isRecord(feature)) continue;
    const geometry = isRecord(feature.geometry) ? feature.geometry : null;
    const coordinate = geometry ? parseLonLat(geometry.coordinates) : null;
    if (!coordinate) continue;
    const properties = isRecord(feature.properties) ? feature.properties : {};
    const point: NavPoint = { lat: coordinate.lat, lon: coordinate.lon };
    const { name, label } = describePlace(properties, point);

    const osmId = valueAsText(properties.osm_id);
    const osmType = normalizeOsmType(valueAsText(properties.osm_type));
    const id = osmId
      ? `osm:${osmType || 'unknown'}:${osmId}`
      : `photon:${coordinate.lat.toFixed(6)},${coordinate.lon.toFixed(6)}:${index}`;
    if (seenIds.has(id)) continue;
    const labelKey = `${label.toLowerCase()}|${coordinate.lat.toFixed(5)}|${coordinate.lon.toFixed(5)}`;
    if (seenLabels.has(labelKey)) continue;
    seenIds.add(id);
    seenLabels.add(labelKey);

    const kind =
      textOf(properties.osm_value) || textOf(properties.type) || textOf(properties.osm_key);
    const distanceM = distanceFrom(near, point);
    const result: GeocodeResult = {
      id,
      name,
      label,
      lat: coordinate.lat,
      lon: coordinate.lon,
    };
    if (kind) result.kind = kind;
    if (distanceM !== undefined) result.distanceM = distanceM;
    results.push(result);
  }

  return results;
}

/** Parse `"lat, lon"` (comma or whitespace separated) without any network access. */
function parsePinnedLocation(query: string, near?: NavPoint): GeocodeResult | null {
  const match = COORDINATE_QUERY.exec(query);
  if (!match) return null;
  const lat = Number(match[1]);
  const lon = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90) {
    throw new Error(`Invalid coordinates: latitude must be between -90 and 90 (received ${lat})`);
  }
  if (lon < -180 || lon > 180) {
    throw new Error(`Invalid coordinates: longitude must be between -180 and 180 (received ${lon})`);
  }
  const point: NavPoint = { lat, lon };
  const result: GeocodeResult = {
    id: `pin:${lat.toFixed(6)},${lon.toFixed(6)}`,
    name: 'Pinned location',
    label: 'Pinned location',
    lat,
    lon,
    kind: 'pin',
  };
  const distanceM = distanceFrom(near, point);
  if (distanceM !== undefined) result.distanceM = distanceM;
  return result;
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error.trim();
  return 'network error';
}

/** Forward an external AbortSignal into the request controller; returns a cleanup function. */
function forwardAbort(source: AbortSignal | undefined, controller: AbortController): () => void {
  if (!source) return () => undefined;
  if (source.aborted) {
    controller.abort(source.reason);
    return () => undefined;
  }
  const onAbort = (): void => controller.abort(source.reason);
  source.addEventListener('abort', onAbort, { once: true });
  return () => source.removeEventListener('abort', onAbort);
}

/**
 * Search Photon for up to six places, biased by `near` when supplied.
 * Direct `"lat, lon"` input returns a synthetic "Pinned location" without touching the network.
 * Network, timeout and HTTP failures throw descriptive errors; an empty result set is valid.
 */
export async function searchPlaces(
  query: string,
  near?: NavPoint,
  signal?: AbortSignal,
): Promise<GeocodeResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const pinned = parsePinnedLocation(trimmed, near);
  if (pinned) return [pinned];

  const url = new URL(PHOTON_ENDPOINT);
  url.searchParams.set('q', trimmed);
  url.searchParams.set('limit', String(RESULT_LIMIT));
  url.searchParams.set('lang', 'en');
  if (isFinitePoint(near)) {
    url.searchParams.set('lat', near.lat.toFixed(6));
    url.searchParams.set('lon', near.lon.toFixed(6));
  }

  const controller = new AbortController();
  const cleanupAbort = forwardAbort(signal, controller);
  const timer = setTimeout(() => controller.abort(), GEOCODE_TIMEOUT_MS);

  try {
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (controller.signal.aborted) {
        throw new Error(`Photon geocoder timed out after ${GEOCODE_TIMEOUT_MS / 1000} s`, {
          cause: error,
        });
      }
      throw new Error(`Photon geocoder request failed: ${describeError(error)}`, { cause: error });
    }

    if (!response.ok) {
      const statusText = response.statusText ? ` ${response.statusText}` : '';
      throw new Error(`Photon geocoder HTTP ${response.status}${statusText}`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (controller.signal.aborted) {
        throw new Error(`Photon geocoder timed out after ${GEOCODE_TIMEOUT_MS / 1000} s`, {
          cause: error,
        });
      }
      throw new Error('Photon geocoder returned invalid JSON', { cause: error });
    }

    return parsePhotonPayload(payload, near);
  } finally {
    clearTimeout(timer);
    cleanupAbort();
  }
}
