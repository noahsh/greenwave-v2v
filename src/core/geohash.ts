/**
 * Geohash math for room assignment and hazard quorum cells.
 * Precision 6 ≈ 1.2 km × 0.6 km at mid latitudes; precision 7 ≈ 153 m.
 */

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const BASE32_INDEX: Record<string, number> = Object.fromEntries(
  [...BASE32].map((char, i) => [char, i]),
);
export const EARTH_RADIUS_M = 6_371_008.8;

export interface GeohashBox {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export interface LatLon {
  lat: number;
  lon: number;
}

export const clampLat = (lat: number): number => Math.max(-89.999999, Math.min(89.999999, lat));
export const wrapLon = (lon: number): number => ((((lon + 180) % 360) + 360) % 360) - 180;

/** Encode a coordinate as a standard geohash of the requested length (1..10). */
export function encodeGeohash(lat: number, lon: number, precision = 6): string {
  const p = Math.max(1, Math.min(10, Math.floor(precision)));
  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let even = true;
  let bit = 0;
  let ch = 0;
  let hash = '';
  const la = clampLat(lat);
  const lo = wrapLon(lon);
  while (hash.length < p) {
    if (even) {
      const mid = (lonMin + lonMax) / 2;
      if (lo >= mid) {
        ch = (ch << 1) + 1;
        lonMin = mid;
      } else {
        ch = ch << 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (la >= mid) {
        ch = (ch << 1) + 1;
        latMin = mid;
      } else {
        ch = ch << 1;
        latMax = mid;
      }
    }
    even = !even;
    if (++bit === 5) {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

/** Bounding box for a geohash string. */
export function geohashBbox(hash: string): GeohashBox {
  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let even = true;
  for (const char of hash) {
    const cd = BASE32_INDEX[char.toLowerCase()];
    if (cd === undefined) throw new Error(`Invalid geohash character: ${char}`);
    for (let mask = 16; mask; mask >>= 1) {
      if (even) {
        const mid = (lonMin + lonMax) / 2;
        if (cd & mask) lonMin = mid;
        else lonMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (cd & mask) latMin = mid;
        else latMax = mid;
      }
      even = !even;
    }
  }
  return { latMin, latMax, lonMin, lonMax };
}

/** Decode center coordinate plus half-extent errors in degrees. */
export function decodeGeohash(hash: string): {
  lat: number;
  lon: number;
  latError: number;
  lonError: number;
} {
  const box = geohashBbox(hash);
  return {
    lat: (box.latMin + box.latMax) / 2,
    lon: (box.lonMin + box.lonMax) / 2,
    latError: (box.latMax - box.latMin) / 2,
    lonError: (box.lonMax - box.lonMin) / 2,
  };
}

/** Eight adjacent cells in compass order. Offsets land on neighbor bbox centers. */
export function geohashNeighbors(hash: string): Record<
  'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw',
  string
> {
  const box = geohashBbox(hash);
  const lat = (box.latMin + box.latMax) / 2;
  const lon = (box.lonMin + box.lonMax) / 2;
  const dLat = box.latMax - box.latMin;
  const dLon = box.lonMax - box.lonMin;
  const at = (north: number, east: number) =>
    encodeGeohash(clampLat(lat + dLat * north), wrapLon(lon + dLon * east), hash.length);
  return {
    n: at(1, 0),
    ne: at(1, 1),
    e: at(0, 1),
    se: at(-1, 1),
    s: at(-1, 0),
    sw: at(-1, -1),
    w: at(0, -1),
    nw: at(1, -1),
  };
}

/** All 9 cells (self + 8 neighbors), de-duplicated around poles/antimeridian. */
export function geohash3x3(hash: string): string[] {
  const ns = geohashNeighbors(hash);
  return [...new Set([hash, ...Object.values(ns)])];
}

/** Great-circle distance in metres (haversine). */
export function haversineM(a: LatLon, b: LatLon): number {
  const φ1 = (a.lat * Math.PI) / 180;
  const φ2 = (b.lat * Math.PI) / 180;
  const dφ = φ2 - φ1;
  const dλ = ((b.lon - a.lon) * Math.PI) / 180;
  const h =
    Math.sin(dφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a→b in degrees clockwise from north. */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const φ1 = (a.lat * Math.PI) / 180;
  const φ2 = (b.lat * Math.PI) / 180;
  const dλ = ((b.lon - a.lon) * Math.PI) / 180;
  const y = Math.sin(dλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Signed smallest angular difference in degrees (-180, 180]. */
export function angleDiff(a: number, b: number): number {
  return ((((a - b) % 360) + 540) % 360) - 180;
}

/** Project a coordinate along a bearing by distance metres (spherical earth). */
export function destinationPoint(origin: LatLon, bearing: number, distanceM: number): LatLon {
  const δ = distanceM / EARTH_RADIUS_M;
  const θ = (bearing * Math.PI) / 180;
  const φ1 = (origin.lat * Math.PI) / 180;
  const λ1 = (origin.lon * Math.PI) / 180;
  const sinφ2 = Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ);
  const φ2 = Math.asin(Math.max(-1, Math.min(1, sinφ2)));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * sinφ2);
  return { lat: (φ2 * 180) / Math.PI, lon: wrapLon((λ2 * 180) / Math.PI) };
}

/** Unique geohash-6 cells sampled every `stepM` along heading up to `distanceM`. */
export function lookaheadCells(
  origin: LatLon,
  headingDegrees: number,
  distanceM: number,
  precision = 6,
  stepM = 250,
): string[] {
  const cells: string[] = [encodeGeohash(origin.lat, origin.lon, precision)];
  const steps = Math.max(1, Math.ceil(distanceM / stepM));
  for (let i = 1; i <= steps; i++) {
    const p = destinationPoint(origin, headingDegrees, (distanceM * i) / steps);
    const cell = encodeGeohash(p.lat, p.lon, precision);
    if (cells[cells.length - 1] !== cell) cells.push(cell);
  }
  return cells;
}

/** Room set for roaming: current cell plus two ahead cells at 1.5 km and 3.0 km. */
export function roamingRooms(origin: LatLon, headingDegrees: number): {
  current: string;
  ahead_1: string;
  ahead_2: string;
} {
  return {
    current: encodeGeohash(origin.lat, origin.lon, 6),
    ahead_1: encodeGeohash(
      destinationPoint(origin, headingDegrees, 1500).lat,
      destinationPoint(origin, headingDegrees, 1500).lon,
      6,
    ),
    ahead_2: encodeGeohash(
      destinationPoint(origin, headingDegrees, 3000).lat,
      destinationPoint(origin, headingDegrees, 3000).lon,
      6,
    ),
  };
}

/** Pack six geohash characters (30 bits) into an unsigned 32-bit integer. */
export function geohashToBits30(hash: string): number {
  const h = hash.toLowerCase().slice(0, 6).padEnd(6, '0');
  let bits = 0;
  for (let i = 0; i < 6; i++) {
    const value = BASE32_INDEX[h[i]];
    if (value === undefined) return 0;
    bits = (bits << 5) | value;
  }
  return bits >>> 0;
}

/** Unpack 30 bits into six geohash characters. */
export function bits30ToGeohash(bits: number): string {
  let out = '';
  for (let i = 5; i >= 0; i--) out += BASE32[(bits >>> (i * 5)) & 31];
  return out;
}

/** Approximate cell dimensions in metres (width × height). */
export function geohashCellSize(hash: string): { widthM: number; heightM: number } {
  const box = geohashBbox(hash);
  const midLat = (box.latMin + box.latMax) / 2;
  const widthM = haversineM(
    { lat: midLat, lon: box.lonMin },
    { lat: midLat, lon: box.lonMax },
  );
  const heightM = haversineM(
    { lat: box.latMin, lon: (box.lonMin + box.lonMax) / 2 },
    { lat: box.latMax, lon: (box.lonMin + box.lonMax) / 2 },
  );
  return { widthM, heightM };
}

/** Time in seconds until crossing the current cell's boundary along a heading. */
export function secondsToCellExit(
  origin: LatLon,
  heading: number,
  speedMps: number,
  stepM = 50,
): number {
  if (speedMps < 0.5) return Number.POSITIVE_INFINITY;
  const current = encodeGeohash(origin.lat, origin.lon, 6);
  for (let d = stepM; d <= 6000; d += stepM) {
    const p = destinationPoint(origin, heading, d);
    if (encodeGeohash(p.lat, p.lon, 6) !== current) return d / speedMps;
  }
  return Number.POSITIVE_INFINITY;
}
