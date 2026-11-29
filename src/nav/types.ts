/** Shared navigation contracts. Coordinates are WGS84; geometry is GeoJSON [lon, lat]. */

export interface NavPoint {
  lat: number;
  lon: number;
}

export interface GeocodeResult {
  id: string;
  name: string;
  label: string;
  lat: number;
  lon: number;
  kind?: string;
  distanceM?: number;
}

export interface RouteManeuver {
  type: string;
  modifier?: string;
}

export interface RouteStep {
  id: string;
  instruction: string;
  name: string;
  distanceM: number;
  durationS: number;
  maneuver: RouteManeuver;
  location: NavPoint;
  /** Distance from route origin at which this step's maneuver happens. */
  startDistanceM: number;
  /** True for the final destination step. */
  arrival: boolean;
}

export interface NavRoute {
  id: string;
  createdAt: number;
  origin: NavPoint;
  destination: NavPoint;
  distanceM: number;
  durationS: number;
  geometry: [number, number][];
  steps: RouteStep[];
  source: 'osrm' | 'fallback';
  summary: string;
}

export interface RouteProgress {
  snapped: NavPoint;
  /** Travelled distance along the route in metres. */
  alongM: number;
  /** Perpendicular distance from the route in metres. */
  offRouteM: number;
  remainingM: number;
  remainingS: number;
  nextStep: RouteStep | null;
  distanceToNextM: number;
  /** 0..1 */
  progress: number;
  etaAt: number;
  arrived: boolean;
}

export type NavigationPhase =
  | 'idle'
  | 'searching'
  | 'routing'
  | 'preview'
  | 'navigating'
  | 'arrived'
  | 'error';

/** Minimal confirmed-hazard input for route scoring and ahead warnings. */
export interface NavigationHazardInput {
  id: string;
  type: string;
  lat: number;
  lon: number;
  severity: number;
  message: string;
}

/** One route candidate with live P2P hazard exposure and a recommendation flag. */
export interface NavRouteOption {
  id: string;
  route: NavRoute;
  badge: 'FASTEST' | 'ALTERNATE' | 'P2P CLEAR';
  hazardCount: number;
  /** Sum of confirmed hazard severity on this corridor, capped at 100. */
  riskScore: number;
  recommended: boolean;
}

/** A confirmed mesh hazard projected onto the active route. */
export interface NavAheadHazard {
  id: string;
  type: string;
  lat: number;
  lon: number;
  severity: number;
  /** Metres ahead of the current snapped position along the route. */
  distanceAheadM: number;
  /** Perpendicular distance from the route centreline. */
  offRouteM: number;
  message: string;
}

export interface NavigationSnapshot {
  phase: NavigationPhase;
  query: string;
  results: GeocodeResult[];
  destination: GeocodeResult | null;
  route: NavRoute | null;
  progress: RouteProgress | null;
  error: string | null;
  notice: string | null;
  searching: boolean;
  routing: boolean;
  voiceEnabled: boolean;
  voiceSupported: boolean;
  mapNorthUp: boolean;
  lastVoicePrompt: string | null;
  speedLimitKmh: number | null;
  speedLimitSource: string | null;
  speedLimitRoad: string | null;
  overspeed: boolean;
  parkedAt: NavPoint | null;
  parkedAtLabel: string | null;
  parkedDistanceM: number | null;
  parkedBearingDeg: number | null;
  position: NavPoint | null;
  locating: boolean;
  /** Last known GPS speed in m/s, mirrored from the Drive controller. */
  speedMps: number;
  headingDeg: number;
  routeOptions: NavRouteOption[];
  selectedRouteIndex: number;
  /** Confirmed hazards within 160 m of the active route, ordered by distance ahead. */
  routeHazards: NavAheadHazard[];
  hazardsAhead: NavAheadHazard[];
  recent: GeocodeResult[];
  nextInstruction: string | null;
}
