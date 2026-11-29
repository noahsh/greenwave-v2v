import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { MapPin, Navigation, Radar, WifiOff } from 'lucide-react';
import maplibregl, {
  type ErrorEvent as MapLibreErrorEvent,
  type MapSourceDataEvent,
  type StyleSpecification,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Feature, FeatureCollection } from 'geojson';
import type { NavRoute, RouteProgress } from '../nav/types';
import './DriveMap.css';

/** Props for the full-bleed Live Drive navigation map. Coordinates are WGS84 degrees. */
export interface DriveMapProps {
  lat: number | null;
  lon: number | null;
  headingDeg: number;
  route: NavRoute | null;
  routeProgress: RouteProgress | null;
  northUp: boolean;
  hazards: { id: string; type: string; lat: number; lon: number; severity: number }[];
  destination: { lat: number; lon: number; label: string } | null;
  theme?: 'dark';
}

type HazardInput = DriveMapProps['hazards'][number];
type HazardTone = 'crimson' | 'amber' | 'cyan';
type LngLatTuple = [number, number];

interface MarkerEntry {
  marker: maplibregl.Marker;
  element: HTMLDivElement;
}

interface RouteFitState {
  key: string;
  epoch: number;
  navigating: boolean;
}

interface FollowState {
  at: number;
  lat: number;
  lon: number;
  bearing: number;
}

interface ScreenPoint {
  x: number;
  y: number;
}

interface FallbackHazard extends ScreenPoint {
  id: string;
  type: string;
  tone: HazardTone;
  severity: number;
}

interface FallbackGeometry {
  route: string;
  car: ScreenPoint | null;
  destination: (ScreenPoint & { label: string }) | null;
  hazards: FallbackHazard[];
  hasAnchor: boolean;
}

interface InitialView {
  center: LngLatTuple;
  zoom: number;
  bearing: number;
}

const BASEMAP_SOURCE = 'gw-drive-basemap';
const ROUTE_SOURCE = 'gw-drive-route';
const ESRI_DARK_TILES =
  'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';
const ESRI_ATTRIBUTION = '© Esri, HERE, Garmin, OpenStreetMap contributors';
const FOLLOW_INTERVAL_MS = 250;
const FOLLOW_MIN_MOVE_M = 3;

const EMPTY_COLLECTION: FeatureCollection = { type: 'FeatureCollection', features: [] };

const DRIVE_MAP_STYLE: StyleSpecification = {
  version: 8,
  name: 'GreenWave Drive',
  sources: {
    [BASEMAP_SOURCE]: {
      type: 'raster',
      tiles: [ESRI_DARK_TILES],
      tileSize: 256,
      minzoom: 0,
      maxzoom: 16,
      attribution: ESRI_ATTRIBUTION,
    },
    [ROUTE_SOURCE]: {
      type: 'geojson',
      data: EMPTY_COLLECTION,
    },
  },
  layers: [
    {
      id: 'gw-drive-background',
      type: 'background',
      paint: { 'background-color': 'rgba(5, 7, 11, 0.92)' },
    },
    {
      id: 'gw-drive-basemap',
      type: 'raster',
      source: BASEMAP_SOURCE,
      paint: {
        'raster-opacity': 0.96,
        'raster-saturation': -0.22,
        'raster-contrast': 0.06,
      },
    },
    {
      id: 'gw-drive-route-glow',
      type: 'line',
      source: ROUTE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#00f59b',
        'line-width': 22,
        'line-opacity': 0.17,
        'line-blur': 12,
      },
    },
    {
      id: 'gw-drive-route-casing',
      type: 'line',
      source: ROUTE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#03120d',
        'line-width': 13,
        'line-opacity': 0.94,
      },
    },
    {
      id: 'gw-drive-route-line',
      type: 'line',
      source: ROUTE_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#00f59b',
        'line-width': 4.5,
        'line-opacity': 0.98,
      },
    },
  ],
};

/** Clamps a heading to [0, 360); invalid values become 0. */
function normalizeHeading(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return ((value % 360) + 360) % 360;
}

/** Returns the shortest signed angular difference in degrees. */
function angleDelta(from: number, to: number): number {
  let delta = (to - from + 540) % 360 - 180;
  if (delta === -180) delta = 180;
  return delta;
}

/** Great-circle distance in metres between two WGS84 points. */
function distanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const earthRadiusM = 6371008.8;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const sLat = Math.sin(dLat / 2);
  const sLon = Math.sin(dLon / 2);
  const h =
    sLat * sLat +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * sLon * sLon;
  return 2 * earthRadiusM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** True when the browser can create a WebGL context MapLibre can render with. */
function canUseWebgl(): boolean {
  if (typeof document === 'undefined') return true;
  try {
    const probe = document.createElement('canvas');
    return Boolean(probe.getContext('webgl2') || probe.getContext('webgl'));
  } catch {
    return false;
  }
}

/** Maps a hazard type to its cockpit colour family. */
function hazardTone(type: string): HazardTone {
  const value = type.toLowerCase();
  if (
    value.includes('brake') ||
    value.includes('collision') ||
    value.includes('crash') ||
    value.includes('emergency')
  ) {
    return 'crimson';
  }
  if (
    value.includes('hydro') ||
    value.includes('water') ||
    value.includes('flood') ||
    value.includes('ice') ||
    value.includes('slick')
  ) {
    return 'cyan';
  }
  return 'amber';
}

/** Clamps an unknown severity to 0..1 and returns a readable weight. */
function hazardWeight(severity: number): number {
  if (!Number.isFinite(severity)) return 0.5;
  return Math.max(0, Math.min(1, severity));
}

/** Returns a stable key that changes when the route geometry or identity changes. */
function routeKeyOf(route: NavRoute | null): string {
  if (!route) return 'none';
  const first = route.geometry[0];
  const last = route.geometry[route.geometry.length - 1];
  return [
    route.id,
    route.createdAt,
    route.distanceM,
    route.geometry.length,
    first ? `${first[0]},${first[1]}` : 'none',
    last ? `${last[0]},${last[1]}` : 'none',
  ].join(':');
}

/** Builds a GeoJSON line for the route, filtering non-finite coordinates. */
function routeCollection(route: NavRoute | null): FeatureCollection {
  if (!route) return EMPTY_COLLECTION;
  const coordinates: LngLatTuple[] = [];
  for (const [lon, lat] of route.geometry) {
    if (Number.isFinite(lon) && Number.isFinite(lat)) coordinates.push([lon, lat]);
  }
  if (coordinates.length < 2) return EMPTY_COLLECTION;
  const feature: Feature = {
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates },
  };
  return { type: 'FeatureCollection', features: [feature] };
}

/** Computes WGS84 bounds across route geometry and endpoints; null if unusable. */
function routeBounds(route: NavRoute): [LngLatTuple, LngLatTuple] | null {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  let count = 0;
  const consume = (lon: number, lat: number): void => {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    minLon = Math.min(minLon, lon);
    minLat = Math.min(minLat, lat);
    maxLon = Math.max(maxLon, lon);
    maxLat = Math.max(maxLat, lat);
    count += 1;
  };
  for (const [lon, lat] of route.geometry) consume(lon, lat);
  consume(route.origin.lon, route.origin.lat);
  consume(route.destination.lon, route.destination.lat);
  if (count === 0) return null;
  return [
    [minLon, minLat],
    [maxLon, maxLat],
  ];
}

/** Picks a sensible initial camera before the style and route layers are ready. */
function initialView(props: DriveMapProps): InitialView {
  const bearing = props.northUp ? 0 : normalizeHeading(props.headingDeg);
  if (
    props.lat !== null &&
    props.lon !== null &&
    Number.isFinite(props.lat) &&
    Number.isFinite(props.lon)
  ) {
    return { center: [props.lon, props.lat], zoom: props.route ? 15.2 : 15.5, bearing };
  }
  if (props.route) {
    const bounds = routeBounds(props.route);
    if (bounds) {
      return {
        center: [
          (bounds[0][0] + bounds[1][0]) / 2,
          (bounds[0][1] + bounds[1][1]) / 2,
        ],
        zoom: 13.5,
        bearing,
      };
    }
  }
  if (props.destination) {
    return {
      center: [props.destination.lon, props.destination.lat],
      zoom: 13.5,
      bearing,
    };
  }
  return { center: [0, 0], zoom: 2.2, bearing: 0 };
}

/** Truncates a label to a small number of characters for the SVG schematic. */
function clipLabel(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(1, maxLength - 1))}…`;
}

/** Projects route, car, destination and hazards into a padded 1000x1000 SVG box. */
function buildFallbackGeometry(
  route: NavRoute | null,
  lat: number | null,
  lon: number | null,
  destinationLat: number | null,
  destinationLon: number | null,
  destinationLabel: string | null,
  hazards: HazardInput[],
): FallbackGeometry {
  const routePoints: { lat: number; lon: number }[] = [];
  if (route) {
    for (const [routeLon, routeLat] of route.geometry) {
      if (Number.isFinite(routeLon) && Number.isFinite(routeLat)) {
        routePoints.push({ lat: routeLat, lon: routeLon });
      }
    }
  }

  const carValid =
    lat !== null && lon !== null && Number.isFinite(lat) && Number.isFinite(lon);
  const destinationValid =
    destinationLat !== null &&
    destinationLon !== null &&
    Number.isFinite(destinationLat) &&
    Number.isFinite(destinationLon);

  const validHazards: HazardInput[] = [];
  for (const hazard of hazards) {
    if (Number.isFinite(hazard.lat) && Number.isFinite(hazard.lon)) {
      validHazards.push(hazard);
    }
  }

  const anchors: { lat: number; lon: number }[] = [...routePoints];
  if (carValid) anchors.push({ lat, lon });
  if (destinationValid) anchors.push({ lat: destinationLat, lon: destinationLon });
  for (const hazard of validHazards) anchors.push({ lat: hazard.lat, lon: hazard.lon });

  if (anchors.length === 0) {
    return { route: '', car: null, destination: null, hazards: [], hasAnchor: false };
  }

  const midLat = anchors.reduce((sum, point) => sum + point.lat, 0) / anchors.length;
  const lonScale = Math.max(0.1, Math.cos((midLat * Math.PI) / 180));
  const raw = anchors.map((point) => ({ x: point.lon * lonScale, y: point.lat }));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of raw) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }

  const width = 1000;
  const height = 1000;
  const padding = 86;
  const minSpan = 0.00035;
  const spanX = Math.max(maxX - minX, minSpan);
  const spanY = Math.max(maxY - minY, minSpan);
  const scale = Math.min((width - padding * 2) / spanX, (height - padding * 2) / spanY);
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const project = (pointLat: number, pointLon: number): ScreenPoint => ({
    x: width / 2 + (pointLon * lonScale - centerX) * scale,
    y: height / 2 - (pointLat - centerY) * scale,
  });

  const routePolyline =
    routePoints.length >= 2
      ? routePoints
          .map((point) => {
            const projected = project(point.lat, point.lon);
            return `${projected.x.toFixed(1)},${projected.y.toFixed(1)}`;
          })
          .join(' ')
      : '';

  return {
    route: routePolyline,
    car: carValid ? project(lat, lon) : null,
    destination: destinationValid
      ? {
          ...project(destinationLat, destinationLon),
          label: destinationLabel && destinationLabel.length > 0 ? destinationLabel : 'Destination',
        }
      : null,
    hazards: validHazards.map((hazard) => ({
      ...project(hazard.lat, hazard.lon),
      id: hazard.id,
      type: hazard.type,
      tone: hazardTone(hazard.type),
      severity: hazardWeight(hazard.severity),
    })),
    hasAnchor: true,
  };
}

/** Creates the rotating car marker with a pulsing acquisition halo. */
function createCarElement(): HTMLDivElement {
  const element = document.createElement('div');
  element.className = 'gw-drive-map__car';
  element.dataset.testid = 'drive-map-car';
  element.title = 'Your vehicle';

  const halo = document.createElement('span');
  halo.className = 'gw-drive-map__car-halo';
  halo.setAttribute('aria-hidden', 'true');

  const body = document.createElement('span');
  body.className = 'gw-drive-map__car-body';
  const arrow = document.createElement('span');
  arrow.className = 'gw-drive-map__car-arrow';
  arrow.setAttribute('aria-hidden', 'true');
  body.append(arrow);

  element.append(halo, body);
  return element;
}

/** Creates the destination marker with a text label. */
function createDestinationElement(label: string): { element: HTMLDivElement; label: HTMLSpanElement } {
  const element = document.createElement('div');
  element.className = 'gw-drive-map__dest';
  element.dataset.testid = 'drive-map-destination';
  element.title = label;

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'gw-drive-map__dest-pin');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M12 22s8-7.58 8-13A8 8 0 0 0 4 9c0 5.42 8 13 8 13Z');
  path.setAttribute('stroke-linejoin', 'round');
  const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  dot.setAttribute('cx', '12');
  dot.setAttribute('cy', '9');
  dot.setAttribute('r', '2.6');
  svg.append(path, dot);

  const labelElement = document.createElement('span');
  labelElement.className = 'gw-drive-map__dest-label';
  labelElement.textContent = label;

  element.append(svg, labelElement);
  return { element, label: labelElement };
}

/** Creates a colour-coded hazard marker; severity scales the outer ring. */
function createHazardElement(hazard: HazardInput): HTMLDivElement {
  const element = document.createElement('div');
  element.className = 'gw-drive-map__hazard';
  element.dataset.testid = 'drive-map-hazard';
  element.dataset.hazardId = hazard.id;
  element.setAttribute('role', 'img');

  const ring = document.createElement('span');
  ring.className = 'gw-drive-map__hazard-ring';
  ring.setAttribute('aria-hidden', 'true');
  const core = document.createElement('span');
  core.className = 'gw-drive-map__hazard-core';
  core.setAttribute('aria-hidden', 'true');

  element.append(ring, core);
  return element;
}

/** Applies hazard colour, scale and accessible text to an existing marker. */
function updateHazardElement(element: HTMLDivElement, hazard: HazardInput): void {
  const tone = hazardTone(hazard.type);
  const weight = hazardWeight(hazard.severity);
  const label = `${hazard.type.toUpperCase()} HAZARD · ${Math.round(weight * 100)}%`;
  element.dataset.tone = tone;
  element.style.setProperty('--hazard-scale', (0.82 + weight * 0.5).toFixed(2));
  element.title = label;
  element.setAttribute('aria-label', label);
}

function DriveMapSchematic({
  geometry,
  headingDeg,
}: {
  geometry: FallbackGeometry;
  headingDeg: number;
}): JSX.Element {
  const heading = normalizeHeading(headingDeg);
  return (
    <div
      className="gw-drive-map__fallback"
      data-testid="drive-map-fallback"
      role="img"
      aria-label="Offline navigation schematic"
    >
      <svg viewBox="0 0 1000 1000" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        {geometry.route ? (
          <>
            <polyline
              points={geometry.route}
              className="gw-drive-map__schematic-glow"
              vectorEffect="non-scaling-stroke"
            />
            <polyline
              points={geometry.route}
              className="gw-drive-map__schematic-casing"
              vectorEffect="non-scaling-stroke"
            />
            <polyline
              points={geometry.route}
              className="gw-drive-map__schematic-route"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : null}

        {geometry.hazards.map((hazard, index) => (
          <g
            key={`${hazard.id}-${index}`}
            className="gw-drive-map__schematic-hazard"
            data-tone={hazard.tone}
            transform={`translate(${hazard.x.toFixed(1)} ${hazard.y.toFixed(1)})`}
          >
            <title>{`${hazard.type} hazard`}</title>
            <circle r={7 + hazard.severity * 4} fill="currentColor" opacity="0.2" />
            <circle r={3.2 + hazard.severity * 1.6} fill="currentColor" />
          </g>
        ))}

        {geometry.destination ? (
          <g
            transform={`translate(${geometry.destination.x.toFixed(1)} ${geometry.destination.y.toFixed(1)})`}
          >
            <title>{geometry.destination.label}</title>
            <MapPin x={-13} y={-29} width={26} height={26} color="var(--emerald)" strokeWidth={1.9} />
            <text
              x={geometry.destination.x > 660 ? -18 : 18}
              y={-12}
              textAnchor={geometry.destination.x > 660 ? 'end' : 'start'}
              className="gw-drive-map__schematic-label"
            >
              {clipLabel(geometry.destination.label, 30)}
            </text>
          </g>
        ) : null}

        {geometry.car ? (
          <g transform={`translate(${geometry.car.x.toFixed(1)} ${geometry.car.y.toFixed(1)})`}>
            <circle r="27" className="gw-drive-map__schematic-halo" />
            <g transform={`rotate(${heading.toFixed(1)})`}>
              <path d="M0 -18 L13 15 L0 8 L-13 15 Z" className="gw-drive-map__schematic-car" />
            </g>
          </g>
        ) : null}

        {!geometry.hasAnchor ? (
          <text x="500" y="500" textAnchor="middle" className="gw-drive-map__schematic-empty">
            AWAITING GPS
          </text>
        ) : null}
      </svg>
      <div className="gw-drive-map__fallback-caption">OFFLINE SCHEMATIC · NO BASEMAP</div>
    </div>
  );
}

/**
 * Full-bleed Live Drive map: Esri Dark Gray raster basemap, signed route, car, hazards and
 * destination markers. Falls back to a fitted SVG schematic if WebGL or MapLibre fails.
 */
export function DriveMap({
  lat,
  lon,
  headingDeg,
  route,
  routeProgress,
  northUp,
  hazards,
  destination,
  theme = 'dark',
}: DriveMapProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const carMarkerRef = useRef<MarkerEntry | null>(null);
  const destinationMarkerRef = useRef<{
    marker: maplibregl.Marker;
    element: HTMLDivElement;
    label: HTMLSpanElement;
  } | null>(null);
  const hazardMarkersRef = useRef(new Map<string, MarkerEntry>());
  const lastFitRef = useRef<RouteFitState | null>(null);
  const followRef = useRef<FollowState | null>(null);
  const followGateRef = useRef(0);
  const modeRef = useRef<'free' | 'preview' | 'navigate' | null>(null);
  const appliedRouteRef = useRef<{ key: string; epoch: number } | null>(null);
  const previousNorthUpRef = useRef(northUp);
  const lastTileErrorRef = useRef(0);
  const initialViewRef = useRef<InitialView | null>(null);

  if (initialViewRef.current === null) {
    initialViewRef.current = initialView({
      lat,
      lon,
      headingDeg,
      route,
      routeProgress,
      northUp,
      hazards,
      destination,
      theme,
    });
  }

  const [styleEpoch, setStyleEpoch] = useState(0);
  const [mapFailed, setMapFailed] = useState(false);
  const [offline, setOffline] = useState<boolean>(
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  );

  const routeKey = useMemo(() => routeKeyOf(route), [route]);
  const navigating = Boolean(route && routeProgress);
  const destinationLat = destination?.lat ?? route?.destination.lat ?? null;
  const destinationLon = destination?.lon ?? route?.destination.lon ?? null;
  const destinationLabel = destination?.label ?? (route ? 'Destination' : null);
  const isOffline = offline || mapFailed;
  const mode = route ? (routeProgress ? 'navigate' : 'preview') : 'free';

  const fallback = useMemo(
    () =>
      mapFailed
        ? buildFallbackGeometry(
            route,
            lat,
            lon,
            destinationLat,
            destinationLon,
            destinationLabel,
            hazards,
          )
        : null,
    [
      mapFailed,
      route,
      lat,
      lon,
      destinationLat,
      destinationLon,
      destinationLabel,
      hazards,
    ],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    if (!canUseWebgl()) {
      setMapFailed(true);
      return;
    }

    const initial = initialViewRef.current ?? { center: [0, 0] as LngLatTuple, zoom: 2.2, bearing: 0 };
    let cancelled = false;
    let map: maplibregl.Map | null = null;
    let offlineTimer: number | null = null;
    let readyTimer: number | null = null;
    let styleReady = false;

    const clearOfflineTimer = (): void => {
      if (offlineTimer !== null) {
        window.clearTimeout(offlineTimer);
        offlineTimer = null;
      }
    };

    try {
      map = new maplibregl.Map({
        container,
        style: DRIVE_MAP_STYLE,
        center: initial.center,
        zoom: initial.zoom,
        bearing: initial.bearing,
        pitch: 0,
        maxZoom: 18.5,
        minZoom: 2,
        renderWorldCopies: false,
        attributionControl: false,
        fadeDuration: 0,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
      });
    } catch {
      container.replaceChildren();
      setMapFailed(true);
      return;
    }

    mapRef.current = map;
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    map.dragRotate.disable();
    map.touchPitch.disable();
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.getCanvas().setAttribute('aria-label', 'Live navigation basemap');

    const markReady = (): void => {
      if (cancelled || styleReady || !map) return;
      if (!map.isStyleLoaded()) return;
      styleReady = true;
      if (readyTimer !== null) {
        window.clearTimeout(readyTimer);
        readyTimer = null;
      }
      try {
        map.resize();
      } catch {
        // The parent may still be laying out; ResizeObserver will retry.
      }
      setStyleEpoch((value) => value + 1);
    };

    const handleMapError = (event: MapLibreErrorEvent): void => {
      if (cancelled || !isBasemapError(event)) return;
      lastTileErrorRef.current = Date.now();
      if (offlineTimer !== null) return;
      offlineTimer = window.setTimeout(() => {
        offlineTimer = null;
        if (!cancelled) setOffline(true);
      }, 900);
    };

    const handleSourceData = (event: MapSourceDataEvent): void => {
      if (cancelled || event.sourceId !== BASEMAP_SOURCE || !event.isSourceLoaded) return;
      if (Date.now() - lastTileErrorRef.current < 2500) return;
      clearOfflineTimer();
      setOffline(false);
    };

    const handleOnline = (): void => {
      if (cancelled) return;
      lastTileErrorRef.current = 0;
      clearOfflineTimer();
      setOffline(false);
      map?.triggerRepaint();
    };

    const handleOffline = (): void => {
      if (cancelled) return;
      clearOfflineTimer();
      setOffline(true);
    };

    map.on('styledata', markReady);
    map.on('load', markReady);
    map.on('idle', markReady);
    map.on('error', handleMapError);
    map.on('sourcedata', handleSourceData);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            if (cancelled || !map) return;
            try {
              map.resize();
            } catch {
              // Ignore transient layout failures while the panel is hidden.
            }
          });
    resizeObserver?.observe(container);

    readyTimer = window.setTimeout(markReady, 2600);

    return () => {
      cancelled = true;
      clearOfflineTimer();
      if (readyTimer !== null) window.clearTimeout(readyTimer);
      resizeObserver?.disconnect();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);

      carMarkerRef.current?.marker.remove();
      carMarkerRef.current = null;
      destinationMarkerRef.current?.marker.remove();
      destinationMarkerRef.current = null;
      for (const entry of hazardMarkersRef.current.values()) entry.marker.remove();
      hazardMarkersRef.current.clear();

      lastFitRef.current = null;
      followRef.current = null;
      followGateRef.current = 0;
      modeRef.current = null;
      appliedRouteRef.current = null;

      try {
        map?.remove();
      } catch {
        // MapLibre may already have disposed the canvas during a fast remount.
      }
      if (mapRef.current === map) mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || styleEpoch === 0) return;
    const applied = appliedRouteRef.current;
    if (applied && applied.key === routeKey && applied.epoch === styleEpoch) return;
    const source = map.getSource(ROUTE_SOURCE) as maplibregl.GeoJSONSource | undefined;
    if (!source) return;
    try {
      source.setData(routeCollection(route));
      appliedRouteRef.current = { key: routeKey, epoch: styleEpoch };
    } catch {
      // Keep the previous signed route visible if a frame is rejected by the source.
    }
  }, [route, routeKey, styleEpoch]);

  useEffect(() => {
    if (!route) {
      lastFitRef.current = null;
      return;
    }
    const map = mapRef.current;
    if (!map || styleEpoch === 0) return;

    const previous = lastFitRef.current;
    const routeChanged =
      !previous || previous.key !== routeKey || previous.epoch !== styleEpoch;
    const navigationStarted = navigating && (!previous || !previous.navigating);
    if (!routeChanged && !navigationStarted) return;

    const bounds = routeBounds(route);
    if (!bounds) return;
    const bearing = northUp ? 0 : normalizeHeading(headingDeg);
    const samePoint = bounds[0][0] === bounds[1][0] && bounds[0][1] === bounds[1][1];

    try {
      map.setBearing(bearing);
      if (samePoint) {
        map.easeTo({
          center: bounds[0],
          zoom: 16.4,
          bearing,
          pitch: 0,
          duration: 650,
        });
      } else {
        map.fitBounds(bounds, {
          padding: { top: 82, bottom: 76, left: 34, right: 34 },
          duration: 720,
          maxZoom: 16.6,
        });
      }
    } catch {
      // The container can be zero-sized during panel transitions; keep the old camera.
    }

    lastFitRef.current = { key: routeKey, epoch: styleEpoch, navigating };
    followRef.current = null;
    followGateRef.current = navigating ? Date.now() + 820 : 0;
  }, [route, routeKey, navigating, styleEpoch, northUp, headingDeg]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || styleEpoch === 0) return;

    if (modeRef.current !== mode) {
      modeRef.current = mode;
      followRef.current = null;
    }
    if (mode === 'preview') return;
    if (mode === 'navigate' && Date.now() < followGateRef.current) return;

    const targetLat = lat ?? (mode === 'navigate' ? routeProgress?.snapped.lat ?? null : null);
    const targetLon = lon ?? (mode === 'navigate' ? routeProgress?.snapped.lon ?? null : null);
    if (
      targetLat === null ||
      targetLon === null ||
      !Number.isFinite(targetLat) ||
      !Number.isFinite(targetLon)
    ) {
      return;
    }

    const zoom = mode === 'navigate' ? 16.3 : 15.5;
    const bearing = northUp ? 0 : normalizeHeading(headingDeg);
    const now = Date.now();
    const previous = followRef.current;
    if (previous) {
      if (now - previous.at < FOLLOW_INTERVAL_MS) return;
      const moved = distanceMeters(previous.lat, previous.lon, targetLat, targetLon);
      const turned = Math.abs(angleDelta(previous.bearing, bearing));
      const zoomDrift = Math.abs(map.getZoom() - zoom) > 0.35;
      if (moved < FOLLOW_MIN_MOVE_M && turned < 2 && !zoomDrift) return;
    }

    try {
      map.easeTo({
        center: [targetLon, targetLat],
        zoom,
        bearing,
        pitch: 0,
        duration: usuallyDuration(previous),
      });
      followRef.current = { at: now, lat: targetLat, lon: targetLon, bearing };
    } catch {
      // Keep the last valid camera if the map is between layouts.
    }
  }, [lat, lon, headingDeg, northUp, route, routeProgress, mode, styleEpoch]);

  useEffect(() => {
    const toggled = previousNorthUpRef.current !== northUp;
    previousNorthUpRef.current = northUp;
    const map = mapRef.current;
    if (!map || !toggled) return;
    try {
      map.setBearing(northUp ? 0 : normalizeHeading(headingDeg));
    } catch {
      // Bearing changes are cosmetic; never block the drive HUD.
    }
  }, [northUp, headingDeg]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (lat === null || lon === null || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      carMarkerRef.current?.marker.remove();
      carMarkerRef.current = null;
      return;
    }

    let entry = carMarkerRef.current;
    if (!entry) {
      const element = createCarElement();
      const marker = new maplibregl.Marker({
        element,
        rotationAlignment: 'map',
        pitchAlignment: 'map',
        subpixelPositioning: true,
      })
        .setLngLat([lon, lat])
        .addTo(map);
      entry = { marker, element };
      carMarkerRef.current = entry;
    } else {
      entry.marker.setLngLat([lon, lat]);
    }
    const heading = normalizeHeading(headingDeg);
    entry.marker.setRotation(heading);
    entry.element.dataset.heading = heading.toFixed(1);
  }, [lat, lon, headingDeg, styleEpoch]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (
      destinationLat === null ||
      destinationLon === null ||
      !Number.isFinite(destinationLat) ||
      !Number.isFinite(destinationLon) ||
      destinationLabel === null
    ) {
      destinationMarkerRef.current?.marker.remove();
      destinationMarkerRef.current = null;
      return;
    }

    const label = destinationLabel.length > 0 ? destinationLabel : 'Destination';
    let entry = destinationMarkerRef.current;
    if (!entry) {
      const created = createDestinationElement(label);
      const marker = new maplibregl.Marker({
        element: created.element,
        anchor: 'bottom',
        offset: [0, -2],
        subpixelPositioning: true,
      })
        .setLngLat([destinationLon, destinationLat])
        .addTo(map);
      entry = {
        marker,
        element: created.element,
        label: created.label,
      };
      destinationMarkerRef.current = entry;
    } else {
      entry.marker.setLngLat([destinationLon, destinationLat]);
    }
    entry.label.textContent = label;
    entry.element.title = label;
  }, [destinationLat, destinationLon, destinationLabel, styleEpoch]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const seen = new Set<string>();

    for (const hazard of hazards) {
      if (!Number.isFinite(hazard.lat) || !Number.isFinite(hazard.lon)) continue;
      seen.add(hazard.id);
      let entry = hazardMarkersRef.current.get(hazard.id);
      if (!entry) {
        const element = createHazardElement(hazard);
        updateHazardElement(element, hazard);
        const marker = new maplibregl.Marker({
          element,
          subpixelPositioning: true,
        })
          .setLngLat([hazard.lon, hazard.lat])
          .addTo(map);
        entry = { marker, element };
        hazardMarkersRef.current.set(hazard.id, entry);
      } else {
        entry.marker.setLngLat([hazard.lon, hazard.lat]);
        updateHazardElement(entry.element, hazard);
      }
    }

    for (const [id, entry] of hazardMarkersRef.current) {
      if (!seen.has(id)) {
        entry.marker.remove();
        hazardMarkersRef.current.delete(id);
      }
    }
  }, [hazards, styleEpoch]);

  return (
    <div
      className="gw-drive-map"
      data-testid="drive-map"
      data-theme={theme}
      data-state={isOffline ? 'offline' : 'live'}
      data-mode={mode}
      data-route-points={route?.geometry.length ?? 0}
      role="region"
      aria-label="Live navigation map"
    >
      <div ref={containerRef} className="gw-drive-map__canvas" data-testid="drive-map-canvas" />

      {mapFailed && fallback ? (
        <DriveMapSchematic geometry={fallback} headingDeg={headingDeg} />
      ) : null}

      <div className="gw-drive-map__hud">
        <div
          className="gw-drive-map__status"
          data-state={isOffline ? 'offline' : 'live'}
          data-testid="drive-map-status"
          role="status"
          aria-live="polite"
        >
          <span className="gw-drive-map__status-dot" aria-hidden="true" />
          <span className="gw-drive-map__status-icon" aria-hidden="true">
            {isOffline ? <WifiOff size={12} /> : <Radar size={12} />}
          </span>
          <span className="gw-drive-map__status-text">
            {isOffline ? 'OFFLINE MAP' : 'LIVE MAP'}
          </span>
          <span className="gw-drive-map__status-sub">ESRI DARK</span>
        </div>

        <div className="gw-drive-map__mode" title={northUp ? 'North up' : 'Heading up'}>
          <Navigation
            size={12}
            aria-hidden="true"
            style={{
              transform: `rotate(${(northUp ? normalizeHeading(headingDeg) : 0) - 45}deg)`,
            }}
          />
          <span>{northUp ? 'NORTH UP' : 'HEADING UP'}</span>
        </div>
      </div>

      {destinationLabel ? (
        <div
          className="gw-drive-map__dest-chip"
          data-testid="drive-map-destination-label"
          title={destinationLabel}
        >
          <MapPin size={12} aria-hidden="true" />
          <span>{destinationLabel}</span>
        </div>
      ) : null}

      {mapFailed ? <div className="gw-drive-map__attrib">{ESRI_ATTRIBUTION}</div> : null}
    </div>
  );
}

/** True for raster/tile failures that should raise the offline badge. */
function isBasemapError(
  event: MapLibreErrorEvent & { sourceId?: string; tile?: unknown },
): boolean {
  if (event.sourceId && event.sourceId !== BASEMAP_SOURCE) return false;
  if (event.sourceId === BASEMAP_SOURCE || event.tile) return true;
  const message = event.error?.message ?? '';
  return /tile|raster|basemap|network|fetch|abort/i.test(message);
}

/** Uses a shorter camera glide once following has started. */
function usuallyDuration(previous: FollowState | null): number {
  return previous ? 300 : 460;
}
