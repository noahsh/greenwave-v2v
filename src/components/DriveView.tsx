import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BatteryCharging,
  Car,
  CheckCircle2,
  CircleDot,
  Compass,
  Download,
  Droplets,
  Gauge,
  MapPin,
  Navigation,
  Play,
  Radio,
  Share,
  ShieldCheck,
  Smartphone,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { RuntimeSnapshot } from '../core/types';
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { usePwaInstall } from '../hooks/usePwaInstall';
import { Badge, Dot, Panel, PanelHead } from './ui';
import { classNames, kmh } from '../lib/format';

const cardinal = (heading: number): string => {
  const directions = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return directions[Math.round(((heading % 360) + 360) % 360 / 45) % 8];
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

function DriveSetup({ snapshot, onOpenDemo }: { snapshot: RuntimeSnapshot; onOpenDemo: () => void }) {
  const runtime = getRuntime();
  const install = usePwaInstall();
  const [consent, setConsent] = useState(false);
  const [internetMesh, setInternetMesh] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  const [installHelp, setInstallHelp] = useState<'ios' | 'manual' | null>(null);
  const drive = snapshot.drive;
  const geolocationSupported = typeof navigator !== 'undefined' && 'geolocation' in navigator;
  const canStart = geolocationSupported && consent && !drive.starting;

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
    <div className="cockpit-stage drive-setup" data-testid="drive-setup">
      <div className="view-head">
        <div className="view-heading">
          <div className="view-kicker">
            <Car size={12} /> LIVE DRIVE · CAR MODE
          </div>
          <h1 className="view-title">
            Your car. <span className="muted">Your mesh.</span>
          </h1>
          <p className="view-sub">
            Sign the road from your phone: live speed, heading, G-force, 60-second evidence loop and a
            private P2P hazard bubble around the car. No cloud account, no paid backend.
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
          <Panel className="drive-hero">
            <div className="drive-hero-copy">
              <Badge tone="emerald">
                <Dot tone="live" /> REAL SENSORS · SIGNED MESH
              </Badge>
              <h2 className="drive-hero-title">
                Mount. Tap.
                <br />
                <span>Drive.</span>
              </h2>
              <p className="drive-hero-sub">
                Start with the phone already mounted and the car parked. Drive Mode locks the HUD,
                wakes the screen, watches GPS + motion sensors and signs your telemetry into the
                local geohash mesh.
              </p>
              <div className="drive-start-block">
                <label className="drive-consent" data-testid="drive-consent-label">
                  <input
                    type="checkbox"
                    checked={consent}
                    onChange={(event) => setConsent(event.target.checked)}
                    data-testid="drive-consent"
                  />
                  <span>
                    I’m parked, the phone is mounted, and I understand my approximate location is
                    shared P2P with nearby GreenWave vehicles while Drive is active.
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
                    Join internet peer discovery (WebRTC signaling) so phones in the same live geohash
                    can find each other. Telemetry stays P2P; no account. Disable to use local mesh only.
                  </span>
                </label>
                <button
                  type="button"
                  className="btn btn-primary drive-start"
                  onClick={() => void start()}
                  disabled={!canStart}
                  data-testid="drive-start"
                >
                  <Play size={18} /> {drive.starting ? 'REQUESTING SENSORS…' : 'START LIVE DRIVE'}
                </button>
                {!geolocationSupported ? (
                  <div className="rejection-banner critical" data-testid="drive-error">
                    <AlertTriangle size={12} /> This browser does not expose geolocation. Use a
                    supported phone browser over HTTPS.
                  </div>
                ) : null}
                {drive.error ? (
                  <div className="rejection-banner critical" data-testid="drive-error">
                    <AlertTriangle size={12} /> {drive.error}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="drive-road-art" aria-hidden="true">
              <div className="drive-road-horizon" />
              <div className="drive-road-lines" />
              <div className="drive-road-car">
                <Car size={40} />
              </div>
              <div className="drive-road-badge">
                <span>GEOHASH</span>
                <strong>{drive.geohash || 'AWAITING GPS'}</strong>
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
                  <span>Speed / heading / geohash</span>
                </div>
                <Badge tone={drive.gpsPermission === 'granted' ? 'emerald' : drive.gpsPermission === 'denied' ? 'crimson' : 'default'}>
                  {permissionLabel(drive.gpsPermission)}
                </Badge>
              </div>
              <div className="drive-permission">
                <Gauge size={16} />
                <div>
                  <strong>Motion sensors</strong>
                  <span>IMU · G-force · cupholder screen</span>
                </div>
                <Badge tone={drive.imuAvailable ? 'emerald' : drive.imuPermission === 'denied' ? 'amber' : 'default'}>
                  {drive.imuAvailable ? 'READY' : permissionLabel(drive.imuPermission)}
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
                Drive Mode never replaces your eyes, mirrors or braking. Mount before moving; use
                hazard buttons only when parked or as a passenger.
              </span>
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead
              icon={<Gauge size={14} />}
              title="What Works Live"
              sub="Honest capability map for a real car"
              right={<Badge tone="amber">NO SPaT FEED</Badge>}
            />
            <div className="drive-capabilities">
              <div>
                <CheckCircle2 size={14} />
                <span>Live GPS speed, heading, distance and signed geohash heartbeats</span>
              </div>
              <div>
                <CheckCircle2 size={14} />
                <span>IMU G-force, impact detection and cupholder false-alarm rejection</span>
              </div>
              <div>
                <CheckCircle2 size={14} />
                <span>60-second evidence loop, auto hard-brake incidents and signed hazard reports</span>
              </div>
              <div>
                <CheckCircle2 size={14} />
                <span>Convoy distances and nearby signed vehicles</span>
              </div>
              <div className="off">
                <AlertTriangle size={14} />
                <span>
                  No live green-light advisory until a city SPaT feed or cooperative signal-learning
                  source exists. Demo corridor still has GLOSA.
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
              right={<Badge tone={install.installed ? 'emerald' : 'cyan'}>{install.installed ? 'READY' : 'PWA'}</Badge>}
            />
            <p className="drive-side-copy">
              Install to get a full-screen car app, a Drive shortcut, and offline boot from the
              home screen. The first online load caches the map and cockpit on the phone.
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
                <Share size={12} /> On iPhone: open this page in Safari, tap <strong>Share</strong>,
                then <strong>Add to Home Screen</strong>.
              </div>
            ) : null}
            {installHelp === 'manual' ? (
              <div className="notice install-guide">
                Open the browser menu and choose <strong>Install app</strong> or{' '}
                <strong>Add to Home Screen</strong>.
              </div>
            ) : null}
            <div className="drive-install-note">
              <Smartphone size={12} /> Android / iPhone · install once, drive offline
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead icon={<Compass size={14} />} title="In-Car Layout" sub="Designed for a mounted phone" />
            <div className="drive-layout-preview">
              <div className="drive-layout-speed">88</div>
              <div className="drive-layout-rail">
                <span />
                <span />
                <span />
              </div>
              <div className="drive-layout-meta">
                <span>LIVE GPS</span>
                <span>G-FORCE</span>
                <span>HAZARD</span>
              </div>
            </div>
            <div className="drive-install-note">
              <ShieldCheck size={12} /> Advisory only · no braking or throttle control
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead icon={<Activity size={14} />} title="Need the Simulator?" sub="For passengers and demos" />
            <button type="button" className="btn btn-cyan" onClick={onOpenDemo} data-testid="drive-open-demo-secondary">
              <Activity size={13} /> OPEN SWARM LAB
            </button>
          </Panel>
        </aside>
      </div>
    </div>
  );
}

function DriveActive({ snapshot }: { snapshot: RuntimeSnapshot }) {
  const runtime = getRuntime();
  const drive = snapshot.drive;
  const [confirmEnd, setConfirmEnd] = useState(false);
  const speed = drive.lat !== null ? Math.round(kmh(drive.speedMps)) : null;
  const g = drive.motion;
  const ballX = 100 + Math.max(-1.5, Math.min(1.5, g.lateralG)) * 46;
  const ballY = 100 - Math.max(-1.5, Math.min(1.5, g.longitudinalG)) * 46;
  const synced = drive.gpsAt !== null && Date.now() - drive.gpsAt < 6_000;
  const peers = snapshot.convoyPeers.slice(0, 4);
  const liveHazards = snapshot.hazards.slice(0, 2);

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

  return (
    <div className={classNames('drive-hud', drive.phase === 'waiting-gps' && 'waiting')} data-testid="drive-hud">
      <header className="drive-topbar">
        <div className="drive-brand">
          <Car size={18} />
          <strong>GREENWAVE</strong>
          <span>LIVE DRIVE</span>
        </div>
        <div className="drive-live-status">
          <Badge tone={synced ? 'emerald' : 'amber'}>
            <Dot tone={synced ? 'live' : 'amber'} /> {synced ? 'GPS LOCK' : 'ACQUIRING GPS'}
          </Badge>
          <span className="drive-top-stat">
            <MapPin size={12} /> {drive.accuracyM !== null ? `${Math.round(drive.accuracyM)} m` : '—'}
          </span>
          <span className="drive-top-stat">
            <Radio size={12} /> {snapshot.mesh.peers} peers
          </span>
          <span className="drive-top-stat">
            <ShieldCheck size={12} /> {drive.wakeLock ? 'AWAKE' : 'WAKE N/A'}
          </span>
        </div>
        <div className="drive-top-actions">
          <button
            type="button"
            className="icon-button"
            onClick={() => void runtime.toggleAudio()}
            aria-label={snapshot.audio.enabled ? 'Mute sonar' : 'Enable sonar'}
          >
            {snapshot.audio.enabled ? <Volume2 /> : <VolumeX />}
          </button>
          <button
            type="button"
            className={classNames('btn', confirmEnd && 'btn-danger')}
            onClick={end}
            data-testid="drive-end"
          >
            <Square size={12} /> {confirmEnd ? 'TAP AGAIN TO END' : 'END DRIVE'}
          </button>
        </div>
      </header>

      <main className="drive-main">
        <section className="drive-speed-panel">
          <div className="drive-live-label">
            <span className="dot live" /> LIVE GPS SPEED
          </div>
          <div className="drive-speed" data-testid="drive-speed">
            {speed ?? '—'}
            <span>KM/H</span>
          </div>
          <div className="drive-speed-caption">
            {drive.geohash.toUpperCase() || 'GEOHASH PENDING'} · {drive.headingDeg.toFixed(0)}°{' '}
            {cardinal(drive.headingDeg)}
          </div>
          <div className="drive-status-grid">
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
          {!synced ? (
            <div className="drive-alert amber" data-testid="drive-gps-warning">
              <MapPin size={14} />
              {drive.error ?? 'Waiting for a precise GPS fix. Keep the phone mounted under open sky.'}
            </div>
          ) : null}
          {drive.imuPermission === 'denied' ? (
            <div className="drive-alert amber">
              <Gauge size={14} /> Motion access blocked. GPS V2V and BlackBox still work; G-force is
              unavailable.
            </div>
          ) : null}
        </section>

        <aside className="drive-side">
          <div className="drive-card drive-compass-card">
            <div className="drive-card-label">
              <Compass size={13} /> HEADING
            </div>
            <div className="drive-compass">
              <div
                className="drive-compass-needle"
                style={{ transform: `rotate(${drive.headingDeg}deg)` }}
              >
                <Navigation size={28} />
              </div>
              <strong>
                {drive.headingDeg.toFixed(0)}° <span>{cardinal(drive.headingDeg)}</span>
              </strong>
            </div>
          </div>
          <div className="drive-card drive-g-card">
            <div className="drive-card-label">
              <Gauge size={13} /> G-FORCE
            </div>
            <div className="drive-g-wrap">
              <svg viewBox="0 0 200 200" aria-hidden="true">
                <circle cx="100" cy="100" r="92" fill="rgba(0,245,155,.02)" stroke="rgba(255,255,255,.08)" />
                <circle cx="100" cy="100" r="58" fill="none" stroke="rgba(255,255,255,.06)" strokeDasharray="2 5" />
                <circle cx="100" cy="100" r="26" fill="none" stroke="rgba(255,255,255,.06)" />
                <line x1="100" y1="10" x2="100" y2="190" stroke="rgba(255,255,255,.07)" />
                <line x1="10" y1="100" x2="190" y2="100" stroke="rgba(255,255,255,.07)" />
                <circle cx={ballX} cy={ballY} r="14" fill="var(--emerald)" opacity=".14" />
                <circle cx={ballX} cy={ballY} r="6" fill="var(--emerald)" />
              </svg>
              <div>
                <strong>{g.gForce.toFixed(2)}g</strong>
                <span>LONG {g.longitudinalG.toFixed(2)}g</span>
                <span>LAT {g.lateralG.toFixed(2)}g</span>
              </div>
            </div>
          </div>
          <div className="drive-card drive-health-card">
            <div className="drive-card-label">
              <Activity size={13} /> SENSOR HEALTH
            </div>
            <div className="drive-health-row">
              <span>GPS</span>
              <Badge tone={synced ? 'emerald' : 'amber'}>{synced ? 'LIVE' : 'WAIT'}</Badge>
            </div>
            <div className="drive-health-row">
              <span>IMU</span>
              <Badge tone={drive.imuAvailable ? 'emerald' : 'amber'}>
                {drive.imuAvailable ? 'LIVE' : 'NO DATA'}
              </Badge>
            </div>
            <div className="drive-health-row">
              <span>MESH</span>
              <Badge tone={snapshot.mesh.peers > 0 ? 'cyan' : 'default'}>
                {snapshot.mesh.peers} PEERS
              </Badge>
            </div>
            <div className="drive-health-row">
              <span>SPaT</span>
              <Badge tone="default">NO FEED</Badge>
            </div>
          </div>
        </aside>

        <section className="drive-bottom">
          <div className="drive-hazard-panel">
            <div className="drive-card-label">
              <AlertTriangle size={13} /> SHARE A ROAD HAZARD
            </div>
            <div className="drive-hazard-actions">
              <button
                type="button"
                className="drive-hazard-btn pothole"
                onClick={() => runtime.reportDriveHazard('pothole')}
                data-testid="drive-report-pothole"
              >
                <CircleDot />
                <span>POTHOLE</span>
              </button>
              <button
                type="button"
                className="drive-hazard-btn hydro"
                onClick={() => runtime.reportDriveHazard('hydroplane')}
                data-testid="drive-report-hydroplane"
              >
                <Droplets />
                <span>HYDROPLANE</span>
              </button>
              <button
                type="button"
                className="drive-hazard-btn debris"
                onClick={() => runtime.reportDriveHazard('debris')}
                data-testid="drive-report-debris"
              >
                <AlertTriangle />
                <span>DEBRIS</span>
              </button>
            </div>
            <small>Parked or passenger only · ECDSA-signed to nearby vehicles</small>
          </div>
          <div className="drive-card drive-convoy-card">
            <div className="drive-card-label">
              <Radio size={13} /> CONVOY / PEERS
            </div>
            {peers.length === 0 ? (
              <div className="drive-empty">No signed peers in this geohash yet.</div>
            ) : (
              <div className="drive-peers">
                {peers.map((peer) => (
                  <div key={peer.id}>
                    <span>{peer.label}</span>
                    <strong>
                      {peer.distanceM >= 1000
                        ? `${(peer.distanceM / 1000).toFixed(1)} km`
                        : `${peer.distanceM} m`}
                    </strong>
                  </div>
                ))}
              </div>
            )}
            <div className="drive-install-note">
              <Radio size={11} /> {snapshot.mesh.path.toUpperCase()} · {snapshot.mesh.room}
            </div>
          </div>
          <div className="drive-card drive-blackbox-card">
            <div className="drive-card-label">
              <BatteryCharging size={13} /> BLACKBOX
            </div>
            <div className="drive-blackbox-state">
              <span className="dot live" />
              <strong>{snapshot.recording.active ? 'RECORDING' : 'STANDBY'}</strong>
              <span>{snapshot.recording.bufferedSeconds}s loop</span>
            </div>
            <div className="drive-blackbox-state">
              <span className="drive-blackbox-count">{snapshot.incidents.length}</span>
              <span>incidents vaulted</span>
            </div>
            <button
              type="button"
              className="btn btn-danger btn-tiny"
              onClick={() => runtime.captureManualIncident()}
            >
              CAPTURE EVIDENCE
            </button>
          </div>
          <div className="drive-card drive-live-hazard-card">
            <div className="drive-card-label">
              <ShieldCheck size={13} /> RECENT HAZARDS
            </div>
            {liveHazards.length === 0 ? (
              <div className="drive-empty">No confirmed live hazards. The mesh is listening.</div>
            ) : (
              liveHazards.map((hazard) => (
                <div key={hazard.id} className="drive-hazard-line">
                  <AlertTriangle size={12} />
                  <span>{hazard.message}</span>
                  <strong>{hazard.distanceM} m</strong>
                </div>
              ))
            )}
          </div>
        </section>
      </main>

      <footer className="drive-footer">
        <span>ADVISORY ONLY · OBEY ROAD SIGNS · MOUNT BEFORE DRIVING</span>
        <span>
          NO SPaT FEED · GLOSA OFFLINE · ECDSA P-256 · {drive.motion.falseAlarmRejected ? 'CUPHOLDER REJECTED' : 'IMU SCREEN ACTIVE'}
        </span>
      </footer>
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
