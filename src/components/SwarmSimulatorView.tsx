import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Ban,
  Bug,
  Car,
  CloudLightning,
  Droplets,
  KeyRound,
  Radio,
  RadioTower,
  ShieldCheck,
  Siren,
  Smartphone,
  Waves,
  Wifi,
  Zap,
} from 'lucide-react';
import maplibregl, { type StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Feature, FeatureCollection } from 'geojson';
import { destinationPoint } from '../core/geohash';
import { SIM_CORRIDOR } from '../sim/highwaySwarmSim';
import type { RuntimeSnapshot, TrafficLight, SimVehicle } from '../core/types';
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { Badge, Dot, Panel, PanelHead } from './ui';
import { classNames, kmh, phaseColor, secondsLabel, shortHex, timeAgo } from '../lib/format';

function corridorPoint(s: number, lateralM = 0): [number, number] {
  const center = destinationPoint(SIM_CORRIDOR.origin, SIM_CORRIDOR.headingDeg, s);
  const point = destinationPoint(center, SIM_CORRIDOR.headingDeg + 90, lateralM);
  return [point.lon, point.lat];
}

function corridorLine(samples = 64, lateralM = 0): [number, number][] {
  const points: [number, number][] = [];
  for (let i = 0; i <= samples; i++) {
    points.push(corridorPoint((SIM_CORRIDOR.lengthM * i) / samples, lateralM));
  }
  return points;
}

function buildCityBlocks(): FeatureCollection {
  const features: Feature[] = [];
  for (let s = -110; s < SIM_CORRIDOR.lengthM; s += 70) {
    for (let lateral = -252; lateral <= 252; lateral += 63) {
      if (Math.abs(lateral) < 34) continue;
      const width = 26 + Math.abs((s * 7 + lateral * 3) % 20);
      const depth = 24 + Math.abs((s * 13 + lateral) % 19);
      const rowOffset = Math.abs((s * 19 + lateral * 5) % 9) - 4;
      const p1 = corridorPoint(s + rowOffset, lateral - width / 2);
      const p2 = corridorPoint(s + rowOffset, lateral + width / 2);
      const p3 = corridorPoint(s + rowOffset + depth, lateral + width / 2);
      const p4 = corridorPoint(s + rowOffset + depth, lateral - width / 2);
      features.push({
        type: 'Feature',
        properties: {
          side: lateral < 0 ? -1 : 1,
          height: 6 + Math.abs((s * 17 + lateral * 11) % 27),
        },
        geometry: { type: 'Polygon', coordinates: [[p1, p2, p3, p4, p1]] },
      });
    }
    if (s % 140 === 0) {
      features.push({
        type: 'Feature',
        properties: { kind: 'cross' },
        geometry: {
          type: 'LineString',
          coordinates: [corridorPoint(s, -300), corridorPoint(s, 300)],
        },
      });
    }
  }
  for (const lateral of [-190, -300, 190, 300]) {
    features.push({
      type: 'Feature',
      properties: { kind: 'side' },
      geometry: { type: 'LineString', coordinates: corridorLine(64, lateral) },
    });
  }
  return { type: 'FeatureCollection', features };
}

function buildLampData(): FeatureCollection {
  const features: Feature[] = [];
  for (let s = 80; s < SIM_CORRIDOR.lengthM; s += 74) {
    for (const side of [-1, 1]) {
      const point = corridorPoint(s, side * 17.5);
      features.push({
        type: 'Feature',
        properties: { side },
        geometry: { type: 'Point', coordinates: point },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

const MAP_STYLE: StyleSpecification = {
  version: 8,
  name: 'GreenWave Obsidian Corridor',
  light: {
    anchor: 'viewport',
    color: '#b9ecff',
    intensity: 0.35,
    position: [1.2, 210, 30],
  },
  sources: {
    'gw-road': {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    },
    'gw-blocks': {
      type: 'geojson',
      data: buildCityBlocks(),
    },
    'gw-lamps': {
      type: 'geojson',
      data: buildLampData(),
    },
    'gw-route': {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    },
    'gw-lanes': {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] },
    },
  },
  layers: [
    {
      id: 'background',
      type: 'background',
      paint: { 'background-color': '#05070b' },
    },
    {
      id: 'city-3d',
      type: 'fill-extrusion',
      source: 'gw-blocks',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: {
        'fill-extrusion-color': [
          'interpolate',
          ['linear'],
          ['get', 'height'],
          6,
          '#0c1824',
          33,
          '#1b3447',
        ],
        'fill-extrusion-height': ['get', 'height'],
        'fill-extrusion-base': 0,
        'fill-extrusion-opacity': 0.98,
      },
    },
    {
      id: 'city-stroke',
      type: 'line',
      source: 'gw-blocks',
      filter: ['==', ['geometry-type'], 'Polygon'],
      paint: { 'line-color': '#24394c', 'line-width': 1, 'line-opacity': 0.85 },
    },
    {
      id: 'side-streets',
      type: 'line',
      source: 'gw-blocks',
      filter: ['==', ['get', 'kind'], 'side'],
      paint: { 'line-color': '#0a141e', 'line-width': 7 },
    },
    {
      id: 'cross-streets',
      type: 'line',
      source: 'gw-blocks',
      filter: ['==', ['get', 'kind'], 'cross'],
      paint: { 'line-color': '#0d1822', 'line-width': 13 },
    },
    {
      id: 'road-casing',
      type: 'line',
      source: 'gw-road',
      paint: {
        'line-color': '#1b2c3d',
        'line-width': 46,
        'line-blur': 6,
      },
    },
    {
      id: 'road-surface',
      type: 'line',
      source: 'gw-road',
      paint: {
        'line-color': '#0b131c',
        'line-width': 33,
      },
    },
    {
      id: 'lane-lines',
      type: 'line',
      source: 'gw-lanes',
      filter: ['==', ['get', 'edge'], false],
      paint: {
        'line-color': '#41556b',
        'line-width': 1,
        'line-opacity': 0.85,
        'line-dasharray': [4, 5],
      },
    },
    {
      id: 'road-edge-glow',
      type: 'line',
      source: 'gw-lanes',
      filter: ['==', ['get', 'edge'], true],
      paint: {
        'line-color': '#00d2ff',
        'line-width': 9,
        'line-opacity': 0.07,
        'line-blur': 6,
      },
    },
    {
      id: 'road-edge',
      type: 'line',
      source: 'gw-lanes',
      filter: ['==', ['get', 'edge'], true],
      paint: {
        'line-color': '#00d2ff',
        'line-width': 1.4,
        'line-opacity': 0.5,
      },
    },
    {
      id: 'route-glow',
      type: 'line',
      source: 'gw-route',
      paint: {
        'line-color': '#00f59b',
        'line-width': 16,
        'line-opacity': 0.13,
        'line-blur': 10,
      },
    },
    {
      id: 'route-line',
      type: 'line',
      source: 'gw-route',
      paint: {
        'line-color': '#00f59b',
        'line-width': 3,
        'line-opacity': 0.85,
        'line-dasharray': [2, 1.4],
      },
    },
    {
      id: 'road-glow',
      type: 'line',
      source: 'gw-road',
      paint: {
        'line-color': '#00d2ff',
        'line-width': 2.2,
        'line-opacity': 0.55,
        'line-dasharray': [3, 2],
      },
    },
    {
      id: 'street-lamps',
      type: 'circle',
      source: 'gw-lamps',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 14, 1.2, 17, 2.6],
        'circle-color': '#00d2ff',
        'circle-opacity': 0.5,
        'circle-blur': 0.55,
      },
    },
  ],
};

function buildRoadData(): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { kind: 'center' },
        geometry: { type: 'LineString', coordinates: corridorLine(80) },
      },
    ],
  };
}

function buildLaneData(): FeatureCollection {
  const features: Feature[] = [];
  for (const lateral of [-5.4, -1.8, 1.8, 5.4]) {
    features.push({
      type: 'Feature',
      properties: { lateral, edge: false },
      geometry: { type: 'LineString', coordinates: corridorLine(80, lateral) },
    });
  }
  for (const lateral of [-16.4, 16.4]) {
    features.push({
      type: 'Feature',
      properties: { lateral, edge: true },
      geometry: { type: 'LineString', coordinates: corridorLine(80, lateral) },
    });
  }
  return { type: 'FeatureCollection', features };
}

function vehicleElement(vehicle: SimVehicle): HTMLDivElement {
  const root = document.createElement('div');
  root.className = 'map-car';
  root.dataset.vehicle = String(vehicle.id);
  const dot = document.createElement('div');
  dot.className = 'map-car-dot';
  dot.style.background = vehicle.color;
  dot.style.color = vehicle.color;
  const label = document.createElement('div');
  label.className = 'map-car-label';
  root.append(dot, label);
  return root;
}

function lightElement(light: TrafficLight): HTMLDivElement {
  const root = document.createElement('div');
  root.className = 'map-light';
  root.title = `${light.name} · ${light.phase}`;
  root.style.color = phaseColor(light.phase);
  return root;
}

function SwarmMap({ snapshot }: { snapshot: RuntimeSnapshot }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const carMarkers = useRef(new Map<number, { marker: maplibregl.Marker; root: HTMLDivElement }>());
  const lightMarkers = useRef(new Map<string, { marker: maplibregl.Marker; root: HTMLDivElement }>());
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const probe = document.createElement('canvas');
    const gl =
      probe.getContext('webgl2') ||
      probe.getContext('webgl') ||
      probe.getContext('experimental-webgl');
    if (!gl) {
      setFailed(true);
      return;
    }
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container,
        style: MAP_STYLE,
        center: corridorPoint(880),
        zoom: 16.0,
        pitch: 50,
        bearing: SIM_CORRIDOR.headingDeg,
        attributionControl: false,
        interactive: true,
        fadeDuration: 0,
      });
      mapRef.current = map;
      map.on('load', () => {
        const road = map.getSource('gw-road') as maplibregl.GeoJSONSource | undefined;
        road?.setData(buildRoadData());
        const lanes = map.getSource('gw-lanes') as maplibregl.GeoJSONSource | undefined;
        lanes?.setData(buildLaneData());
        map.jumpTo({
          center: corridorPoint(880),
          zoom: 16.0,
          pitch: 50,
          bearing: SIM_CORRIDOR.headingDeg,
        });
        setLoaded(true);
      });
      map.on('error', () => {
        setFailed(true);
      });
      setTimeout(() => map.resize(), 160);
    } catch {
      setFailed(true);
      return;
    }
    return () => {
      carMarkers.current.forEach((entry) => entry.marker.remove());
      carMarkers.current.clear();
      lightMarkers.current.forEach((entry) => entry.marker.remove());
      lightMarkers.current.clear();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !loaded) return;
    const own = snapshot.vehicles[0];
    if (own) {
      const nextLight = snapshot.lights
        .filter((light) => light.s > own.s)
        .sort((a, b) => a.s - b.s)[0];
      const endS = Math.min(SIM_CORRIDOR.lengthM, nextLight ? nextLight.s : own.s + 500);
      const startS = Math.min(own.s + 8, endS);
      const routeCoordinates: [number, number][] = [];
      const steps = 16;
      for (let i = 0; i <= steps; i++) {
        routeCoordinates.push(corridorPoint(startS + ((endS - startS) * i) / steps));
      }
      const routeSource = map.getSource('gw-route') as maplibregl.GeoJSONSource | undefined;
      routeSource?.setData({
        type: 'FeatureCollection',
        features:
          routeCoordinates.length > 1
            ? [
                {
                  type: 'Feature',
                  properties: {},
                  geometry: { type: 'LineString', coordinates: routeCoordinates },
                },
              ]
            : [],
      });
    }
    for (const light of snapshot.lights) {
      let entry = lightMarkers.current.get(light.id);
      if (!entry) {
        const root = lightElement(light);
        const marker = new maplibregl.Marker({ element: root })
          .setLngLat([light.lon, light.lat])
          .addTo(map);
        entry = { marker, root };
        lightMarkers.current.set(light.id, entry);
      }
      entry.root.style.color = phaseColor(light.phase);
      entry.root.title = `${light.name} · ${light.phase} · ${secondsLabel(light.phaseRemainingMs)}`;
      entry.marker.setLngLat([light.lon, light.lat]);
    }
    for (const vehicle of snapshot.vehicles) {
      let entry = carMarkers.current.get(vehicle.id);
      if (!entry) {
        const root = vehicleElement(vehicle);
        const marker = new maplibregl.Marker({ element: root })
          .setLngLat([vehicle.lon, vehicle.lat])
          .addTo(map);
        entry = { marker, root };
        carMarkers.current.set(vehicle.id, entry);
      }
      const label = entry.root.querySelector<HTMLElement>('.map-car-label');
      const dot = entry.root.querySelector<HTMLElement>('.map-car-dot');
      if (label) {
        label.innerHTML = `${vehicle.id === 0 ? 'YOU · ' : ''}<strong>${kmh(vehicle.speedMps)}</strong>`;
      }
      if (dot) {
        dot.style.background = vehicle.color;
        dot.style.color = vehicle.color;
        dot.style.boxShadow = vehicle.emergency
          ? '0 0 26px #ff2a55, 0 6px 18px rgba(0,0,0,.5)'
          : `0 0 18px ${vehicle.color}, 0 6px 18px rgba(0,0,0,.5)`;
      }
      entry.marker.setLngLat([vehicle.lon, vehicle.lat]);
    }
  }, [snapshot.vehicles, snapshot.lights, loaded]);

  useEffect(() => {
    if (!failed) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const width = 1100;
    const height = 700;
    canvas.width = width;
    canvas.height = height;
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, '#071019');
    gradient.addColorStop(1, '#04070b');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = 'rgba(255,255,255,0.035)';
    for (let x = 0; x < width; x += 44) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = 0; y < height; y += 44) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
    const roadLeft = width * 0.32;
    const roadRight = width * 0.68;
    const topY = 90;
    const bottomY = height - 50;
    ctx.fillStyle = '#0a121b';
    ctx.beginPath();
    ctx.moveTo(roadLeft + 90, topY);
    ctx.lineTo(roadRight - 90, topY);
    ctx.lineTo(roadRight + 180, bottomY);
    ctx.lineTo(roadLeft - 180, bottomY);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,210,255,0.35)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.setLineDash([12, 14]);
    for (const lane of [1, 2]) {
      ctx.beginPath();
      ctx.moveTo(roadLeft + (roadRight - roadLeft) * (lane / 3), topY);
      ctx.lineTo(roadLeft + (roadRight - roadLeft) * (lane / 3) - 20, bottomY);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    for (const light of snapshot.lights) {
      const y = bottomY - (light.s / SIM_CORRIDOR.lengthM) * (bottomY - topY);
      const x = width * 0.78;
      ctx.fillStyle = phaseColor(light.phase);
      ctx.beginPath();
      ctx.arc(x, y, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      ctx.font = '600 13px "Cascadia Code", monospace';
      ctx.fillText(light.id, x + 18, y + 5);
    }
    for (const vehicle of snapshot.vehicles) {
      const laneOffset = (vehicle.lane - 1) * 55;
      const y = bottomY - (vehicle.s / SIM_CORRIDOR.lengthM) * (bottomY - topY);
      const x = width / 2 + laneOffset;
      ctx.fillStyle = vehicle.color;
      ctx.shadowColor = vehicle.color;
      ctx.shadowBlur = 22;
      ctx.beginPath();
      ctx.roundRect(x - 15, y - 24, 30, 48, 8);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#03120d';
      ctx.fillRect(x - 10, y - 14, 20, 12);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.font = '600 12px "Cascadia Code", monospace';
      ctx.fillText(`${vehicle.id === 0 ? 'YOU' : vehicle.name} · ${kmh(vehicle.speedMps)}`, x + 24, y + 4);
    }
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.font = '500 12px "Cascadia Code", monospace';
    ctx.fillText('PROCEDURAL FALLBACK MAP · WEBGL UNAVAILABLE · SIGNED TELEMETRY LIVE', 24, h0(height));
  }, [failed, snapshot]);

  return (
    <div className="map-panel glass" data-testid="swarm-map">
      <div ref={containerRef} className="map-shell" />
      {failed ? <canvas ref={canvasRef} className="fallback-map" aria-label="Procedural highway fallback map" /> : null}
      <div className="map-overlay">
        <div className="map-badge">
          <Radio size={12} /> PACIFIC HWY · GEOHASH {snapshot.mesh.room}
        </div>
        <div className="map-badge">
          <Dot tone="live" /> {snapshot.simRunning ? '6 VEHICLES LIVE' : 'SIM PAUSED'} · {snapshot.mesh.path.toUpperCase()}
        </div>
      </div>
      <div className="map-legend">
        <span>
          <span className="legend-line" /> SIGNED CORRIDOR
        </span>
        <span>
          <span className="legend-dot" style={{ background: 'var(--emerald)' }} /> GREEN PHASE
        </span>
        <span>
          <span className="legend-dot" style={{ background: 'var(--crimson)' }} /> RED PHASE
        </span>
        <span>
          <span className="legend-dot" style={{ background: 'var(--cyan)' }} /> CAR POSITION
        </span>
      </div>
    </div>
  );
}

function h0(height: number): number {
  return height - 18;
}

export function SwarmSimulatorView({ snapshot }: { snapshot: RuntimeSnapshot }) {
  const runtime = getRuntime();
  const relay = snapshot.behavior.relayFallback;
  const relayAvailable = snapshot.mesh.relayActive;
  return (
    <div className="cockpit-stage">
      <div className="view-head">
        <div className="view-heading">
          <div className="view-kicker">
            <Activity size={12} /> SWARM LAB · 6-CAR COOPERATIVE CORRIDOR
          </div>
          <h1 className="view-title">
            Real packets. <span className="muted">Real physics.</span> Real quarantine.
          </h1>
          <p className="view-sub">
            Six independent vehicles run IDM physics, sign their own ECDSA packets, and exchange them over BroadcastChannel / Trystero
            / relay. Inject chaos and watch the trust engine decide what survives.
          </p>
        </div>
        <div className="view-actions">
          <button
            type="button"
            className={classNames('btn', snapshot.behavior.globalP2P && 'btn-cyan')}
            onClick={() => void runtime.toggleGlobalP2P()}
            data-testid="global-p2p-toggle"
          >
            <Wifi size={13} /> {snapshot.behavior.globalP2P ? 'WEBRTC LIVE' : 'ENABLE GLOBAL P2P'}
          </button>
          <Badge tone={relayAvailable ? 'cyan' : relay ? 'amber' : 'default'} data-testid="relay-state">
            <RadioTower size={10} /> {relayAvailable ? 'RELAY UP' : relay ? 'RELAY CONNECTING' : 'LOCAL MESH'}
          </Badge>
        </div>
      </div>

      <div className="swarm-grid">
        <SwarmMap snapshot={snapshot} />

        <aside className="swarm-console">
          <Panel className="console-panel">
            <div className="mesh-banner">
              <div className="mesh-banner-cell">
                <span>PATH</span>
                <strong className="emerald">{snapshot.mesh.path.toUpperCase()}</strong>
              </div>
              <div className="mesh-banner-cell">
                <span>PEERS</span>
                <strong className="cyan" data-testid="swarm-peer-count">
                  {snapshot.mesh.peers}
                </strong>
              </div>
              <div className="mesh-banner-cell">
                <span>RTT</span>
                <strong>{snapshot.mesh.latencyMs.toFixed(0)}ms</strong>
              </div>
              <div className="mesh-banner-cell">
                <span>FRAMES</span>
                <strong>
                  {snapshot.mesh.framesIn}/{snapshot.mesh.framesOut}
                </strong>
              </div>
            </div>
            {snapshot.mesh.lastError ? (
              <div className="rejection-banner critical" style={{ marginTop: 9 }}>
                <AlertTriangle size={12} /> {snapshot.mesh.lastError}
              </div>
            ) : null}
          </Panel>

          <Panel className="console-panel">
            <PanelHead
              icon={<Car size={14} />}
              title="Vehicle Telemetry"
              sub="6 IDs · 60 Hz physics · 2 Hz signed heartbeats"
              right={<Badge tone="emerald"><Dot tone="live" /> {snapshot.vehicles.length} UNITS</Badge>}
            />
            <div className="car-grid">
              {snapshot.vehicles.map((vehicle) => (
                <div
                  key={vehicle.id}
                  className={classNames('car-card', vehicle.id === 0 && 'you', vehicle.emergency && 'emergency')}
                  data-testid={`car-card-${vehicle.id}`}
                  style={{ '--car-color': vehicle.color } as React.CSSProperties}
                >
                  <span className="car-glow" />
                  <div className="car-card-head">
                    <span className="car-swatch" />
                    <span className="car-name">{vehicle.name}</span>
                    <span className="car-lane">L{vehicle.lane + 1}</span>
                  </div>
                  <div className="car-speed-row">
                    <span className="car-speed" data-testid={`car-speed-${vehicle.id}`}>
                      {kmh(vehicle.speedMps)}
                    </span>
                    <span className="car-speed-unit">KM/H</span>
                  </div>
                  <div className="car-sub">
                    <span>
                      TGT <strong>{kmh(vehicle.glosaTargetMps)}</strong>
                    </span>
                    <span className={vehicle.emergency ? 'accent' : ''} style={{ color: vehicle.emergency ? 'var(--crimson)' : undefined }}>
                      {vehicle.emergency ? 'BRAKE' : `${vehicle.brakePct}% BRK`}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </Panel>

          <Panel className="console-panel">
            <PanelHead
              icon={<Siren size={14} />}
              title="Chaos Injection Console"
              sub="Every action runs the production pipeline"
              right={<Badge tone="crimson">ARMED</Badge>}
            />
            <div className="chaos-grid">
              <button type="button" className="chaos-btn brake" onClick={() => runtime.triggerBlackIce()} data-testid="chaos-brake">
                <span className="chaos-icon">
                  <CloudLightning />
                </span>
                <span className="chaos-title">Car #1 0.8G Black-Ice Brake</span>
                <span className="chaos-sub">PANIC BURST · SIGNED 20 Hz</span>
              </button>
              <button type="button" className="chaos-btn cupholder" onClick={() => runtime.triggerCupholderDrop()} data-testid="chaos-cupholder">
                <span className="chaos-icon">
                  <Smartphone />
                </span>
                <span className="chaos-title">Drop Phone in Cupholder</span>
                <span className="chaos-sub">VERTICAL SPIKE · FALSE ALARM TEST</span>
              </button>
              <button type="button" className="chaos-btn spoof" onClick={() => runtime.triggerSpoof()} data-testid="chaos-spoof">
                <span className="chaos-icon">
                  <Bug />
                </span>
                <span className="chaos-title">Inject Spoofed Troll Packet</span>
                <span className="chaos-sub">BAD ECDSA · QUARANTINE</span>
              </button>
              <button
                type="button"
                className={classNames('chaos-btn relay', relay && 'active')}
                onClick={() => void runtime.triggerRelayFallback(!relay)}
                data-testid="chaos-relay"
              >
                <span className="chaos-icon">
                  <RadioTower />
                </span>
                <span className="chaos-title">Simulate CGNAT Relay Fallback</span>
                <span className="chaos-sub">WS :8787 · GEOHASH ROOM</span>
              </button>
              <button type="button" className="chaos-btn pothole" onClick={() => runtime.triggerPotholeQuorum()} data-testid="chaos-pothole">
                <span className="chaos-icon">
                  <Droplets />
                </span>
                <span className="chaos-copy">
                  <span className="chaos-title">Seed 2-Peer Pothole Quorum</span>
                  <span className="chaos-sub">TWO INDEPENDENT SIGNERS · GEOHASH-7 CLUSTER</span>
                </span>
              </button>
            </div>
            <div className="trust-summary" style={{ marginTop: 10 }}>
              <div className="trust-box good">
                <span>ACCEPTED</span>
                <strong data-testid="swarm-accepted">{snapshot.trust.accepted}</strong>
              </div>
              <div className="trust-box warn">
                <span>CUPHOLDER</span>
                <strong data-testid="swarm-cupholder">{snapshot.trust.cupholderRejects}</strong>
              </div>
              <div className="trust-box bad">
                <span>REJECTED</span>
                <strong data-testid="swarm-rejected">{snapshot.trust.rejected}</strong>
              </div>
              <div className="trust-box bad">
                <span>QUARANTINED</span>
                <strong data-testid="swarm-quarantined">
                  {snapshot.trust.quarantined + snapshot.trust.invalidFrames}
                </strong>
              </div>
            </div>
            {snapshot.lastRejection ? (
              <div className="rejection-banner" style={{ marginTop: 9 }} data-testid="swarm-last-rejection">
                <ShieldCheck size={12} /> {snapshot.lastRejection}
              </div>
            ) : null}
            {snapshot.lastQuarantine ? (
              <div className="rejection-banner critical" style={{ marginTop: 7 }} data-testid="swarm-last-quarantine">
                <Ban size={12} /> {snapshot.lastQuarantine}
              </div>
            ) : null}
          </Panel>

          <Panel className="console-panel">
            <PanelHead
              icon={<KeyRound size={14} />}
              title="Packet Inspector"
              sub="CRC + ECDSA + Hashcash + kinematics"
              right={<Badge tone="cyan">{snapshot.trust.cryptoFailures} CRYPTO FAIL</Badge>}
            />
            <div className="packet-scroll">
              <table className="packet-table" data-testid="packet-inspector">
                <thead>
                  <tr>
                    <th style={{ width: '30%' }}>TYPE</th>
                    <th style={{ width: '24%' }}>SIGNER</th>
                    <th style={{ width: '16%' }}>PATH</th>
                    <th style={{ width: '12%' }}>AGE</th>
                    <th style={{ width: '18%' }}>VERDICT</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshot.packets.slice(0, 12).map((packet) => (
                    <tr key={packet.id} data-testid="packet-row">
                      <td className="pkt-type">{packet.type.toUpperCase()}</td>
                      <td>{shortHex(packet.signerIdHex)}</td>
                      <td>{packet.path}</td>
                      <td>{packet.latencyMs}ms</td>
                      <td
                        className={classNames(
                          packet.status === 'accepted' ? 'pkt-good' : packet.status === 'quarantined' ? 'pkt-bad' : 'pkt-warn',
                        )}
                        title={packet.reason}
                      >
                        {packet.status.toUpperCase()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel className="console-panel">
            <PanelHead
              icon={<Zap size={14} />}
              title="Runtime Log"
              sub="Mesh, trust, GLOSA and chaos events"
              right={<Badge tone="violet"><Waves size={9} /> LIVE</Badge>}
            />
            <div className="message-feed" data-testid="message-feed">
              {snapshot.messages.map((message) => (
                <div key={message.id} className={classNames('message-line', message.tone)}>
                  <span className="message-time">{timeAgo(message.at)}</span>
                  <span>{message.message}</span>
                </div>
              ))}
            </div>
          </Panel>

          <div style={{ fontFamily: 'var(--font-mono)', fontSize: 7.5, color: 'var(--muted)', lineHeight: 1.6 }}>
            <div className="row between">
              <span>STORE {snapshot.mesh.room}</span>
              <span>KEY {snapshot.identity.signerIdHex.toUpperCase()}</span>
            </div>
            <div className="row between" style={{ marginTop: 4 }}>
              <span>DECODE 128 B · SIG 64 B</span>
              <span>CRDT {snapshot.crdt.lights}L/{snapshot.crdt.hazards}H</span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
