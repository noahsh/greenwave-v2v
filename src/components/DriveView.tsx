import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  AlertTriangle,
  ArrowUp,
  BatteryCharging,
  Camera,
  CameraOff,
  Car,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  Clock,
  Compass,
  CornerUpLeft,
  CornerUpRight,
  Download,
  Droplets,
  Flag,
  Gauge,
  GitFork,
  LocateFixed,
  MapPin,
  Merge,
  Navigation,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Share,
  ShieldCheck,
  Smartphone,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { RuntimeSnapshot } from '../core/types';
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { usePwaInstall } from '../hooks/usePwaInstall';
import { Badge, Dot, Panel, PanelHead } from './ui';
import { DriveMap } from './DriveMap';
import { classNames, kmh } from '../lib/format';
import type {
  GeocodeResult,
  NavAheadHazard,
  NavRouteOption,
  NavigationSnapshot,
  RouteStep,
} from '../nav/types';
import './DriveView.css';

const cardinal = (heading: number): string => {
  const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return directions[Math.round((((heading % 360) + 360) % 360) / 45) % 8];
};

const formatElapsed = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
};

const permissionLabel = (value: string): string => {
  switch (value) {
    case 'granted':
      return 'READY';
    case 'denied':
      return 'BLOCKED';
    case 'unsupported':
      return 'UNAVAILABLE';
    default:
      return 'ON START';
  }
};

const formatDistance = (metres: number | null | undefined): string => {
  if (metres === null || metres === undefined || !Number.isFinite(metres)) return '—';
  if (metres < 1000) return `${Math.max(0, Math.round(metres / 10) * 10)} m`;
  const km = metres / 1000;
  return `${km.toFixed(km < 10 ? 1 : 0)} km`;
};

const formatMinutes = (seconds: number | null | undefined): string => {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
};

const formatClock = (epochMs: number | null | undefined): string => {
  if (!epochMs || !Number.isFinite(epochMs)) return '—';
  return new Date(epochMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

const sourceLabel = (nav: NavigationSnapshot): string => {
  if (nav.phase === 'routing') return 'ROUTING';
  if (nav.route?.source === 'fallback') return 'OFFLINE ROUTE';
  if (nav.route) return 'OSM/OSRM LIVE';
  return 'READY';
};

const maneuverIcon = (step: RouteStep | null): ReactNode => {
  if (!step) return <Navigation size={34} />;
  const modifier = step.maneuver.modifier ?? '';
  const type = step.maneuver.type;
  if (step.arrival || type === 'arrival') return <Flag size={34} />;
  if (type === 'roundabout' || type === 'rotary') return <RotateCcw size={34} />;
  if (type === 'merge') return <Merge size={34} />;
  if (type === 'fork') return <GitFork size={34} />;
  if (modifier.includes('uturn')) return <RotateCcw size={34} />;
  if (modifier.includes('left')) return <CornerUpLeft size={34} />;
  if (modifier.includes('right')) return <CornerUpRight size={34} />;
  if (type === 'depart') return <Navigation size={34} />;
  return <ArrowUp size={34} />;
};

const hazardIcon = (type: string): ReactNode => {
  switch (type) {
    case 'pothole':
      return <CircleDot size={14} />;
    case 'hydroplane':
      return <Droplets size={14} />;
    case 'brake':
      return <AlertTriangle size={14} />;
    default:
      return <AlertTriangle size={14} />;
  }
};

function DriveSearch({
  snapshot,
  mode,
  onClose,
  onPicked,
}: {
  snapshot: RuntimeSnapshot;
  mode: 'setup' | 'hud';
  onClose: () => void;
  onPicked: () => void;
}) {
  const runtime = getRuntime();
  const nav = snapshot.nav;
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) return;
    const timer = setTimeout(() => {
      void runtime.searchNav(trimmed);
    }, 320);
    return () => clearTimeout(timer);
  }, [query, runtime]);

  const choose = async (result: GeocodeResult): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const ok = await runtime.chooseNavDestination(result);
      if (!ok) return;
      if (runtime.getSnapshot().drive.active) runtime.startNavigation();
      onPicked();
    } finally {
      setBusy(false);
    }
  };

  const useLocation = async (): Promise<void> => {
    await runtime.locateForRoute();
    inputRef.current?.focus();
  };

  const routeToParked = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const ok = await runtime.routeToParked();
      if (!ok) return;
      if (runtime.getSnapshot().drive.active) runtime.startNavigation();
      onPicked();
    } finally {
      setBusy(false);
    }
  };

  const showBrowse = query.trim().length < 2;

  return createPortal(
    <div className={classNames('nav-search-overlay', mode === 'hud' && 'in-hud')} data-testid="drive-search">
      <div className="nav-search-panel">
        <div className="nav-search-head">
          <div>
            <span className="nav-kicker">
              <Search size={11} /> DESTINATION
            </span>
            <h2>Where to?</h2>
          </div>
          <button type="button" className="nav-icon-btn" onClick={onClose} aria-label="Close search" data-testid="drive-search-close">
            <X size={17} />
          </button>
        </div>

        <div className="nav-search-field">
          <Search size={18} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Address, landmark, or 45.523, -122.676"
            inputMode="search"
            autoComplete="off"
            spellCheck={false}
            data-testid="drive-search-input"
          />
          {query ? (
            <button
              type="button"
              className="nav-search-clear"
              onClick={() => {
                setQuery('');
                runtime.clearNavSearch();
              }}
              aria-label="Clear search"
            >
              <X size={13} />
            </button>
          ) : null}
        </div>

        <button type="button" className="nav-locate-row" onClick={() => void useLocation()} data-testid="drive-use-location">
          <LocateFixed size={15} />
          <span>{nav.locating ? 'LOCATING PRECISELY…' : 'USE MY CURRENT LOCATION'}</span>
          <ChevronRight size={14} />
        </button>

        <div className={classNames('nav-search-results', busy && 'busy')}>
          {busy ? (
            <div className="nav-search-busy">
              <span className="nav-spinner" />
              <strong>ACQUIRING GPS + PLANNING ROUTE</strong>
              <small>Public OSRM road graph · hazard scoring · this can take a few seconds.</small>
            </div>
          ) : null}
          {nav.searching ? (
            <div className="nav-search-state">
              <span className="nav-spinner" /> Searching OpenStreetMap…
            </div>
          ) : null}
          {!nav.searching && nav.error ? (
            <div className="nav-search-error">
              <AlertTriangle size={13} /> {nav.error}
            </div>
          ) : null}
          {!nav.searching && !showBrowse && nav.results.length === 0 && !nav.error ? (
            <div className="nav-search-state">No matching place. Try a street, city, or coordinates.</div>
          ) : null}
          {nav.results.map((result) => (
            <button
              type="button"
              key={result.id}
              className="nav-result"
              onClick={() => void choose(result)}
              data-testid="drive-search-result"
            >
              <span className="nav-result-icon">
                <MapPin size={15} />
              </span>
              <span className="nav-result-copy">
                <strong>{result.name}</strong>
                <span>{result.label}</span>
              </span>
              {result.distanceM !== undefined ? (
                <span className="nav-result-distance">{formatDistance(result.distanceM)}</span>
              ) : (
                <ChevronRight size={14} />
              )}
            </button>
          ))}

          {showBrowse ? (
            <>
              {nav.parkedAt ? (
                <button type="button" className="nav-parked-shortcut" onClick={() => void routeToParked()} data-testid="drive-search-parked">
                  <Car size={16} />
                  <span>
                    <strong>Where I parked</strong>
                    <small>
                      {nav.parkedAtLabel ?? 'Parked car'} · {formatDistance(nav.parkedDistanceM)}
                    </small>
                  </span>
                  <ChevronRight size={14} />
                </button>
              ) : null}
              <div className="nav-recent-title">RECENT DESTINATIONS</div>
              {nav.recent.length === 0 ? (
                <div className="nav-search-state">
                  No history yet. Searches stay on this device; nothing is uploaded.
                </div>
              ) : (
                nav.recent.map((recent) => (
                  <button
                    type="button"
                    key={recent.id}
                    className="nav-result"
                    onClick={() => void choose(recent)}
                  >
                    <span className="nav-result-icon">
                      <Clock size={14} />
                    </span>
                    <span className="nav-result-copy">
                      <strong>{recent.name}</strong>
                      <span>{recent.label}</span>
                    </span>
                    <ChevronRight size={14} />
                  </button>
                ))
              )}
            </>
          ) : null}
        </div>

        <div className="nav-search-foot">
          <span>
            <ShieldCheck size={11} /> Public OSM lookup · this query and route start are sent to
            Photon/OSRM. No account, no GreenWave history.
          </span>
          <span>ADVISORY ONLY</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function RouteOptions({
  nav,
  compact,
}: {
  nav: NavigationSnapshot;
  compact?: boolean;
}) {
  const runtime = getRuntime();
  if (nav.routeOptions.length <= 1) return null;
  return (
    <div className={classNames('nav-route-options', compact && 'compact')}>
      {nav.routeOptions.map((option: NavRouteOption, index) => (
        <button
          type="button"
          key={option.id}
          className={classNames('nav-route-option', index === nav.selectedRouteIndex && 'active')}
          onClick={() => runtime.selectNavRoute(index)}
          data-testid="nav-route-option"
        >
          <span className={classNames('nav-route-badge', option.badge === 'P2P CLEAR' && 'clear')}>
            {option.badge}
          </span>
          <strong>{formatMinutes(option.route.durationS)}</strong>
          <span>{formatDistance(option.route.distanceM)}</span>
          <span className={classNames('nav-route-risk', option.riskScore === 0 && 'safe')}>
            {option.hazardCount === 0 ? 'NO MESH HAZARDS' : `${option.hazardCount} HAZARDS`}
          </span>
          {option.recommended ? <span className="nav-route-rec">RECOMMENDED</span> : null}
        </button>
      ))}
    </div>
  );
}

function CameraSheet({ snapshot, onClose }: { snapshot: RuntimeSnapshot; onClose: () => void }) {
  const runtime = getRuntime();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const camera = snapshot.camera;

  useEffect(() => {
    runtime.attachCameraPreview(videoRef.current);
    return () => runtime.attachCameraPreview(null);
  }, [runtime, camera.active]);

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const start = async (): Promise<void> => {
    await runtime.startCamera();
    runtime.attachCameraPreview(videoRef.current);
  };

  return createPortal(
    <div className="nav-sheet-scrim" onClick={onClose}>
      <div className="nav-camera-sheet" onClick={(event) => event.stopPropagation()} data-testid="drive-camera-sheet">
        <div className="nav-sheet-head">
          <div>
            <span className="nav-kicker">
              <Camera size={11} /> LOCAL DASHCAM
            </span>
            <h2>Road evidence</h2>
          </div>
          <button type="button" className="nav-icon-btn" onClick={onClose} aria-label="Close camera" data-testid="drive-camera-close">
            <X size={17} />
          </button>
        </div>

        <div className={classNames('nav-camera-preview', camera.active && 'live')}>
          <video ref={videoRef} muted playsInline autoPlay />
          {!camera.active ? (
            <div className="nav-camera-placeholder">
              <CameraOff size={28} />
              <span>{camera.supported ? 'CAMERA OFF' : 'CAMERA UNSUPPORTED'}</span>
              <small>Nothing is recorded until you arm it.</small>
            </div>
          ) : (
            <div className="nav-camera-rec">
              <Dot tone="live" /> REC · {camera.bufferedSeconds}s LOOP
            </div>
          )}
          {camera.active ? (
            <div className="nav-camera-stamp">
              {camera.width}×{camera.height} · {camera.facingMode === 'environment' ? 'REAR' : 'FRONT'}
            </div>
          ) : null}
        </div>

        {camera.error ? (
          <div className="nav-search-error">
            <AlertTriangle size={13} /> {camera.error}
          </div>
        ) : null}

        <div className="nav-camera-actions">
          {!camera.active ? (
            <button type="button" className="btn btn-primary" onClick={() => void start()} data-testid="drive-camera-start">
              <Camera size={15} /> ARM 60s DASHCAM
            </button>
          ) : (
            <button type="button" className="btn btn-danger" onClick={() => runtime.stopCamera()} data-testid="drive-camera-stop">
              <Square size={13} /> STOP CAMERA
            </button>
          )}
          <button
            type="button"
            className="btn"
            onClick={() => void runtime.switchCameraFacing()}
            disabled={!camera.supported}
            data-testid="drive-camera-switch"
          >
            <RefreshCw size={14} /> FLIP
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => runtime.downloadCameraClip()}
            disabled={!camera.active}
            data-testid="drive-camera-download"
          >
            <Download size={14} /> SAVE 60s
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => runtime.captureCameraEvidence()}
            disabled={!camera.active}
          >
            <ShieldCheck size={14} /> FREEZE
          </button>
        </div>

        <div className="nav-camera-notes">
          <p>
            The camera stays on the phone. Clips are local WebM files, never uploaded. The camera is not a
            certified crash recorder and does not replace mirrors or attention.
          </p>
          <span>{camera.evidenceCount} FROZEN CLIP{camera.evidenceCount === 1 ? '' : 'S'}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function CameraPip({
  snapshot,
  onOpen,
}: {
  snapshot: RuntimeSnapshot;
  onOpen: () => void;
}) {
  const runtime = getRuntime();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    runtime.attachCameraPreview(videoRef.current);
    return () => runtime.attachCameraPreview(null);
  }, [runtime]);

  if (!snapshot.camera.active) return null;
  return (
    <button type="button" className="nav-camera-pip" onClick={onOpen} data-testid="nav-camera-pip">
      <video ref={videoRef} muted playsInline autoPlay />
      <span className="nav-camera-pip-rec">
        <Dot tone="live" /> REC {snapshot.camera.bufferedSeconds}s
      </span>
      <span className="nav-camera-pip-label">CAMERA</span>
    </button>
  );
}

function DriveSetup({ snapshot, onOpenDemo }: { snapshot: RuntimeSnapshot; onOpenDemo: () => void }) {
  const runtime = getRuntime();
  const install = usePwaInstall();
  const [consent, setConsent] = useState(false);
  const [internetMesh, setInternetMesh] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  const [installHelp, setInstallHelp] = useState<'ios' | 'manual' | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const drive = snapshot.drive;
  const nav = snapshot.nav;
  const geolocationSupported = typeof navigator !== 'undefined' && 'geolocation' in navigator;
  const canStart = geolocationSupported && consent && !drive.starting;
  const mapLat = nav.position?.lat ?? drive.lat ?? nav.parkedAt?.lat ?? null;
  const mapLon = nav.position?.lon ?? drive.lon ?? nav.parkedAt?.lon ?? null;
  const mapHeading = nav.headingDeg || drive.headingDeg || 0;
  const parkedLabel = nav.parkedAtLabel;

  const start = async (): Promise<void> => {
    if (!canStart) return;
    await runtime.startDrive(internetMesh);
  };

  const installApp = async (): Promise<void> => {
    const result = await install.promptInstall();
    if (result === 'guide' || result === 'unavailable') {
      setInstallHelp(install.isIos ? 'ios' : 'manual');
    }
  };

  return (
    <div className="cockpit-stage drive-setup-nav" data-testid="drive-setup">
      <div className="view-head">
        <div className="view-heading">
          <div className="view-kicker">
            <Navigation size={12} /> GREENWAVE NAV · LIVE DRIVE
          </div>
          <h1 className="view-title">
            Drive smarter. <span className="muted">Share safer.</span>
          </h1>
          <p className="view-sub">
            Real road routing, OSM speed limits, signed P2P hazard intelligence and a local 60-second
            camera + telemetry BlackBox. No ads, no account, no cloud trip upload.
          </p>
        </div>
        <div className="view-actions">
          <Badge tone={install.installed ? 'emerald' : 'cyan'}>
            <Smartphone size={10} /> {install.installed ? 'INSTALLED' : 'INSTALLABLE PWA'}
          </Badge>
          <button type="button" className="btn" onClick={onOpenDemo} data-testid="drive-open-demo">
            <Activity size={13} /> OPEN DEMO CORRIDOR
          </button>
        </div>
      </div>

      <div className="drive-setup-grid">
        <div className="drive-setup-main">
          <Panel className="drive-hero nav-hero">
            <div className="drive-hero-copy nav-hero-copy">
              <Badge tone="emerald">
                <Dot tone="live" /> REAL GPS · REAL OSRM ROUTES · P2P HAZARDS
              </Badge>
              <h2 className="drive-hero-title">
                Route the road.
                <br />
                <span>Own the evidence.</span>
              </h2>
              <p className="drive-hero-sub">
                Search a destination, compare routes scored against confirmed mesh hazards, then mount the
                phone and let Live Drive sign your speed, heading and reports into the local geohash mesh.
              </p>

              <button
                type="button"
                className="nav-destination-trigger"
                onClick={() => setSearchOpen(true)}
                data-testid="nav-search-open"
              >
                <Search size={17} />
                <span>
                  <small>DESTINATION</small>
                  <strong>{nav.destination?.name ?? 'Search an address or place'}</strong>
                </span>
                <ChevronRight size={16} />
              </button>

              {nav.routing ? (
                <div className="nav-route-loading">
                  <span className="nav-spinner" /> Finding the best road route…
                </div>
              ) : null}

              {nav.route && nav.progress ? (
                <div className="nav-setup-route" data-testid="nav-route-summary">
                  <div className="nav-setup-route-main">
                    <div>
                      <span>TO</span>
                      <strong>{nav.destination?.name ?? 'Destination'}</strong>
                    </div>
                    <div>
                      <span>DISTANCE</span>
                      <strong>{formatDistance(nav.route.distanceM)}</strong>
                    </div>
                    <div>
                      <span>TIME</span>
                      <strong>{formatMinutes(nav.route.durationS)}</strong>
                    </div>
                    <div>
                      <span>ARRIVE</span>
                      <strong>{formatClock(nav.progress.etaAt)}</strong>
                    </div>
                  </div>
                  <RouteOptions nav={nav} />
                  {nav.notice ? <p className="nav-notice">{nav.notice}</p> : null}
                </div>
              ) : null}

              {nav.error ? (
                <div className="rejection-banner critical" data-testid="drive-error">
                  <AlertTriangle size={12} /> {nav.error}
                </div>
              ) : null}

              <div className="drive-start-block">
                <label className="drive-consent" data-testid="drive-consent-label">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={(event) => setConsent(event.target.checked)}
                    data-testid="drive-consent"
                  />
                  <span>
                    I’m parked, the phone is mounted, and I understand my approximate location is shared
                    P2P with nearby GreenWave vehicles while Drive is active. Navigation searches send
                    the destination and route endpoints to public OSM services.
                  </span>
                </label>
                <label className="drive-internet-mesh" data-testid="drive-mesh-label">
                  <input
                    type="checkbox"
                    checked={internetMesh}
                    onChange={(event) => setInternetMesh(event.target.checked)}
                    data-testid="drive-internet-mesh"
                  />
                  <span>
                    Join internet peer discovery (WebRTC signaling) so phones in the same live geohash can
                    find each other. Telemetry stays P2P; no account. Disable for a local-only mesh.
                  </span>
                </label>
                <button
                  type="button"
                  className="btn btn-primary drive-start"
                  onClick={() => void start()}
                  disabled={!canStart}
                  data-testid="drive-start"
                >
                  <Play size={18} />{' '}
                  {drive.starting
                    ? 'REQUESTING SENSORS…'
                    : nav.route
                      ? 'START LIVE DRIVE · NAVIGATE'
                      : 'START LIVE DRIVE'}
                </button>
                {!geolocationSupported ? (
                  <div className="rejection-banner critical" data-testid="drive-error">
                    <AlertTriangle size={12} /> This browser does not expose geolocation. Use a supported
                    phone browser over HTTPS.
                  </div>
                ) : null}
                {drive.error ? (
                  <div className="rejection-banner critical" data-testid="drive-error">
                    <AlertTriangle size={12} /> {drive.error}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="drive-map-preview">
              {mapLat !== null || nav.route ? (
                <DriveMap
                  lat={mapLat}
                  lon={mapLon}
                  headingDeg={mapHeading}
                  route={nav.route}
                  routeProgress={nav.progress}
                  northUp={nav.mapNorthUp}
                  hazards={snapshot.hazards.map((hazard) => ({
                    id: hazard.id,
                    type: hazard.type,
                    lat: hazard.lat,
                    lon: hazard.lon,
                    severity: hazard.severity,
                  }))}
                  destination={
                    nav.destination
                      ? { lat: nav.destination.lat, lon: nav.destination.lon, label: nav.destination.name }
                      : null
                  }
                />
              ) : (
                <div className="drive-map-idle">
                  <div className="drive-map-idle-grid" />
                  <Navigation size={38} />
                  <strong>GPS READY ON START</strong>
                  <span>Search a destination to preview a real OSRM road route.</span>
                </div>
              )}
              <div className="drive-map-scrim" />
              <button
                type="button"
                className="drive-map-search"
                onClick={() => setSearchOpen(true)}
                data-testid="nav-search-open-map"
              >
                <Search size={15} /> {nav.destination?.name ?? 'SET DESTINATION'}
              </button>
              <div className="drive-map-caption">
                <span>
                  <MapPin size={11} /> {nav.position ? 'GPS READY' : 'GPS ON START'}
                </span>
                <span>
                  <Radio size={11} /> {snapshot.mesh.peers} PEERS
                </span>
                <span className={classNames(nav.route?.source === 'fallback' && 'warn')}>
                  {sourceLabel(nav)}
                </span>
              </div>
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead
              icon={<ShieldCheck size={14} />}
              title="Pre-Drive Checklist"
              sub="Permissions are requested only when you tap Start"
              right={<Badge tone={drive.wakeLock ? 'emerald' : 'default'}>SCREEN AWAKE</Badge>}
            />
            <div className="drive-permission-grid">
              <div className="drive-permission">
                <MapPin size={16} />
                <div>
                  <strong>Precise GPS</strong>
                  <span>Speed / heading / route progress</span>
                </div>
                <Badge
                  tone={
                    drive.gpsPermission === 'granted'
                      ? 'emerald'
                      : drive.gpsPermission === 'denied'
                        ? 'crimson'
                        : 'default'
                  }
                >
                  {permissionLabel(drive.gpsPermission)}
                </Badge>
              </div>
              <div className="drive-permission">
                <Gauge size={16} />
                <div>
                  <strong>Motion sensors</strong>
                  <span>IMU · G-force · cupholder screen</span>
                </div>
                <Badge
                  tone={
                    drive.imuAvailable
                      ? 'emerald'
                      : drive.imuPermission === 'denied'
                        ? 'amber'
                        : 'default'
                  }
                >
                  {drive.imuAvailable ? 'READY' : permissionLabel(drive.imuPermission)}
                </Badge>
              </div>
              <div className="drive-permission">
                <Camera size={16} />
                <div>
                  <strong>Camera dashcam</strong>
                  <span>Off by default · 60-second local loop</span>
                </div>
                <Badge tone={snapshot.camera.active ? 'emerald' : 'default'}>
                  {snapshot.camera.active ? 'RECORDING' : 'OFF'}
                </Badge>
              </div>
              <div className="drive-permission">
                <BatteryCharging size={16} />
                <div>
                  <strong>Screen wake lock</strong>
                  <span>Keeps the HUD awake while mounted</span>
                </div>
                <Badge tone={drive.wakeLock ? 'emerald' : 'default'}>
                  {drive.wakeLock ? 'ACTIVE' : 'ON START'}
                </Badge>
              </div>
              <div className="drive-permission">
                <Radio size={16} />
                <div>
                  <strong>Signed P2P mesh</strong>
                  <span>ECDSA mesh · no account</span>
                </div>
                <Badge tone="cyan">{snapshot.mesh.peers} PEERS</Badge>
              </div>
            </div>
            <div className="drive-safety-note">
              <AlertTriangle size={13} />
              <span>
                Drive Mode never replaces your eyes, mirrors or braking. Mount before moving; hazard
                buttons are for a passenger or parked use. Navigation voice is advisory only.
              </span>
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead
              icon={<Navigation size={14} />}
              title="Navigation & Evidence Stack"
              sub="What is real in this build"
              right={<Badge tone="amber">NO SPaT FEED</Badge>}
            />
            <div className="drive-capabilities nav-capabilities">
              <div>
                <CheckCircle2 size={14} />
                <span>
                  OpenStreetMap place search + OSRM road routes, with up to three alternatives and an
                  honest offline straight-line fallback.
                </span>
              </div>
              <div>
                <CheckCircle2 size={14} />
                <span>
                  Live OSM speed limits, over-speed awareness and spoken turn-by-turn guidance in the
                  browser.
                </span>
              </div>
              <div>
                <CheckCircle2 size={14} />
                <span>
                  Routes are scored against confirmed pothole, hydroplane and debris reports already
                  verified by the signed mesh.
                </span>
              </div>
              <div>
                <CheckCircle2 size={14} />
                <span>
                  Local camera dashcam, HUD telemetry loop, incident vault and combined ZIP evidence
                  export.
                </span>
              </div>
              <div className="off">
                <AlertTriangle size={14} />
                <span>
                  Search/routing speed limits are user-triggered public OSM lookups: your query and
                  route endpoints go to Photon/OSRM/Overpass. Signed V2V telemetry stays P2P and is
                  never uploaded.
                </span>
              </div>
              <div>
                <CheckCircle2 size={14} />
                <span>
                  Parked-car memory: the Back to Parked Car card remembers where this phone stopped and
                  can route you back by road.
                </span>
              </div>
              <div className="off">
                <AlertTriangle size={14} />
                <span>
                  No live traffic-light phases, no guaranteed congestion feed and no cloud account. GLOSA
                  remains a demo-corridor lab; live Drive shows NO SPaT.
                </span>
              </div>
            </div>
            {drive.startedAt ? (
              <div className="drive-session-recap">
                <span>LAST SESSION</span>
                <strong>
                  {(drive.distanceM / 1000).toFixed(2)} km · {formatElapsed(drive.elapsedMs)} ·{' '}
                  {Math.round(kmh(drive.maxSpeedMps))} km/h max
                </strong>
              </div>
            ) : null}
          </Panel>
        </div>

        <aside className="drive-setup-side">
          <Panel className="panel-pad install-card">
            <PanelHead
              icon={<Download size={14} />}
              title="Install GreenWave"
              sub="Home-screen app · works offline"
              right={
                <Badge tone={install.installed ? 'emerald' : 'cyan'}>
                  {install.installed ? 'READY' : 'PWA'}
                </Badge>
              }
            />
            <p className="drive-side-copy">
              Install to get a full-screen car app, a Drive shortcut, and offline boot from the home
              screen. The first online load caches the cockpit on the phone.
            </p>
            <button
              type="button"
              className="btn btn-primary install-button"
              onClick={() => void installApp()}
              data-testid="drive-install"
              disabled={install.installed}
            >
              {install.installed ? <CheckCircle2 size={14} /> : <Download size={14} />}
              {install.installed ? 'INSTALLED' : 'INSTALL APP'}
            </button>
            {installHelp === 'ios' ? (
              <div className="notice install-guide">
                <Share size={12} /> On iPhone: open this page in Safari, tap <strong>Share</strong>, then{' '}
                <strong>Add to Home Screen</strong>.
              </div>
            ) : null}
            {installHelp === 'manual' ? (
              <div className="notice install-guide">
                Open the browser menu and choose <strong>Install app</strong> or{' '}
                <strong>Add to Home Screen</strong>.
              </div>
            ) : null}
            <div className="drive-install-note">
              <Smartphone size={12} /> Android / iPhone · HTTPS required for GPS
            </div>
          </Panel>

          <Panel className="panel-pad nav-parked-card" data-testid="drive-parked">
            <PanelHead
              icon={<Car size={14} />}
              title="Back to Parked Car"
              sub="Driving route · local memory"
              right={<Badge tone={nav.parkedAt ? 'emerald' : 'default'}>{nav.parkedAt ? 'SAVED' : 'EMPTY'}</Badge>}
            />
            {nav.parkedAt ? (
              <>
                <div className="nav-parked-address">{parkedLabel ?? 'Where I parked'}</div>
                <div className="nav-parked-meta">
                  <span>{formatDistance(nav.parkedDistanceM)}</span>
                  <span>
                    {nav.parkedAt.lat.toFixed(5)}, {nav.parkedAt.lon.toFixed(5)}
                  </span>
                </div>
                <div className="nav-parked-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      void runtime.routeToParked();
                    }}
                    data-testid="drive-route-parked"
                  >
                    <Navigation size={13} /> ROUTE BACK
                  </button>
                  <button type="button" className="btn" onClick={() => runtime.forgetParkedCar()}>
                    FORGET
                  </button>
                </div>
              </>
            ) : (
              <p className="drive-side-copy">
                End a Live Drive and GreenWave remembers the last parked position on this device. No
                server, no plate, no account.
              </p>
            )}
          </Panel>

          <Panel className="panel-pad">
            <PanelHead icon={<Compass size={14} />} title="Mounted Cockpit" sub="Designed for portrait + landscape" />
            <div className="drive-layout-preview nav-layout-preview">
              <div className="drive-layout-speed">88</div>
              <div className="drive-layout-rail">
                <span />
                <span />
                <span />
              </div>
              <div className="drive-layout-meta">
                <span>MAP</span>
                <span>TURN</span>
                <span>LIMIT</span>
              </div>
            </div>
            <div className="drive-install-note">
              <ShieldCheck size={12} /> Advisory only · no braking or throttle control
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead icon={<Activity size={14} />} title="Need the Simulator?" sub="For passengers and demos" />
            <button
              type="button"
              className="btn btn-cyan"
              onClick={onOpenDemo}
              data-testid="drive-open-demo-secondary"
            >
              <Activity size={13} /> OPEN SWARM LAB
            </button>
          </Panel>
        </aside>
      </div>

      {searchOpen ? (
        <DriveSearch
          snapshot={snapshot}
          mode="setup"
          onClose={() => setSearchOpen(false)}
          onPicked={() => setSearchOpen(false)}
        />
      ) : null}
    </div>
  );
}

function AheadPanel({ nav }: { nav: NavigationSnapshot }) {
  const hazards: NavAheadHazard[] = nav.hazardsAhead;
  if (nav.route && hazards.length === 0) {
    return (
      <div className="nav-ahead-panel clear">
        <span className="nav-ahead-title">
          <ShieldCheck size={13} /> ROUTE CLEAR
        </span>
        <p>No confirmed mesh hazards on this corridor.</p>
      </div>
    );
  }
  if (!nav.route && hazards.length === 0) {
    return (
      <div className="nav-ahead-panel clear">
        <span className="nav-ahead-title">
          <Radio size={13} /> MESH LISTENING
        </span>
        <p>Confirmed peer hazards appear here with distance ahead.</p>
      </div>
    );
  }
  return (
    <div className="nav-ahead-panel">
      <span className="nav-ahead-title">
        <AlertTriangle size={13} /> AHEAD ON ROUTE
      </span>
      {hazards.slice(0, 3).map((hazard) => (
        <div key={hazard.id} className="nav-ahead-row">
          {hazardIcon(hazard.type)}
          <span>{hazard.message}</span>
          <strong>{formatDistance(hazard.distanceAheadM)}</strong>
        </div>
      ))}
    </div>
  );
}

function DriveActive({ snapshot }: { snapshot: RuntimeSnapshot }) {
  const runtime = getRuntime();
  const drive = snapshot.drive;
  const nav = snapshot.nav;
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const speed = drive.lat !== null ? Math.round(kmh(drive.speedMps)) : null;
  const synced = drive.gpsAt !== null && Date.now() - drive.gpsAt < 6_000;
  const moving = drive.speedMps > 2.5;
  const nextStep = nav.progress?.nextStep ?? null;
  const stepIndex = nav.route?.steps.findIndex((step) => step.id === nextStep?.id) ?? -1;
  const followingStep = stepIndex >= 0 ? nav.route?.steps[stepIndex + 1] ?? null : null;
  const limit = nav.speedLimitKmh;
  const overspeed = nav.overspeed;
  const peers = snapshot.convoyPeers.slice(0, 3);
  const liveHazards = snapshot.hazards.slice(0, 3);
  const mapLat = drive.lat ?? nav.position?.lat ?? null;
  const mapLon = drive.lon ?? nav.position?.lon ?? null;

  useEffect(() => {
    window.scrollTo(0, 0);
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, []);

  useEffect(() => {
    if (!confirmEnd) return;
    const timer = setTimeout(() => setConfirmEnd(false), 3_000);
    return () => clearTimeout(timer);
  }, [confirmEnd]);

  const end = (): void => {
    if (!confirmEnd) {
      setConfirmEnd(true);
      return;
    }
    runtime.stopDrive();
  };

  const openSearch = (): void => {
    if (moving) return;
    setSearchOpen(true);
  };

  const openCamera = (): void => {
    setCameraOpen(true);
  };

  return (
    <div className="drive-hud nav-hud" data-testid="drive-hud">
      <div className="nav-map-layer" data-testid="nav-map">
        {mapLat !== null || nav.route ? (
          <DriveMap
            lat={mapLat}
            lon={mapLon}
            headingDeg={drive.headingDeg || nav.headingDeg}
            route={nav.route}
            routeProgress={nav.progress}
            northUp={nav.mapNorthUp}
            hazards={snapshot.hazards.map((hazard) => ({
              id: hazard.id,
              type: hazard.type,
              lat: hazard.lat,
              lon: hazard.lon,
              severity: hazard.severity,
            }))}
            destination={
              nav.destination
                ? { lat: nav.destination.lat, lon: nav.destination.lon, label: nav.destination.name }
                : null
            }
          />
        ) : (
          <div className="drive-map-idle nav-map-idle">
            <div className="drive-map-idle-grid" />
            <MapPin size={40} />
            <strong>ACQUIRING GPS</strong>
            <span>Keep the phone mounted under open sky. The map and signed mesh start with a fix.</span>
          </div>
        )}
      </div>

      <header className="nav-topbar">
        <div className="drive-brand nav-brand">
          <Car size={18} />
          <strong>GREENWAVE</strong>
          <span>NAV</span>
        </div>
        <div className="nav-status-row">
          <Badge tone={synced ? 'emerald' : 'amber'}>
            <Dot tone={synced ? 'live' : 'amber'} /> {synced ? 'GPS LOCK' : 'ACQUIRING GPS'}
          </Badge>
          <span className="nav-status-pill">
            <MapPin size={11} /> {drive.accuracyM !== null ? `${Math.round(drive.accuracyM)} m` : '—'}
          </span>
          <span className="nav-status-pill">
            <Radio size={11} /> {snapshot.mesh.peers} peers
          </span>
          <span className={classNames('nav-status-pill', snapshot.camera.active && 'rec')}>
            <Camera size={11} /> {snapshot.camera.active ? `${snapshot.camera.bufferedSeconds}s REC` : 'CAM OFF'}
          </span>
          <span className={classNames('nav-status-pill', nav.route?.source === 'fallback' && 'warn')}>
            {sourceLabel(nav)}
          </span>
        </div>
        <div className="drive-top-actions nav-top-actions">
          <button
            type="button"
            className={classNames('nav-icon-btn', nav.voiceEnabled && 'active')}
            onClick={() => runtime.toggleNavVoice()}
            aria-label={nav.voiceEnabled ? 'Mute navigation voice' : 'Enable navigation voice'}
            data-testid="nav-voice"
          >
            {nav.voiceEnabled ? <Volume2 size={17} /> : <VolumeX size={17} />}
          </button>
          <button
            type="button"
            className={classNames('btn', confirmEnd && 'btn-danger')}
            onClick={end}
            data-testid="drive-end"
          >
            <Square size={12} /> {confirmEnd ? 'TAP AGAIN' : 'END DRIVE'}
          </button>
        </div>
      </header>

      <section className="nav-instruction-card" data-testid="nav-instruction">
        {nav.phase === 'arrived' ? (
          <div className="nav-instruction-main arrived">
            <span className="nav-turn-icon">
              <Flag size={34} />
            </span>
            <div>
              <span className="nav-instruction-kicker">DESTINATION REACHED</span>
              <strong className="nav-instruction-text">You have arrived.</strong>
              <span className="nav-instruction-sub">
                {nav.destination?.name ?? 'Destination'} · {formatDistance(nav.route?.distanceM)}
              </span>
            </div>
            <button type="button" className="btn" onClick={() => runtime.clearNavigation()} data-testid="nav-clear">
              CLEAR
            </button>
          </div>
        ) : nav.route && nav.progress ? (
          <div className="nav-instruction-main">
            <span className="nav-turn-icon">{maneuverIcon(nextStep)}</span>
            <div className="nav-turn-copy">
              <span className="nav-instruction-kicker">
                {nav.routing
                  ? 'RECALCULATING…'
                  : nav.phase === 'navigating'
                    ? 'NEXT MANEUVER'
                    : 'ROUTE READY'}
              </span>
              <strong className="nav-instruction-text" data-testid="nav-next">
                {nextStep?.instruction ?? 'Continue on route'}
              </strong>
              <span className="nav-instruction-sub">
                {followingStep ? `Then ${followingStep.instruction}` : nav.notice ?? 'Advisory only · obey signs'}
              </span>
            </div>
            <div className="nav-instruction-distance" data-testid="nav-distance">
              <strong>{formatDistance(nav.progress.distanceToNextM)}</strong>
              <span>{nextStep?.name || 'ON ROUTE'}</span>
            </div>
            {nav.phase === 'preview' ? (
              <button
                type="button"
                className="btn btn-primary nav-start-route"
                onClick={() => runtime.startNavigation()}
                data-testid="nav-start"
              >
                <Navigation size={14} /> START
              </button>
            ) : null}
          </div>
        ) : nav.route ? (
          <div className="nav-instruction-main no-route">
            <span className="nav-turn-icon">
              {nav.routing ? <span className="nav-spinner" /> : <Navigation size={30} />}
            </span>
            <div className="nav-turn-copy">
              <span className="nav-instruction-kicker">
                {nav.routing ? 'RECALCULATING' : 'ROUTE READY'}
              </span>
              <strong className="nav-instruction-text">
                {nav.routing ? 'Finding a new road route…' : 'Route ready to start.'}
              </strong>
              <span className="nav-instruction-sub">
                {nav.notice ?? 'Tap start when you are parked and ready.'}
              </span>
            </div>
            {!nav.routing ? (
              <button
                type="button"
                className="btn btn-primary nav-start-route"
                onClick={() => runtime.startNavigation()}
                data-testid="nav-start"
              >
                <Navigation size={14} /> START
              </button>
            ) : null}
          </div>
        ) : (
          <div className="nav-instruction-main no-route">
            <span className="nav-turn-icon">
              <Search size={32} />
            </span>
            <div className="nav-turn-copy">
              <span className="nav-instruction-kicker">NO DESTINATION</span>
              <strong className="nav-instruction-text">
                {moving ? 'Park to set a destination.' : 'Where do you want to go?'}
              </strong>
              <span className="nav-instruction-sub">
                {moving
                  ? 'Search unlocks below 9 km/h. Keep your eyes on the road.'
                  : 'Search is for a passenger or a parked car. Real OSRM routing, OSM speed limits, P2P hazards.'}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-primary nav-start-route"
              onClick={openSearch}
              disabled={moving}
              data-testid="nav-search-open"
            >
              <Search size={14} /> {moving ? 'PARK TO SEARCH' : 'SET DESTINATION'}
            </button>
          </div>
        )}
      </section>

      <AheadPanel nav={nav} />

      <div className="nav-speed-cluster">
        <div className="nav-live-label">
          <span className="dot live" /> LIVE GPS SPEED
        </div>
        <div className="nav-speed-row">
          <div className="nav-speed" data-testid="drive-speed">
            <strong>{speed ?? '—'}</strong>
            <span>KM/H</span>
          </div>
          <div className={classNames('nav-limit-sign', overspeed && 'overspeed')} data-testid="nav-speed-limit">
            <span>LIMIT</span>
            <strong>{limit !== null ? Math.round(limit) : '—'}</strong>
            <small>{limit !== null ? (nav.speedLimitSource === 'cached' ? 'OSM CACHED' : 'OSM') : 'NO DATA'}</small>
          </div>
        </div>
        <div className="nav-speed-caption">
          {drive.geohash.toUpperCase() || 'GEOHASH PENDING'} · {drive.headingDeg.toFixed(0)}°{' '}
          {cardinal(drive.headingDeg)}
          {nav.speedLimitRoad ? ` · ${nav.speedLimitRoad}` : ''}
        </div>
        {overspeed ? (
          <div className="nav-overspeed" data-testid="nav-overspeed">
            <AlertTriangle size={13} /> OVER LIMIT · SLOW DOWN
          </div>
        ) : null}
        {!synced ? (
          <div className="nav-alert amber" data-testid="drive-gps-warning">
            <MapPin size={13} /> Waiting for a precise GPS fix. Keep the phone under open sky.
          </div>
        ) : null}
      </div>

      <div className="nav-trip-card" data-testid="nav-trip">
        {nav.route && nav.progress ? (
          <>
            <div className="nav-trip-head">
              <span>TO {nav.destination?.name ?? 'DESTINATION'}</span>
              <span className={classNames('nav-risk-pill', nav.hazardsAhead.length === 0 && 'safe')}>
                {nav.hazardsAhead.length === 0 ? 'P2P CLEAR' : `${nav.hazardsAhead.length} MESH HAZARDS`}
              </span>
            </div>
            <div className="nav-trip-grid">
              <div>
                <span>ETA</span>
                <strong data-testid="nav-eta">{formatClock(nav.progress.etaAt)}</strong>
              </div>
              <div>
                <span>REMAINING</span>
                <strong>{formatDistance(nav.progress.remainingM)}</strong>
              </div>
              <div>
                <span>TIME</span>
                <strong>{formatMinutes(nav.progress.remainingS)}</strong>
              </div>
              <div>
                <span>DISTANCE</span>
                <strong>{formatDistance(nav.route.distanceM)}</strong>
              </div>
            </div>
            <div className="nav-progress-track">
              <i style={{ width: `${Math.max(2, Math.min(100, nav.progress.progress * 100))}%` }} />
            </div>
            <div className="nav-trip-foot">
              <span>{nav.notice ?? (nav.route.source === 'osrm' ? 'OSRM ROAD ROUTE' : 'STRAIGHT-LINE FALLBACK')}</span>
              <button type="button" className="nav-text-btn" onClick={() => runtime.clearNavigation()} data-testid="nav-clear-route">
                CLEAR ROUTE
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="nav-trip-head">
              <span>LIVE SESSION</span>
              <span className="nav-risk-pill safe">{peers.length > 0 ? `${peers.length} PEERS` : 'MESH LISTENING'}</span>
            </div>
            <div className="nav-trip-grid">
              <div>
                <span>SESSION</span>
                <strong>{formatElapsed(drive.elapsedMs)}</strong>
              </div>
              <div>
                <span>DISTANCE</span>
                <strong>{(drive.distanceM / 1000).toFixed(2)} km</strong>
              </div>
              <div>
                <span>MAX</span>
                <strong>{Math.round(kmh(drive.maxSpeedMps))} km/h</strong>
              </div>
              <div>
                <span>PACKETS</span>
                <strong>{drive.packetsSent}</strong>
              </div>
            </div>
            <div className="nav-trip-foot">
              <span>{snapshot.mesh.path.toUpperCase()} · {snapshot.mesh.room}</span>
              <span>{snapshot.camera.active ? 'CAMERA BUFFER ACTIVE' : 'CAMERA OFF'}</span>
            </div>
          </>
        )}
      </div>

      <div className="nav-quick-rail">
        <button
          type="button"
          className={classNames('nav-quick-btn', nav.voiceEnabled && 'active')}
          onClick={() => runtime.toggleNavVoice()}
          data-testid="nav-voice-rail"
          aria-label="Toggle voice guidance"
        >
          {nav.voiceEnabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
          <span>VOICE</span>
        </button>
        <button
          type="button"
          className={classNames('nav-quick-btn', nav.mapNorthUp && 'active')}
          onClick={() => runtime.toggleNavNorthUp()}
          data-testid="nav-north"
          aria-label="Toggle map north-up"
        >
          <Compass size={18} />
          <span>NORTH</span>
        </button>
        <button
          type="button"
          className="nav-quick-btn"
          onClick={openCamera}
          disabled={moving}
          data-testid="nav-camera"
          aria-label={moving ? 'Park to change camera' : 'Open camera'}
        >
          <Camera size={18} />
          <span>CAMERA</span>
        </button>
        <button
          type="button"
          className="nav-quick-btn"
          onClick={() => runtime.captureManualIncident()}
          data-testid="nav-evidence"
          aria-label="Capture evidence"
        >
          <ShieldCheck size={18} />
          <span>EVIDENCE</span>
        </button>
        <button
          type="button"
          className="nav-quick-btn"
          onClick={openSearch}
          disabled={moving}
          data-testid="nav-search-rail"
          aria-label="Search destination"
        >
          <Search size={18} />
          <span>SEARCH</span>
        </button>
      </div>

      <div className="nav-hazard-dock">
        <span className="nav-hazard-label">
          <AlertTriangle size={11} /> SHARE HAZARD · PARKED / PASSENGER
        </span>
        <div className="nav-hazard-actions">
          <button
            type="button"
            className="drive-hazard-btn pothole"
            onClick={() => runtime.reportDriveHazard('pothole')}
            data-testid="drive-report-pothole"
          >
            <CircleDot size={18} />
            <span>POTHOLE</span>
          </button>
          <button
            type="button"
            className="drive-hazard-btn hydro"
            onClick={() => runtime.reportDriveHazard('hydroplane')}
            data-testid="drive-report-hydroplane"
          >
            <Droplets size={18} />
            <span>HYDROPLANE</span>
          </button>
          <button
            type="button"
            className="drive-hazard-btn debris"
            onClick={() => runtime.reportDriveHazard('debris')}
            data-testid="drive-report-debris"
          >
            <AlertTriangle size={18} />
            <span>DEBRIS</span>
          </button>
        </div>
      </div>

      {snapshot.camera.active && !cameraOpen ? (
        <CameraPip
          snapshot={snapshot}
          onOpen={() => {
            if (!moving) setCameraOpen(true);
          }}
        />
      ) : null}

      <div className="nav-sensor-strip">
        <span>
          <Gauge size={11} /> {drive.motion.gForce.toFixed(2)}g
        </span>
        <span>
          <Activity size={11} /> {drive.imuAvailable ? 'IMU LIVE' : 'IMU N/A'}
        </span>
        <span>
          <Radio size={11} /> {snapshot.mesh.path.toUpperCase()}
        </span>
        <span>
          <ShieldCheck size={11} /> {drive.packetsSent} SIGNED
        </span>
        <span className="nav-sensor-warn">
          <AlertTriangle size={11} /> NO SPaT · ADVISORY ONLY
        </span>
      </div>

      {liveHazards.length > 0 ? (
        <div className="nav-live-hazard-toast">
          <AlertTriangle size={12} />
          <span>{liveHazards[0].message}</span>
          <strong>{liveHazards[0].distanceM} m</strong>
        </div>
      ) : null}

      <footer className="nav-footer">
        <span>ADVISORY ONLY · OBEY ROAD SIGNS · MOUNT BEFORE DRIVING</span>
        <span>OSM/OSRM · ECDSA P-256 · NO CLOUD ACCOUNT</span>
      </footer>

      {searchOpen ? (
        <DriveSearch
          snapshot={snapshot}
          mode="hud"
          onClose={() => setSearchOpen(false)}
          onPicked={() => setSearchOpen(false)}
        />
      ) : null}
      {cameraOpen ? <CameraSheet snapshot={snapshot} onClose={() => setCameraOpen(false)} /> : null}
    </div>
  );
}

export function DriveView({
  snapshot,
  onOpenDemo,
}: {
  snapshot: RuntimeSnapshot;
  onOpenDemo: () => void;
}) {
  if (snapshot.drive.active) return <DriveActive snapshot={snapshot} />;
  return <DriveSetup snapshot={snapshot} onOpenDemo={onOpenDemo} />;
}
