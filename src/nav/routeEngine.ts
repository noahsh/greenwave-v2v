/**
 * Navigation route engine: OSRM v1 parsing, offline fallback routing, map matching and guidance.
 * Distances are metres, durations seconds, coordinates WGS84; route geometry is GeoJSON [lon, lat].
 */
import { EARTH_RADIUS_M, clampLat, haversineM, wrapLon } from '../core/geohash';
import type {
  NavPoint,
  NavRoute,
  NavigationPhase,
  RouteProgress,
  RouteStep,
} from './types';

const M_PER_DEG = (Math.PI * EARTH_RADIUS_M) / 180;
const FALLBACK_SPEED_MPS = 50 / 3.6;
const FALLBACK_DISTANCE_FACTOR = 1.25;
const ARRIVAL_RADIUS_M = 25;
/** Keep the just-reached maneuver as next while rounding/scaling puts us a few metres past it. */
const MANEUVER_PASSED_TOLERANCE_M = 10;
/** Announcement bands in metres, ordered far → near; the smallest matching band wins. */
const ANNOUNCE_BUCKETS = [600, 200, 50] as const;
const CARDINAL_DIRECTIONS = new Set([
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const nonNegativeOrNull = (value: unknown): number | null => {
  const parsed = finiteOrNull(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
};

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Parse a GeoJSON [lon, lat] pair, rejecting out-of-range coordinates. */
function parseLonLat(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const lon = finiteOrNull(value[0]);
  const lat = finiteOrNull(value[1]);
  if (lon === null || lat === null) return null;
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return null;
  return [lon, lat];
}

const copyPoint = (point: NavPoint): NavPoint => ({ lat: point.lat, lon: point.lon });

function assertPoint(point: NavPoint, role: string): void {
  if (
    !point ||
    !Number.isFinite(point.lat) ||
    !Number.isFinite(point.lon) ||
    point.lat < -90 ||
    point.lat > 90 ||
    point.lon < -180 ||
    point.lon > 180
  ) {
    throw new Error(`${role} must be a finite WGS84 coordinate`);
  }
}

/** Normalise maneuver tokens: lower-case and collapse spaces, dashes and underscores. */
function normalizeManeuver(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeManeuverType(value: string): string {
  const normalized = normalizeManeuver(value);
  return normalized === 'arrival' ? 'arrive' : normalized;
}

const cleanRoadName = (value: string): string => {
  const trimmed = value.trim();
  return trimmed === '-' ? '' : trimmed;
};

/** Sum of geodesic segment lengths for a GeoJSON [lon, lat] line. */
function polylineLengthM(geometry: readonly [number, number][]): number {
  let total = 0;
  for (let index = 1; index < geometry.length; index++) {
    const previous = geometry[index - 1];
    const current = geometry[index];
    total += haversineM(
      { lat: previous[1], lon: previous[0] },
      { lat: current[1], lon: current[0] },
    );
  }
  return total;
}

function firstPositive(values: readonly (number | null)[]): number {
  for (const value of values) {
    if (value !== null && value > 0) return value;
  }
  return 0;
}

/** Stable 32-bit FNV-1a hash used to key parsed routes by their geometry and totals. */
function hashString(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function polylineIdentifier(prefix: string, geometry: readonly [number, number][], distanceM: number, durationS: number): string {
  const first = geometry[0];
  const last = geometry[geometry.length - 1];
  const key = [
    geometry.length.toString(36),
    distanceM.toFixed(1),
    durationS.toFixed(1),
    first ? `${first[0].toFixed(6)},${first[1].toFixed(6)}` : 'none',
    last ? `${last[0].toFixed(6)},${last[1].toFixed(6)}` : 'none',
  ].join('|');
  return `${prefix}-${hashString(key)}`;
}

/** Keep only valid, consecutive-distinct [lon, lat] vertices. */
function normalizeGeometry(value: unknown): [number, number][] {
  if (!Array.isArray(value)) return [];
  const geometry: [number, number][] = [];
  for (const entry of value) {
    const coordinate = parseLonLat(entry);
    if (!coordinate) continue;
    const previous = geometry[geometry.length - 1];
    if (previous && previous[0] === coordinate[0] && previous[1] === coordinate[1]) continue;
    geometry.push(coordinate);
  }
  return geometry;
}

function sideWord(modifier: string): 'left' | 'right' | '' {
  if (modifier === 'left' || modifier === 'slight left' || modifier === 'sharp left') return 'left';
  if (modifier === 'right' || modifier === 'slight right' || modifier === 'sharp right') return 'right';
  return '';
}

function turnPhrase(modifier: string): string {
  switch (modifier) {
    case 'uturn':
      return 'Make a U-turn';
    case 'straight':
      return 'Continue straight';
    case 'slight left':
      return 'Turn slight left';
    case 'slight right':
      return 'Turn slight right';
    case 'sharp left':
      return 'Turn sharp left';
    case 'sharp right':
      return 'Turn sharp right';
    case 'left':
      return 'Turn left';
    case 'right':
      return 'Turn right';
    default:
      return 'Turn';
  }
}

const lowerFirst = (value: string): string =>
  value.length > 0 ? `${value.charAt(0).toLowerCase()}${value.slice(1)}` : value;

/**
 * Natural English driving instruction.
 * @param type OSRM maneuver type (e.g. `turn`, `roundabout`, `off ramp`, `arrive`).
 * @param modifier Optional OSRM modifier (`left`, `slight right`, `uturn`, `north`, …).
 * @param roadName Optional road being entered; omitted when empty/unknown.
 * @returns A short instruction without a trailing period.
 */
export function maneuverInstruction(type: string, modifier?: string, roadName?: string): string {
  const kind = normalizeManeuverType(type) || 'continue';
  const mod = normalizeManeuver(modifier ?? '');
  const road = cleanRoadName(roadName ?? '');
  const onto = (base: string): string => (road ? `${base} onto ${road}` : base);
  const side = sideWord(mod);

  switch (kind) {
    case 'depart': {
      const cardinal = CARDINAL_DIRECTIONS.has(mod) ? mod : '';
      if (cardinal) return road ? `Head ${cardinal} on ${road}` : `Head ${cardinal}`;
      return road ? `Head out on ${road}` : 'Start navigation';
    }
    case 'turn':
      return onto(turnPhrase(mod));
    case 'roundabout turn':
      return road
        ? `At the roundabout, ${lowerFirst(turnPhrase(mod))} onto ${road}`
        : `At the roundabout, ${lowerFirst(turnPhrase(mod))}`;
    case 'uturn':
      return onto('Make a U-turn');
    case 'roundabout':
    case 'rotary':
      return road ? `Enter the roundabout and continue onto ${road}` : 'Enter the roundabout';
    case 'exit roundabout':
    case 'exit rotary':
      return onto('Exit the roundabout');
    case 'merge':
      return road ? `Merge${side ? ` ${side}` : ''} onto ${road}` : `Merge${side ? ` ${side}` : ''}`;
    case 'on ramp': {
      const ramp = `Take the ramp${side ? ` on the ${side}` : ''}`;
      return onto(ramp);
    }
    case 'off ramp': {
      const exit = `Take the exit${side ? ` on the ${side}` : ''}`;
      return onto(exit);
    }
    case 'ramp':
      return onto('Take the ramp');
    case 'fork': {
      if (mod === 'straight') {
        return road ? `Continue straight at the fork toward ${road}` : 'Continue straight at the fork';
      }
      const keep = side ? `Keep ${side} at the fork` : 'Keep at the fork';
      return road ? `${keep} toward ${road}` : keep;
    }
    case 'end of road': {
      if (mod === 'straight') {
        return road ? `At the end of the road, continue straight on ${road}` : 'At the end of the road, continue straight';
      }
      if (mod) {
        return onto(`At the end of the road, ${lowerFirst(turnPhrase(mod))}`);
      }
      return road ? `Continue at the end of the road on ${road}` : 'Continue at the end of the road';
    }
    case 'continue': {
      let phrase = 'Continue';
      if (mod === 'straight') phrase = 'Continue straight';
      else if (mod === 'slight left') phrase = 'Continue slightly left';
      else if (mod === 'slight right') phrase = 'Continue slightly right';
      else if (mod === 'left' || mod === 'right' || mod === 'sharp left' || mod === 'sharp right') {
        phrase = `Continue ${mod}`;
      }
      return road ? `${phrase} on ${road}` : phrase;
    }
    case 'new name':
    case 'notification':
      return road ? `Continue on ${road}` : 'Continue';
    case 'arrive':
      return 'You have arrived at your destination';
    default:
      return road ? `Continue on ${road}` : 'Continue';
  }
}

/**
 * Human distance: metres below 1 km (`850 m`), one decimal until 100 km, whole km above.
 * @param metres Non-negative distance in metres.
 */
export function formatNavDistance(metres: number): string {
  if (!Number.isFinite(metres) || metres <= 0) return '0 m';
  if (metres < 995) {
    const rounded = Math.max(10, Math.round(metres / 10) * 10);
    return `${rounded} m`;
  }
  const km = metres / 1000;
  return `${km < 100 ? km.toFixed(1) : Math.round(km)} km`;
}

/**
 * Human duration: seconds below a minute, whole minutes below an hour, then `h mm min`.
 * @param seconds Non-negative duration in seconds.
 */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 min';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  const totalMinutes = Math.round(seconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours} h ${minutes.toString().padStart(2, '0')} min`;
}

const VOICE_ABBREVIATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bAve\b\.?/gi, 'Avenue'],
  [/\bBlvd\b\.?/gi, 'Boulevard'],
  [/\bRd\b\.?/gi, 'Road'],
  [/\bSt\b\.?/gi, 'Street'],
  [/\bDr\b\.?/gi, 'Drive'],
  [/\bLn\b\.?/gi, 'Lane'],
  [/\bCt\b\.?/gi, 'Court'],
  [/\bPl\b\.?/gi, 'Place'],
  [/\bCir\b\.?/gi, 'Circle'],
  [/\bSq\b\.?/gi, 'Square'],
  [/\bTer\b\.?/gi, 'Terrace'],
  [/\bHwy\b\.?/gi, 'Highway'],
  [/\bFwy\b\.?/gi, 'Freeway'],
  [/\bPkwy\b\.?/gi, 'Parkway'],
  [/\bExpy\b\.?/gi, 'Expressway'],
  [/\bRte\b\.?/gi, 'Route'],
];

/** Expand road abbreviations and return a speakable sentence for a step. */
export function routeVoiceInstruction(step: RouteStep): string {
  if (step.arrival) return 'You have arrived at your destination';
  const base =
    step.instruction.trim() ||
    maneuverInstruction(step.maneuver.type, step.maneuver.modifier, step.name);
  if (!base) return 'Continue';
  let spoken = base;
  for (const [pattern, replacement] of VOICE_ABBREVIATIONS) {
    spoken = spoken.replace(pattern, replacement);
  }
  return spoken.replace(/\s+/g, ' ').trim();
}

/**
 * Guidance de-duplication for the UI speech controller.
 * Returns true at most once per step for each 600 m, 200 m and 50 m band; the set stores
 * `${step.id || start:instruction}:${bucket}` keys. Bands fire on entry (e.g. 550 m → 600,
 * 190 m → 200, 40 m → 50). Pass the snapshot phase to mute guidance outside `navigating`;
 * clear the set when a new route is installed. Departure steps, non-finite distances and
 * zero-band distances never announce.
 */
export function shouldAnnounce(
  step: RouteStep | null | undefined,
  distanceToNextM: number,
  announcedSet: Set<string>,
  phase?: NavigationPhase,
): { announce: boolean; distanceBucket: number } {
  if (!step) return { announce: false, distanceBucket: 0 };
  if (phase !== undefined && phase !== 'navigating') return { announce: false, distanceBucket: 0 };
  if (normalizeManeuverType(step.maneuver.type) === 'depart') {
    return { announce: false, distanceBucket: 0 };
  }
  if (!Number.isFinite(distanceToNextM) || distanceToNextM < 0) {
    return { announce: false, distanceBucket: 0 };
  }
  let bucket = 0;
  for (const candidate of ANNOUNCE_BUCKETS) {
    if (distanceToNextM <= candidate) bucket = candidate;
  }
  if (bucket === 0) return { announce: false, distanceBucket: 0 };
  const stepKey = step.id || `${Math.round(step.startDistanceM)}:${step.instruction}`;
  const key = `${stepKey}:${bucket}`;
  if (announcedSet.has(key)) return { announce: false, distanceBucket: bucket };
  announcedSet.add(key);
  return { announce: true, distanceBucket: bucket };
}

/** Parse an OSRM v1 `route` response (`routes[0]`) into a NavRoute; throws on unusable geometry. */
export function parseOsrmRoute(raw: unknown, origin: NavPoint, destination: NavPoint): NavRoute {
  assertPoint(origin, 'origin');
  assertPoint(destination, 'destination');
  if (!isRecord(raw)) throw new Error('OSRM response is not an object');
  if (!Array.isArray(raw.routes) || raw.routes.length === 0) {
    throw new Error('OSRM response has no routes');
  }
  const firstRoute = raw.routes[0];
  if (!isRecord(firstRoute)) throw new Error('OSRM response route is malformed');

  const geometryRecord = isRecord(firstRoute.geometry) ? firstRoute.geometry : null;
  const geometry = normalizeGeometry(geometryRecord ? geometryRecord.coordinates : undefined);
  if (geometry.length < 2) {
    throw new Error('OSRM response has no usable geometry (at least two points required)');
  }

  const legs = Array.isArray(firstRoute.legs) ? firstRoute.legs : [];
  const leg = isRecord(legs[0]) ? legs[0] : null;
  const rawSteps: unknown[] = leg && Array.isArray(leg.steps) ? leg.steps : [];
  const geometryLengthM = polylineLengthM(geometry);
  const distanceM = firstPositive([
    nonNegativeOrNull(firstRoute.distance),
    leg ? nonNegativeOrNull(leg.distance) : null,
    geometryLengthM,
  ]);
  const durationS = firstPositive([
    nonNegativeOrNull(firstRoute.duration),
    leg ? nonNegativeOrNull(leg.duration) : null,
    distanceM / FALLBACK_SPEED_MPS,
  ]);

  const routeId = polylineIdentifier('osrm', geometry, distanceM, durationS);
  const steps: RouteStep[] = [];
  let cumulative = 0;
  let previousLocation = copyPoint(origin);

  for (let index = 0; index < rawSteps.length; index++) {
    const entry: unknown = rawSteps[index];
    const rawStep = isRecord(entry) ? entry : {};
    const maneuverRecord = isRecord(rawStep.maneuver) ? rawStep.maneuver : {};
    const isLast = index === rawSteps.length - 1;
    const rawType = textOf(maneuverRecord.type) || (index === 0 ? 'depart' : 'continue');
    const maneuverType = normalizeManeuverType(rawType) || 'continue';
    const modifier = normalizeManeuver(textOf(maneuverRecord.modifier)) || undefined;
    const name = cleanRoadName(textOf(rawStep.name));
    const coordinate = parseLonLat(maneuverRecord.location);
    const fallbackLocation = index === 0 ? origin : isLast ? destination : previousLocation;
    const location: NavPoint = coordinate
      ? { lat: coordinate[1], lon: coordinate[0] }
      : copyPoint(fallbackLocation);
    const stepDistance = nonNegativeOrNull(rawStep.distance) ?? 0;
    const stepDuration =
      nonNegativeOrNull(rawStep.duration) ??
      (stepDistance > 0 ? stepDistance / FALLBACK_SPEED_MPS : 0);
    const arrival = isLast && maneuverType === 'arrive';

    steps.push({
      id: `${routeId}-step-${index}`,
      instruction: maneuverInstruction(maneuverType, modifier, name),
      name,
      distanceM: stepDistance,
      durationS: stepDuration,
      maneuver: modifier ? { type: maneuverType, modifier } : { type: maneuverType },
      location,
      startDistanceM: cumulative,
      arrival,
    });
    cumulative += stepDistance;
    previousLocation = location;
  }

  if (steps.length === 0) {
    steps.push({
      id: `${routeId}-step-0`,
      instruction: maneuverInstruction('depart'),
      name: '',
      distanceM: distanceM,
      durationS: durationS,
      maneuver: { type: 'depart' },
      location: copyPoint(origin),
      startDistanceM: 0,
      arrival: false,
    });
  }

  const lastStep = steps[steps.length - 1];
  if (!lastStep || !lastStep.arrival) {
    const lastEnd = lastStep ? lastStep.startDistanceM + lastStep.distanceM : 0;
    steps.push({
      id: `${routeId}-step-${steps.length}`,
      instruction: maneuverInstruction('arrive'),
      name: '',
      distanceM: 0,
      durationS: 0,
      maneuver: { type: 'arrive' },
      location: copyPoint(destination),
      startDistanceM: Math.max(distanceM, lastEnd),
      arrival: true,
    });
  }

  return {
    id: routeId,
    createdAt: Date.now(),
    origin: copyPoint(origin),
    destination: copyPoint(destination),
    distanceM,
    durationS,
    geometry,
    steps,
    source: 'osrm',
    summary: `${formatNavDistance(distanceM)} · ${formatDuration(durationS)}`,
  };
}

/** Straight-line offline route (geodesic ×1.25, 50 km/h) with departure and arrival steps. */
export function fallbackRoute(origin: NavPoint, destination: NavPoint): NavRoute {
  assertPoint(origin, 'origin');
  assertPoint(destination, 'destination');
  const distanceM = haversineM(origin, destination) * FALLBACK_DISTANCE_FACTOR;
  const durationS = distanceM / FALLBACK_SPEED_MPS;
  const geometry: [number, number][] = [
    [origin.lon, origin.lat],
    [destination.lon, destination.lat],
  ];
  const routeId = polylineIdentifier('fallback', geometry, distanceM, durationS);
  const steps: RouteStep[] = [
    {
      id: `${routeId}-step-0`,
      instruction: maneuverInstruction('depart'),
      name: '',
      distanceM,
      durationS,
      maneuver: { type: 'depart' },
      location: copyPoint(origin),
      startDistanceM: 0,
      arrival: false,
    },
    {
      id: `${routeId}-step-1`,
      instruction: maneuverInstruction('arrive'),
      name: '',
      distanceM: 0,
      durationS: 0,
      maneuver: { type: 'arrive' },
      location: copyPoint(destination),
      startDistanceM: distanceM,
      arrival: true,
    },
  ];
  return {
    id: routeId,
    createdAt: Date.now(),
    origin: copyPoint(origin),
    destination: copyPoint(destination),
    distanceM,
    durationS,
    geometry,
    steps,
    source: 'fallback',
    summary: `${formatNavDistance(distanceM)} · ${formatDuration(durationS)}`,
  };
}

interface ProjectionCache {
  source: NavRoute['geometry'];
  sourceLength: number;
  count: number;
  lon0: number;
  lat0: number;
  cosLat: number;
  xs: Float64Array;
  ys: Float64Array;
  alongs: Float64Array;
  totalM: number;
}

const projectionCache = new WeakMap<NavRoute, ProjectionCache>();

function safePoint(point: NavPoint | undefined): NavPoint {
  if (point && Number.isFinite(point.lat) && Number.isFinite(point.lon)) {
    return { lat: clampLat(point.lat), lon: wrapLon(point.lon) };
  }
  return { lat: 0, lon: 0 };
}

/** Build (or reuse) a local equirectangular projection of the route geometry, anchored at its first vertex. */
function getProjectionCache(route: NavRoute): ProjectionCache {
  const cached = projectionCache.get(route);
  if (cached && cached.source === route.geometry && cached.sourceLength === route.geometry.length) {
    return cached;
  }
  const points: NavPoint[] = [];
  for (const coordinate of route.geometry) {
    if (!Array.isArray(coordinate) || coordinate.length < 2) continue;
    const lon = finiteOrNull(coordinate[0]);
    const lat = finiteOrNull(coordinate[1]);
    if (lon === null || lat === null) continue;
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) continue;
    const previous = points[points.length - 1];
    if (previous && previous.lon === lon && previous.lat === lat) continue;
    points.push({ lat, lon });
  }
  const fallback = safePoint(route.origin);
  const first = points[0];
  const lon0 = first ? first.lon : fallback.lon;
  const lat0 = first ? first.lat : fallback.lat;
  const cosLat = Math.max(1e-6, Math.cos((lat0 * Math.PI) / 180));
  const count = points.length;
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const alongs = new Float64Array(count);
  for (let index = 0; index < count; index++) {
    const point = points[index];
    xs[index] = wrapLon(point.lon - lon0) * M_PER_DEG * cosLat;
    ys[index] = (point.lat - lat0) * M_PER_DEG;
    if (index > 0) {
      const dx = xs[index] - xs[index - 1];
      const dy = ys[index] - ys[index - 1];
      alongs[index] = alongs[index - 1] + Math.hypot(dx, dy);
    }
  }
  const built: ProjectionCache = {
    source: route.geometry,
    sourceLength: route.geometry.length,
    count,
    lon0,
    lat0,
    cosLat,
    xs,
    ys,
    alongs,
    totalM: count > 0 ? alongs[count - 1] : 0,
  };
  projectionCache.set(route, built);
  return built;
}

/** Pick the next non-departure maneuver at or ahead of `routeAlongM`; arrival is a valid result. */
function selectNextStep(steps: readonly RouteStep[], routeAlongM: number): RouteStep | null {
  let candidate: RouteStep | null = null;
  let candidateStart = Number.POSITIVE_INFINITY;
  for (const step of steps) {
    if (normalizeManeuverType(step.maneuver.type) === 'depart') continue;
    const start = step.startDistanceM;
    if (!Number.isFinite(start)) continue;
    if (start + MANEUVER_PASSED_TOLERANCE_M < routeAlongM) continue;
    if (start < candidateStart) {
      candidate = step;
      candidateStart = start;
    }
  }
  if (candidate) return candidate;
  for (const step of steps) {
    if (step.arrival) return step;
  }
  return null;
}

/**
 * Snap a GPS point onto the nearest route segment with a local equirectangular projection.
 * Returns geometric `alongM`, perpendicular `offRouteM`, proportional `remainingM/S`, the next
 * maneuver and an ETA; `arrived` is true below 25 m remaining.
 */
export function projectOnRoute(point: NavPoint, route: NavRoute): RouteProgress {
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lon)) {
    throw new Error('projectOnRoute requires a finite NavPoint');
  }
  const cache = getProjectionCache(route);
  const pLat = clampLat(point.lat);
  const pLon = wrapLon(point.lon);
  const px = wrapLon(pLon - cache.lon0) * M_PER_DEG * cache.cosLat;
  const py = (pLat - cache.lat0) * M_PER_DEG;

  let bestDistance2 = Number.POSITIVE_INFINITY;
  let bestX = 0;
  let bestY = 0;
  let bestAlong = 0;

  for (let index = 0; index < cache.count - 1; index++) {
    const x0 = cache.xs[index];
    const y0 = cache.ys[index];
    const dx = cache.xs[index + 1] - x0;
    const dy = cache.ys[index + 1] - y0;
    const length2 = dx * dx + dy * dy;
    if (length2 <= Number.EPSILON) {
      const distance2 = (px - x0) ** 2 + (py - y0) ** 2;
      if (distance2 < bestDistance2) {
        bestDistance2 = distance2;
        bestX = x0;
        bestY = y0;
        bestAlong = cache.alongs[index];
      }
      continue;
    }
    const t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / length2));
    const projX = x0 + t * dx;
    const projY = y0 + t * dy;
    const distance2 = (px - projX) ** 2 + (py - projY) ** 2;
    if (distance2 < bestDistance2) {
      bestDistance2 = distance2;
      bestX = projX;
      bestY = projY;
      bestAlong = cache.alongs[index] + t * Math.sqrt(length2);
    }
  }

  if (cache.count > 0 && !Number.isFinite(bestDistance2)) {
    bestX = cache.xs[0];
    bestY = cache.ys[0];
    bestAlong = 0;
    bestDistance2 = (px - bestX) ** 2 + (py - bestY) ** 2;
  }

  const snapped: NavPoint =
    cache.count === 0
      ? safePoint(route.origin)
      : {
          lat: clampLat(cache.lat0 + bestY / M_PER_DEG),
          lon: wrapLon(cache.lon0 + bestX / (M_PER_DEG * cache.cosLat)),
        };
  const offRouteM =
    cache.count === 0
      ? haversineM({ lat: pLat, lon: pLon }, snapped)
      : Math.sqrt(Math.max(0, bestDistance2));

  const nominalDistanceM =
    Number.isFinite(route.distanceM) && route.distanceM > 0 ? route.distanceM : cache.totalM;
  const nominalDurationS =
    Number.isFinite(route.durationS) && route.durationS > 0
      ? route.durationS
      : nominalDistanceM / FALLBACK_SPEED_MPS;
  const progress =
    cache.totalM > 0
      ? Math.max(0, Math.min(1, bestAlong / cache.totalM))
      : nominalDistanceM > 0
        ? 0
        : 1;
  const remainingM = Math.max(0, nominalDistanceM * (1 - progress));
  const remainingS = nominalDistanceM > 0 ? nominalDurationS * (remainingM / nominalDistanceM) : 0;
  const routeAlongM = progress * nominalDistanceM;
  const nextStep = selectNextStep(route.steps, routeAlongM);
  const rawDistanceToNext = nextStep ? nextStep.startDistanceM - routeAlongM : 0;
  const distanceToNextM = Number.isFinite(rawDistanceToNext)
    ? Math.max(0, rawDistanceToNext)
    : 0;

  return {
    snapped,
    alongM: bestAlong,
    offRouteM,
    remainingM,
    remainingS,
    nextStep,
    distanceToNextM,
    progress,
    etaAt: Date.now() + remainingS * 1000,
    arrived: remainingM < ARRIVAL_RADIUS_M,
  };
}
