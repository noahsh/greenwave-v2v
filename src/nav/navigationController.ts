/**
 * Navigation orchestration for Live Drive.
 *
 * Owns destination search, real OSRM road routing (with an honest geodesic
 * fallback), route progress, speed-limit lookup, turn-by-turn speech and the
 * "where did I park" memory. Coordinates are WGS84; distances are metres and
 * speeds are metres per second internally.
 */
import { bearingDeg, encodeGeohash, haversineM } from '../core/geohash';
import { searchPlaces } from './geocoder';
import {
  fallbackRoute,
  parseOsrmRoute,
  projectOnRoute,
} from './routeEngine';
import { lookupSpeedLimit } from './speedLimit';
import type {
  GeocodeResult,
  NavAheadHazard,
  NavPoint,
  NavRoute,
  NavRouteOption,
  NavigationHazardInput,
  NavigationPhase,
  NavigationSnapshot,
  RouteProgress,
} from './types';

const OSRM_ENDPOINT =
  import.meta.env?.VITE_OSRM_URL?.trim().replace(/\/$/, '') ||
  'https://router.project-osrm.org/route/v1/driving';
const RECENT_KEY = 'greenwave:nav-recent';
const PARKED_KEY = 'greenwave:parked';
const ROUTE_HAZARD_RADIUS_M = 160;
const MAX_ROUTE_OPTIONS = 3;
const MAX_RECENT = 6;
const LIMIT_REFRESH_MS = 45_000;

type ConfirmedHazard = NavigationHazardInput;

interface ProjectedHazard {
  hazard: ConfirmedHazard;
  alongM: number;
  offRouteM: number;
}

interface ParkedRecord {
  lat: number;
  lon: number;
  label: string;
  at: number;
}

interface RouteRaw {
  routes?: unknown[];
}

/** Hazard severity sum → 0..100 route risk score. */
const scoreHazards = (projected: ProjectedHazard[]): number =>
  Math.min(100, Math.round(projected.reduce((sum, item) => sum + item.hazard.severity, 0) / 4));

const emptySnapshot = (): NavigationSnapshot => ({
  phase: 'idle',
  query: '',
  results: [],
  destination: null,
  route: null,
  progress: null,
  error: null,
  notice: null,
  searching: false,
  routing: false,
  voiceEnabled: false,
  voiceSupported: false,
  mapNorthUp: false,
  lastVoicePrompt: null,
  speedLimitKmh: null,
  speedLimitSource: null,
  speedLimitRoad: null,
  overspeed: false,
  parkedAt: null,
  parkedAtLabel: null,
  parkedDistanceM: null,
  parkedBearingDeg: null,
  position: null,
  locating: false,
  speedMps: 0,
  headingDeg: 0,
  routeOptions: [],
  selectedRouteIndex: 0,
  routeHazards: [],
  hazardsAhead: [],
  recent: [],
  nextInstruction: null,
});

const voiceAvailable = (): boolean =>
  typeof window !== 'undefined' &&
  'speechSynthesis' in window &&
  typeof SpeechSynthesisUtterance !== 'undefined';

const readJson = <T>(key: string): T | null => {  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
};

const writeJson = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
};

const isFinitePoint = (value: unknown): value is { lat: number; lon: number } => {
  if (!value || typeof value !== 'object') return false;
  const point = value as { lat?: unknown; lon?: unknown };
  return (
    typeof point.lat === 'number' &&
    typeof point.lon === 'number' &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lon)
  );
};

const clockLabel = (at: number): string =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

const hazardTypeLabel = (type: string): string => {
  switch (type) {
    case 'pothole':
      return 'Pothole confirmed';
    case 'hydroplane':
      return 'Hydroplaning risk';
    case 'brake':
      return 'Hard braking ahead';
    case 'convoy':
      return 'Convoy vehicle';
    default:
      return 'Road hazard confirmed';
  }
};

export class NavigationController {
  private state: NavigationSnapshot = emptySnapshot();
  private hazards: ConfirmedHazard[] = [];
  private projected = new Map<string, ProjectedHazard[]>();
  private searchAbort: AbortController | null = null;
  private planAbort: AbortController | null = null;
  private announcedSteps = new Set<string>();
  private announcedHazards = new Set<string>();
  private arrivalAnnounced = false;
  private lastProgressAt = 0;
  private lastEmitAt = 0;
  private lastPositionAt = 0;
  private lastLimitCell = '';
  private lastLimitAt = 0;
  private overspeedSince = 0;
  private lastOverspeedVoice = 0;
  private lastHazardVoiceAt = 0;
  private offRouteSince = 0;
  private lastRerouteAt = 0;
  private rerouting = false;

  constructor(private readonly onUpdate: () => void) {
    const supported = voiceAvailable();
    this.state = {
      ...emptySnapshot(),
      voiceSupported: supported,
      voiceEnabled: supported,
    };
    this.restoreLocal();
  }

  get snapshot(): NavigationSnapshot {
    return this.state;
  }

  /** Current position, if a fix has ever landed. Used by the runtime and map. */
  get position(): NavPoint | null {
    return this.state.position;
  }

  // ------------------------------------------------------------- local memory

  private restoreLocal(): void {
    const recent = readJson<unknown>(RECENT_KEY);
    if (Array.isArray(recent)) {
      this.state = {
        ...this.state,
        recent: recent.filter((item): item is GeocodeResult => {
          if (!item || typeof item !== 'object') return false;
          const result = item as Partial<GeocodeResult>;
          return (
            typeof result.id === 'string' &&
            typeof result.label === 'string' &&
            typeof result.name === 'string' &&
            typeof result.lat === 'number' &&
            typeof result.lon === 'number'
          );
        }).slice(0, MAX_RECENT),
      };
    }
    const parked = readJson<ParkedRecord>(PARKED_KEY);
    if (parked && isFinitePoint(parked)) {
      const at = typeof parked.at === 'number' ? parked.at : Date.now();
      this.state = {
        ...this.state,
        parkedAt: { lat: parked.lat, lon: parked.lon },
        parkedAtLabel:
          typeof parked.label === 'string' && parked.label.length > 0
            ? parked.label
            : `Parked · ${clockLabel(at)}`,
      };
    }
  }

  /** Persist the car's last position when Drive ends; the walk-back card uses it. */
  setParked(point: NavPoint, label?: string): void {
    const at = Date.now();
    const resolved = label ?? `Parked · ${clockLabel(at)}`;
    this.state = {
      ...this.state,
      parkedAt: { lat: point.lat, lon: point.lon },
      parkedAtLabel: resolved,
    };
    writeJson(PARKED_KEY, { ...point, label: resolved, at });
    this.refreshParkedDistance();
    this.emit(true);
  }

  clearParked(): void {
    try {
      localStorage.removeItem(PARKED_KEY);
    } catch {
      /* private mode */
    }
    this.state = {
      ...this.state,
      parkedAt: null,
      parkedAtLabel: null,
      parkedDistanceM: null,
      parkedBearingDeg: null,
    };
    this.emit(true);
  }

  private refreshParkedDistance(): void {
    const { parkedAt, position } = this.state;
    if (!parkedAt || !position) {
      if (this.state.parkedDistanceM !== null) {
        this.state = { ...this.state, parkedDistanceM: null, parkedBearingDeg: null };
      }
      return;
    }
    this.state = {
      ...this.state,
      parkedDistanceM: Math.round(haversineM(position, parkedAt)),
      parkedBearingDeg: bearingDeg(position, parkedAt),
    };
  }

  // -------------------------------------------------------------------- search

  async search(query: string): Promise<void> {
    const trimmed = query.trim();
    this.searchAbort?.abort();
    if (trimmed.length < 2) {
      this.state = {
        ...this.state,
        query,
        results: [],
        searching: false,
        error: null,
      };
      this.emit(true);
      return;
    }
    const controller = new AbortController();
    this.searchAbort = controller;
    this.state = {
      ...this.state,
      query,
      searching: true,
      error: null,
      phase: this.state.route ? this.state.phase : 'searching',
    };
    this.emit(true);
    try {
      const results = await searchPlaces(trimmed, this.state.position ?? undefined, controller.signal);
      if (controller.signal.aborted || this.state.query.trim() !== trimmed) return;
      this.state = {
        ...this.state,
        results,
        searching: false,
        error: results.length === 0 ? `No places found for “${trimmed}”` : null,
        phase: this.state.route ? this.state.phase : 'idle',
      };
      this.emit(true);
    } catch (error) {
      if (controller.signal.aborted) return;
      this.state = {
        ...this.state,
        searching: false,
        results: [],
        error: error instanceof Error ? error.message : 'Place search failed',
        phase: this.state.route ? this.state.phase : 'idle',
      };
      this.emit(true);
    }
  }

  clearSearch(): void {
    this.searchAbort?.abort();
    this.state = {
      ...this.state,
      query: '',
      results: [],
      searching: false,
    };
    this.emit(true);
  }

  /** Choose a geocoder result and immediately plan a road route to it. */
  async chooseDestination(result: GeocodeResult): Promise<boolean> {
    this.addRecent(result);
    this.state = {
      ...this.state,
      destination: result,
      query: result.label,
      results: [],
      searching: false,
      error: null,
      notice: null,
    };
    this.emit(true);
    return this.planRoute(result);
  }

  /** Route to the remembered parked car. */
  async routeToParked(): Promise<boolean> {
    const { parkedAt, parkedAtLabel } = this.state;
    if (!parkedAt) return false;
    const destination: GeocodeResult = {
      id: `parked:${parkedAt.lat.toFixed(5)},${parkedAt.lon.toFixed(5)}`,
      name: parkedAtLabel ?? 'Parked car',
      label: parkedAtLabel ?? 'Where I parked',
      lat: parkedAt.lat,
      lon: parkedAt.lon,
      kind: 'parked',
    };
    return this.chooseDestination(destination);
  }

  private addRecent(result: GeocodeResult): void {
    const recent = [result, ...this.state.recent.filter((item) => item.id !== result.id)].slice(
      0,
      MAX_RECENT,
    );
    this.state = { ...this.state, recent };
    writeJson(RECENT_KEY, recent);
  }

  // -------------------------------------------------------------- geolocation

  /** Ask the browser for one precise fix; safe to call from a user tap. */
  async locate(): Promise<NavPoint | null> {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      this.state = {
        ...this.state,
        locating: false,
        error: 'This browser does not expose geolocation.',
      };
      this.emit(true);
      return null;
    }
    this.state = { ...this.state, locating: true, error: null };
    this.emit(true);
    return new Promise<NavPoint | null>((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          const point = { lat: position.coords.latitude, lon: position.coords.longitude };
          this.applyPosition(
            point,
            Number.isFinite(position.coords.heading) ? position.coords.heading ?? 0 : this.state.headingDeg,
            Number.isFinite(position.coords.speed) ? position.coords.speed ?? 0 : 0,
          );
          this.state = { ...this.state, locating: false, error: null };
          this.emit(true);
          resolve(point);
        },
        (error) => {
          this.state = {
            ...this.state,
            locating: false,
            error:
              error.code === error.PERMISSION_DENIED
                ? 'Location permission is required to route from where you are.'
                : error.message || 'Could not acquire a GPS fix.',
          };
          this.emit(true);
          resolve(null);
        },
        { enableHighAccuracy: true, maximumAge: 5_000, timeout: 12_000 },
      );
    });
  }

  // ------------------------------------------------------------------- routing

  async planRoute(destination: GeocodeResult, originOverride?: NavPoint): Promise<boolean> {
    const origin = originOverride ?? this.state.position ?? (await this.locate());
    if (!origin) {
      this.state = {
        ...this.state,
        phase: 'idle',
        routing: false,
        error: this.state.error ?? 'A GPS fix is needed before routing.',
      };
      this.emit(true);
      return false;
    }
    this.planAbort?.abort();
    const controller = new AbortController();
    this.planAbort = controller;
    this.state = {
      ...this.state,
      phase: 'routing',
      routing: true,
      error: null,
      notice: null,
      destination,
      progress: null,
    };
    this.emit(true);

    const routes: NavRoute[] = [];
    const raw = await this.fetchOsrm(origin, destination, controller.signal);
    if (!controller.signal.aborted && raw) {
      const rawRoutes = Array.isArray(raw.routes) ? raw.routes : [];
      for (const rawRoute of rawRoutes.slice(0, MAX_ROUTE_OPTIONS)) {
        try {
          const route = parseOsrmRoute({ routes: [rawRoute] }, origin, destination);
          const key = `${Math.round(route.distanceM)}:${route.geometry.length}`;
          if (!routes.some((item) => `${Math.round(item.distanceM)}:${item.geometry.length}` === key)) {
            routes.push(route);
          }
        } catch {
          /* keep trying the remaining alternatives */
        }
      }
    }
    if (controller.signal.aborted) return false;

    let notice: string | null = null;
    if (routes.length === 0) {
      routes.push(fallbackRoute(origin, destination));
      notice = 'Road routing unavailable · straight-line fallback. Reconnect for turn-by-turn roads.';
    } else if (routes.length > 1) {
      notice = `${routes.length} road options scored against live P2P hazards.`;
    } else if (routes[0].source === 'fallback') {
      notice = 'Straight-line fallback · no road geometry available.';
    }

    const options = this.buildOptions(routes);
    const selectedIndex = Math.max(
      0,
      options.findIndex((option) => option.recommended),
    );
    const selected = options[selectedIndex]?.route ?? routes[0];
    const progress = projectOnRoute(origin, selected);
    this.announcedSteps.clear();
    this.announcedHazards.clear();
    this.arrivalAnnounced = false;
    this.state = {
      ...this.state,
      phase: 'preview',
      routing: false,
      error: null,
      notice,
      route: selected,
      progress,
      routeOptions: options,
      selectedRouteIndex: selectedIndex,
      nextInstruction: progress.nextStep?.instruction ?? null,
    };
    this.refreshRouteContext(progress);
    this.emit(true);
    return true;
  }

  private async fetchOsrm(
    origin: NavPoint,
    destination: GeocodeResult,
    signal: AbortSignal,
  ): Promise<RouteRaw | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9_000);
    const abort = (): void => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const url =
      `${OSRM_ENDPOINT}/${origin.lon.toFixed(6)},${origin.lat.toFixed(6)};` +
      `${destination.lon.toFixed(6)},${destination.lat.toFixed(6)}` +
      '?overview=full&geometries=geojson&steps=true&alternatives=2';
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return null;
      const raw = (await response.json()) as RouteRaw;
      return raw && Array.isArray(raw.routes) ? raw : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  selectRoute(index: number): void {
    const option = this.state.routeOptions[index];
    if (!option) return;
    const progress = this.state.position ? projectOnRoute(this.state.position, option.route) : null;
    this.announcedSteps.clear();
    this.announcedHazards.clear();
    this.arrivalAnnounced = false;
    this.state = {
      ...this.state,
      selectedRouteIndex: index,
      route: option.route,
      progress,
      phase: this.state.phase === 'idle' ? 'preview' : this.state.phase,
      nextInstruction: progress?.nextStep?.instruction ?? null,
    };
    this.refreshRouteContext(progress);
    this.emit(true);
  }

  startNavigation(silent = false): boolean {
    const route = this.state.route;
    if (!route) {
      this.state = {
        ...this.state,
        error: 'Choose a destination before starting navigation.',
      };
      this.emit(true);
      return false;
    }
    this.announcedSteps.clear();
    this.announcedHazards.clear();
    this.arrivalAnnounced = false;
    this.state = {
      ...this.state,
      phase: 'navigating',
      error: null,
    };
    if (!silent) {
      this.speak(
        `Navigation started. ${(route.distanceM / 1000).toFixed(1)} kilometres, about ${Math.max(
          1,
          Math.round(route.durationS / 60),
        )} minutes.`,
      );
    }
    this.emit(true);
    return true;
  }

  stopNavigation(): void {
    if (!this.state.route) return;
    this.planAbort?.abort();
    this.rerouting = false;
    this.state = {
      ...this.state,
      phase: 'preview',
      routing: false,
    };
    this.cancelSpeech();
    this.emit(true);
  }

  clearDestination(): void {
    this.planAbort?.abort();
    this.rerouting = false;
    this.cancelSpeech();
    this.announcedSteps.clear();
    this.announcedHazards.clear();
    this.arrivalAnnounced = false;
    this.state = {
      ...this.state,
      phase: 'idle',
      destination: null,
      route: null,
      progress: null,
      routeOptions: [],
      selectedRouteIndex: 0,
      routeHazards: [],
      hazardsAhead: [],
      nextInstruction: null,
      query: '',
      results: [],
      notice: null,
      error: null,
      routing: false,
      searching: false,
      locating: false,
    };
    this.projected.clear();
    this.emit(true);
  }

  // --------------------------------------------------------------- live motion

  /** Feed every accepted GPS fix; route progress never requires a second watch. */
  updatePosition(point: NavPoint, headingDeg: number, speedMps: number): void {
    const now = Date.now();
    const previous = this.state.position;
    const moved = previous ? haversineM(previous, point) : Number.POSITIVE_INFINITY;
    this.lastPositionAt = now;
    this.state = {
      ...this.state,
      position: point,
      headingDeg,
      speedMps,
    };
    this.refreshParkedDistance();
    void this.refreshSpeedLimit(point);

    if (!this.state.route) {
      if (moved > 25) this.maybeEmit(now);
      return;
    }
    if (
      moved < 2.5 &&
      now - this.lastProgressAt < 900 &&
      this.state.phase !== 'navigating'
    ) {
      return;
    }
    this.lastProgressAt = now;
    const progress = projectOnRoute(point, this.state.route);
    const overspeed = this.isOverspeed(speedMps);
    this.state = {
      ...this.state,
      progress,
      overspeed,
      nextInstruction: progress.nextStep?.instruction ?? null,
    };
    this.refreshAhead(progress);
    if (this.state.phase === 'navigating') {
      this.announceStep(progress);
      this.announceHazards(now);
      this.checkOverspeed(now);
      if (progress.arrived && !this.arrivalAnnounced) {
        this.arrivalAnnounced = true;
        this.state = { ...this.state, phase: 'arrived' };
        this.speak('You have arrived at your destination.');
      } else if (!progress.arrived) {
        this.maybeReroute(progress, point, now);
      }
    }
    this.maybeEmit(now);
  }

  private applyPosition(point: NavPoint, headingDeg: number, speedMps: number): void {
    this.state = {
      ...this.state,
      position: point,
      headingDeg,
      speedMps,
    };
    this.refreshParkedDistance();
    if (this.state.route) {
      const progress = projectOnRoute(point, this.state.route);
      this.state = {
        ...this.state,
        progress,
        nextInstruction: progress.nextStep?.instruction ?? null,
      };
      this.refreshAhead(progress);
    }
    void this.refreshSpeedLimit(point);
  }

  /** Auto-reroute after a sustained off-route deviation, never on a single bad fix. */
  private maybeReroute(progress: RouteProgress, point: NavPoint, now: number): void {
    if (this.rerouting || !this.state.destination) return;
    if (progress.offRouteM < 55) {
      this.offRouteSince = 0;
      return;
    }
    if (this.offRouteSince === 0) {
      this.offRouteSince = now;
      return;
    }
    if (now - this.offRouteSince < 5_000 || now - this.lastRerouteAt < 15_000) return;
    const destination = this.state.destination;
    this.rerouting = true;
    this.lastRerouteAt = now;
    this.offRouteSince = 0;
    this.speak('Off route. Recalculating.');
    this.state = {
      ...this.state,
      phase: 'routing',
      routing: true,
      notice: 'Off route · recalculating from your position…',
      error: null,
    };
    this.emit(true);
    void this.planRoute(destination, point).then((ok) => {
      if (!this.rerouting) return;
      this.rerouting = false;
      if (!ok) {
        this.state = {
          ...this.state,
          phase: 'navigating',
          routing: false,
          notice: 'Off route · keep following the road or choose a new destination.',
        };
        this.emit(true);
        return;
      }
      this.startNavigation(true);
      this.state = {
        ...this.state,
        notice: 'Route recalculated from your current position.',
      };
      this.emit(true);
    });
  }

  // ------------------------------------------------------- hazards & risk model

  /** Replace the mesh's confirmed-hazard set; rescoring happens immediately. */
  setHazards(hazards: NavigationHazardInput[]): void {
    const seen = new Set<string>();
    const deduped: ConfirmedHazard[] = [];
    for (const hazard of hazards) {
      const key = `${hazard.type}:${hazard.lat.toFixed(4)}:${hazard.lon.toFixed(4)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push({
        id: hazard.id,
        type: hazard.type,
        lat: hazard.lat,
        lon: hazard.lon,
        severity: hazard.severity,
        message: hazard.message,
      });
    }
    this.hazards = deduped;
    if (this.state.route) {
      this.refreshRouteContext(this.state.progress);
    }
    this.maybeEmit(Date.now());
  }

  private buildOptions(routes: NavRoute[]): NavRouteOption[] {
    const scored = routes.map((route) => {
      const projected = this.projectRoute(route);
      this.projected.set(route.id, projected);
      return {
        route,
        hazardCount: projected.length,
        riskScore: scoreHazards(projected),
      };
    });
    return this.decorateOptions(scored);
  }

  /** Label the fastest route and the clearest alternative without duplicating badges. */
  private decorateOptions(
    scored: { route: NavRoute; hazardCount: number; riskScore: number }[],
  ): NavRouteOption[] {
    const fastest = scored[0];
    const recommended = scored.reduce((best, option) => {
      if (option === best) return best;
      const meaningfullyClearer = option.riskScore + 10 <= best.riskScore;
      const reasonableTime = option.route.durationS <= fastest.route.durationS * 1.2;
      if (meaningfullyClearer && reasonableTime) return option;
      return best;
    }, fastest);
    return scored.map((item, index) => ({
      id: item.route.id,
      route: item.route,
      badge:
        item.route.id === recommended.route.id && index !== 0
          ? 'P2P CLEAR'
          : index === 0
            ? 'FASTEST'
            : 'ALTERNATE',
      hazardCount: item.hazardCount,
      riskScore: item.riskScore,
      recommended: item.route.id === recommended.route.id,
    }));
  }

  private projectRoute(route: NavRoute): ProjectedHazard[] {
    const projected: ProjectedHazard[] = [];
    for (const hazard of this.hazards) {
      try {
        const progress = projectOnRoute({ lat: hazard.lat, lon: hazard.lon }, route);
        if (progress.offRouteM <= ROUTE_HAZARD_RADIUS_M) {
          projected.push({
            hazard,
            alongM: progress.alongM,
            offRouteM: progress.offRouteM,
          });
        }
      } catch {
        /* a malformed route never blocks live hazards */
      }
    }
    return projected.sort((a, b) => a.alongM - b.alongM);
  }

  private refreshRouteContext(progress: RouteProgress | null): void {
    const route = this.state.route;
    if (route && !this.projected.has(route.id)) {
      this.projected.set(route.id, this.projectRoute(route));
    }
    const scored = this.state.routeOptions.map((option) => {
      const projected =
        this.projected.get(option.route.id) ?? this.projectRoute(option.route);
      this.projected.set(option.route.id, projected);
      return {
        route: option.route,
        hazardCount: projected.length,
        riskScore: scoreHazards(projected),
      };
    });
    const options = this.decorateOptions(scored);
    this.state = { ...this.state, routeOptions: options };
    this.refreshAhead(progress);
  }

  private refreshAhead(progress: RouteProgress | null): void {
    const route = this.state.route;
    if (!route || !progress) {
      this.state = { ...this.state, routeHazards: [], hazardsAhead: [] };
      return;
    }
    const projected = this.projected.get(route.id) ?? [];
    const all: NavAheadHazard[] = projected.map((item) => ({
      id: item.hazard.id,
      type: item.hazard.type,
      lat: item.hazard.lat,
      lon: item.hazard.lon,
      severity: item.hazard.severity,
      distanceAheadM: Math.max(0, Math.round(item.alongM - progress.alongM)),
      offRouteM: Math.round(item.offRouteM),
      message: item.hazard.message,
    }));
    this.state = {
      ...this.state,
      routeHazards: all,
      hazardsAhead: all.filter(
        (hazard) => hazard.distanceAheadM > 5 && hazard.distanceAheadM < 2_500,
      ),
    };
  }

  private announceStep(progress: RouteProgress): void {
    const step = progress.nextStep;
    if (!step || progress.arrived) return;
    const distance = progress.distanceToNextM;
    const bucket = distance <= 60 ? 60 : distance <= 200 ? 200 : distance <= 600 ? 600 : 0;
    if (bucket === 0) return;
    const key = `${step.id}:${bucket}`;
    if (this.announcedSteps.has(key)) return;
    this.announcedSteps.add(key);
    const phrase =
      bucket <= 60
        ? `Now, ${step.instruction}`
        : `In ${bucket} metres, ${step.instruction}`;
    this.speak(phrase);
  }

  private announceHazards(now: number): void {
    if (now - this.lastHazardVoiceAt < 2_500) return;
    const hazard = this.state.hazardsAhead.find((item) => item.distanceAheadM <= 450);
    if (!hazard) return;
    const bucket = hazard.distanceAheadM <= 140 ? 140 : 450;
    const key = `${hazard.id}:${bucket}`;
    if (this.announcedHazards.has(key)) return;
    this.announcedHazards.add(key);
    this.lastHazardVoiceAt = now;
    const distance = Math.min(
      450,
      Math.max(50, Math.round(hazard.distanceAheadM / 50) * 50),
    );
    this.speak(`${hazardTypeLabel(hazard.type)} in about ${distance} metres. Keep scanning the road.`);
  }

  private checkOverspeed(now: number): void {
    const limit = this.state.speedLimitKmh;
    const overspeed = this.isOverspeed(this.state.speedMps);
    if (!overspeed) {
      this.overspeedSince = 0;
      return;
    }
    if (limit === null) return;
    if (this.overspeedSince === 0) this.overspeedSince = now;
    if (now - this.overspeedSince < 4_000) return;
    if (now - this.lastOverspeedVoice < 25_000) return;
    this.lastOverspeedVoice = now;
    this.speak(`Speed limit ${Math.round(limit)}.`);
  }

  private isOverspeed(speedMps: number): boolean {
    const limit = this.state.speedLimitKmh;
    return limit !== null && speedMps * 3.6 > limit + 5 && speedMps > 2;
  }

  // ------------------------------------------------------------- speed limits

  /** Drop the cached limit when a new Drive starts so an old city's sign never appears. */
  resetSpeedLimit(): void {
    this.lastLimitCell = '';
    this.lastLimitAt = 0;
    this.overspeedSince = 0;
    this.state = {
      ...this.state,
      speedLimitKmh: null,
      speedLimitSource: null,
      speedLimitRoad: null,
      overspeed: false,
    };
    this.emit(true);
  }

  private async refreshSpeedLimit(point: NavPoint): Promise<void> {    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    // A parked phone does not need a new Overpass query every fix; the limit
    // appears as soon as the vehicle is actually moving and is cached per cell.
    if (this.state.speedMps < 2.5) return;
    const cell = encodeGeohash(point.lat, point.lon, 7);
    const now = Date.now();
    // Hard global floor: a fast highway crosses geohash-7 cells quickly, and
    // hammering public Overpass is not acceptable. A fresh cell still waits.
    if (now - this.lastLimitAt < 20_000) return;
    if (cell === this.lastLimitCell && now - this.lastLimitAt < LIMIT_REFRESH_MS) return;
    this.lastLimitCell = cell;
    this.lastLimitAt = now;
    try {
      const result = await lookupSpeedLimit(point);
      const current = this.state.position;
      if (current && haversineM(current, point) > 600) return;
      this.state = {
        ...this.state,
        speedLimitKmh: result.limitKmh,
        speedLimitSource: result.source,
        speedLimitRoad: result.roadName ?? null,
        overspeed: this.isOverspeed(this.state.speedMps),
      };
      this.emit(true);
    } catch {
      /* speed limits never block navigation */
    }
  }

  // ------------------------------------------------------------------- voice

  setVoice(enabled: boolean): void {
    this.state = {
      ...this.state,
      voiceEnabled: this.state.voiceSupported && enabled,
    };
    if (!enabled) this.cancelSpeech();
    this.emit(true);
  }

  toggleVoice(): void {
    this.setVoice(!this.state.voiceEnabled);
  }

  speak(text: string): void {
    if (!this.state.voiceEnabled || !this.state.voiceSupported) return;
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.03;
      utterance.pitch = 1;
      utterance.volume = 0.92;
      utterance.lang = 'en-US';
      window.speechSynthesis.speak(utterance);
      this.state = { ...this.state, lastVoicePrompt: text };
    } catch {
      this.state = { ...this.state, voiceSupported: false, voiceEnabled: false };
    }
  }

  private cancelSpeech(): void {
    if (!this.state.voiceSupported) return;
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* unsupported */
    }
  }

  setMapNorthUp(northUp: boolean): void {
    this.state = { ...this.state, mapNorthUp: northUp };
    this.emit(true);
  }

  toggleMapNorthUp(): void {
    this.setMapNorthUp(!this.state.mapNorthUp);
  }

  // ------------------------------------------------------------------- output

  private maybeEmit(now: number): void {
    if (now - this.lastEmitAt < 220) return;
    this.emit(true);
  }

  private emit(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastEmitAt < 90) return;
    this.lastEmitAt = now;
    this.onUpdate();
  }

  /** Test hook: last GPS age, useful for debug snapshots. */
  get lastFixAgeMs(): number {
    return this.lastPositionAt === 0 ? Number.POSITIVE_INFINITY : Date.now() - this.lastPositionAt;
  }

  /** Current phase without allocating a snapshot copy. */
  get phase(): NavigationPhase {
    return this.state.phase;
  }

  dispose(): void {
    this.searchAbort?.abort();
    this.planAbort?.abort();
    this.cancelSpeech();
  }
}
