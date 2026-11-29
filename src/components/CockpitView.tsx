import { useEffect, useRef } from 'react';
import {
  AlertTriangle,
  BatteryCharging,
  Bike,
  Camera,
  CircleDot,
  Crosshair,
  Eye,
  Gauge,
  KeyRound,
  Lock,
  Radio,
  ScanLine,
  Shield,
  Target,
  Zap,
} from 'lucide-react';
import type { RuntimeSnapshot } from '../core/types';
type Snapshot = RuntimeSnapshot;
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { Badge, Dot, EmptyState, Panel, PanelHead, Readout } from './ui';
import { classNames, countdown, g, kmh, phaseColor, phaseLabel, secondsLabel, shortHex, timeAgo } from '../lib/format';

function drawLoopHud(canvas: HTMLCanvasElement, snapshot: RuntimeSnapshot): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const speed = kmh(snapshot.vehicle.speedMps);
  const target = kmh(snapshot.glosa.targetSpeedMps);
  const gradient = ctx.createLinearGradient(0, 0, w, h);
  gradient.addColorStop(0, '#061014');
  gradient.addColorStop(0.55, '#05090e');
  gradient.addColorStop(1, '#07171a');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(0,245,155,0.08)';
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 40) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let y = 0; y < h; y += 40) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  ctx.fillStyle = 'rgba(0,245,155,0.14)';
  ctx.beginPath();
  ctx.moveTo(w * 0.5, h * 0.4);
  ctx.lineTo(w * 0.18, h);
  ctx.lineTo(w * 0.82, h);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,245,155,0.45)';
  ctx.lineWidth = 2;
  for (let i = 0; i < 7; i++) {
    const t = i / 7;
    const y = h * 0.45 + t * t * h * 0.55;
    const width = 30 + t * 280;
    ctx.beginPath();
    ctx.moveTo(w / 2 - width / 2, y);
    ctx.lineTo(w / 2 + width / 2, y);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.25)';
  ctx.setLineDash([10, 12]);
  ctx.beginPath();
  ctx.moveTo(w / 2, h * 0.45);
  ctx.lineTo(w / 2, h);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = '#00F59B';
  ctx.font = '700 13px "Cascadia Code", monospace';
  ctx.fillText('GREENWAVE // LOOP BLACKBOX', 20, 28);
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = '500 10px "Cascadia Code", monospace';
  ctx.fillText(new Date(Date.now()).toISOString().replace('T', ' ').slice(0, 19), 20, 45);

  ctx.fillStyle = snapshot.recording.active ? '#FF2A55' : 'rgba(255,255,255,0.3)';
  ctx.beginPath();
  ctx.arc(w - 84, 24, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.font = '600 9px "Cascadia Code", monospace';
  ctx.fillText(snapshot.recording.active ? 'REC 60s' : 'STANDBY', w - 72, 28);

  ctx.fillStyle = 'rgba(255,255,255,0.95)';
  ctx.font = '600 82px "Cascadia Code", monospace';
  ctx.fillText(String(speed), 22, h - 54);
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.font = '600 15px "Cascadia Code", monospace';
  ctx.fillText('KM/H', 26, h - 30);

  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.font = '600 9px "Cascadia Code", monospace';
  ctx.fillText('GLOSA TARGET', w - 22, h - 76);
  ctx.fillStyle = '#00F59B';
  ctx.font = '600 36px "Cascadia Code", monospace';
  ctx.fillText(`${target}`, w - 22, h - 44);
  ctx.fillStyle = 'rgba(0,245,155,0.55)';
  ctx.font = '600 9px "Cascadia Code", monospace';
  ctx.fillText(`${snapshot.glosa.message} · ${snapshot.glosa.greensAhead} GREENS`, w - 22, h - 26);
  ctx.textAlign = 'left';

  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  froundRect(ctx, w / 2 - 100, 18, 200, 26, 6);
  ctx.fill();
  ctx.fillStyle = snapshot.glosa.phase === 'green' ? '#00F59B' : snapshot.glosa.phase === 'red' ? '#FF2A55' : '#FFB020';
  ctx.font = '600 10px "Cascadia Code", monospace';
  ctx.textAlign = 'center';
  ctx.fillText(`GLOSA · ${snapshot.glosa.greensAhead} GREENS AHEAD`, w / 2, 35);
  ctx.textAlign = 'left';
}

function froundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + width, y, x + width, y + height, radius);
  ctx.arcTo(x + width, y + height, x, y + height, radius);
  ctx.arcTo(x, y + height, x, y, radius);
  ctx.arcTo(x, y, x + width, y, radius);
  ctx.closePath();
}

function SpeedPanel({
  snapshot,
  children,
}: {
  snapshot: Snapshot;
  children?: React.ReactNode;
}) {
  const speed = kmh(snapshot.vehicle.speedMps);
  const speedDelta = (snapshot.vehicle.speedMps - 25) * 3.6;
  return (
    <Panel className="hero-speed live-scan">
      <div className="speed-left">
        <div className="speed-tagline">
          <span className="dot live" />
          <span>{snapshot.simRunning ? 'SIM CORRIDOR · PACIFIC HWY' : 'COCKPIT'}</span>
          <span className="muted">·</span>
          <span>{snapshot.vehicle.name.toUpperCase()}</span>
        </div>
        <div className="speed-main">
          <span className="speed-value" data-testid="cockpit-speed">
            {speed}
          </span>
          <div className="speed-unit">
            <span>KM/H</span>
            <strong>{speedDelta >= 0 ? '+' : ''}{speedDelta.toFixed(1)}</strong>
          </div>
        </div>
        <div className="speed-meta">
          <div className="speed-meta-item">
            <span>SPEED LIMIT</span>
            <strong>90</strong>
          </div>
          <div className="speed-meta-item">
            <span>NEXT SIGNAL</span>
            <strong>{snapshot.glosa.distanceM > 0 ? `${(snapshot.glosa.distanceM / 1000).toFixed(2)} KM` : '—'}</strong>
          </div>
          <div className="speed-meta-item">
            <span>ETA WINDOW</span>
            <strong>{snapshot.glosa.etaMs > 0 ? secondsLabel(snapshot.glosa.etaMs) : '—'}</strong>
          </div>
          <div className="gear-display">
            <div className="gear-box">D</div>
            <div className="speed-meta-item">
              <span>IMU</span>
              <strong style={{ color: snapshot.motion.impactDetected ? 'var(--crimson)' : 'var(--emerald)' }}>
                {snapshot.motion.impactDetected ? 'IMPACT' : 'NOMINAL'}
              </strong>
            </div>
          </div>
        </div>
      </div>
      {children}
    </Panel>
  );
}

function GlosaRibbon({ snapshot }: { snapshot: Snapshot }) {
  const target = kmh(snapshot.glosa.targetSpeedMps);
  const current = kmh(snapshot.glosa.currentSpeedMps);
  const phase = snapshot.glosa.phase;
  const remaining =
    phase === 'green'
      ? snapshot.glosa.greenWindowMs
      : phase === 'red'
        ? snapshot.glosa.timeToGreenMs
        : 0;
  const tone = snapshot.glosa.locked ? 'emerald' : phase === 'red' ? 'crimson' : 'cyan';
  return (
    <div className="ribbon" data-testid="glosa-ribbon" data-tone={tone}>
      <div className="ribbon-top">
        <div className="ribbon-kicker">
          <WavesIcon />
          GLOSA · GREEN-WAVE SOLVER
        </div>
        <Badge tone={snapshot.glosa.locked ? 'emerald' : phase === 'red' ? 'crimson' : 'cyan'} data-testid="glosa-lock">
          {snapshot.glosa.locked ? <Lock size={10} /> : <Target size={10} />}
          {snapshot.glosa.locked ? 'LOCKED' : `${Math.round(snapshot.glosa.confidence * 100)}% CONF`}
        </Badge>
      </div>
      <div className="ribbon-main">
        <div className="ribbon-target">
          <span className="label">CRUISE TARGET</span>
          <span className="value">
            <span data-testid="glosa-target">{target}</span>
            <small>KM/H</small>
          </span>
        </div>
        <div className="greens-block">
          <div className="greens-count" data-testid="glosa-greens">
            {[0, 1, 2].map((index) => (
              <span key={index} className={classNames('green-dot', index < snapshot.glosa.greensAhead && 'on')} />
            ))}
          </div>
          <span className="greens-label">{snapshot.glosa.greensAhead} GREEN{snapshot.glosa.greensAhead === 1 ? '' : 'S'} AHEAD</span>
        </div>
      </div>
      <div className="ribbon-timeline">
        <i style={{ width: `${Math.min(100, Math.max(8, snapshot.glosa.greensAhead * 33))}%` }} />
      </div>
      <div className="ribbon-desc">
        <span>
          <strong data-testid="glosa-message">{snapshot.glosa.message}</strong> · NOW {current} KM/H
        </span>
        <span className="mono" style={{ color: phaseColor(phase) }}>
          {phaseLabel(phase)} {remaining > 0 ? countdown(remaining) : '—'}
        </span>
      </div>
    </div>
  );
}

function WavesIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M2 16c4-6 7-9 11-9 3 0 6 1.4 9 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M2 20c4-6 7-9 11-9 3 0 6 1.4 9 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.35" />
    </svg>
  );
}

function GBall({ snapshot }: { snapshot: Snapshot }) {
  const lat = Math.max(-1.5, Math.min(1.5, snapshot.motion.lateralG));
  const lon = Math.max(-1.5, Math.min(1.5, snapshot.motion.longitudinalG));
  const x = 100 + lat * 48;
  const y = 100 - lon * 48;
  const magnitude = Math.hypot(lat, lon);
  const color = magnitude > 0.8 ? 'var(--crimson)' : magnitude > 0.35 ? 'var(--amber)' : 'var(--emerald)';
  return (
    <Panel className="panel-pad" data-testid="gforce-ball">
      <PanelHead
        icon={<Gauge size={14} />}
        title="G-Force Friction Ball"
        sub="60 Hz IMU · Kalman gravity removal"
        right={<Badge tone={magnitude > 0.8 ? 'crimson' : 'emerald'}>{g(magnitude)}</Badge>}
      />
      <div className="gball-wrap">
        <div className="gball">
          <svg viewBox="0 0 200 200" aria-hidden="true">
            <defs>
              <radialGradient id="gballGrad" cx="50%" cy="45%" r="55%">
                <stop offset="0%" stopColor="rgba(0,245,155,0.09)" />
                <stop offset="100%" stopColor="rgba(0,245,155,0)" />
              </radialGradient>
            </defs>
            <circle cx="100" cy="100" r="96" fill="url(#gballGrad)" stroke="rgba(255,255,255,0.09)" />
            <circle cx="100" cy="100" r="72" fill="none" stroke="rgba(255,255,255,0.07)" strokeDasharray="2 4" />
            <circle cx="100" cy="100" r="48" fill="none" stroke="rgba(255,255,255,0.07)" strokeDasharray="2 4" />
            <circle cx="100" cy="100" r="24" fill="none" stroke="rgba(255,255,255,0.06)" />
            <line x1="100" y1="8" x2="100" y2="192" stroke="rgba(255,255,255,0.09)" />
            <line x1="8" y1="100" x2="192" y2="100" stroke="rgba(255,255,255,0.09)" />
            <path d="M100 6l-4 10h8z" fill="rgba(255,255,255,0.3)" />
            <text x="100" y="198" textAnchor="middle" fill="rgba(255,255,255,0.28)" fontSize="7" fontFamily="monospace">
              LONG
            </text>
            <text x="7" y="98" fill="rgba(255,255,255,0.28)" fontSize="7" fontFamily="monospace">
              LAT
            </text>
            <circle cx={x} cy={y} r="13" fill={color} opacity="0.14" />
            <circle cx={x} cy={y} r="5.5" fill={color} className="gball-dot" />
            <circle cx={x} cy={y} r="1.8" fill="#04140f" />
          </svg>
        </div>
        <div className="g-readouts">
          <Readout label="COMBINED" value={g(magnitude)} tone={magnitude > 0.8 ? 'crimson' : 'emerald'} />
          <Readout label="LONGITUDINAL" value={snapshot.motion.longitudinalG.toFixed(2)} unit="g" />
          <Readout label="LATERAL" value={snapshot.motion.lateralG.toFixed(2)} unit="g" />
          <Readout label="JERK" value={snapshot.motion.jerk.toFixed(1)} unit="m/s³" />
        </div>
      </div>
      <div className="friction-note">
        Gravity vector {snapshot.motion.gravity.z.toFixed(2)} m/s² · heading alignment {Math.round(snapshot.motion.headingDeg)}° · cupholder score{' '}
        {(snapshot.motion.cupholderScore * 100).toFixed(0)}%
      </div>
    </Panel>
  );
}

function Signals({ snapshot }: { snapshot: Snapshot }) {
  return (
    <Panel className="panel-pad" data-testid="signal-strip">
      <PanelHead
        icon={<Radio size={14} />}
        title="SPaT / Signal Horizon"
        sub="Crowd-learned phase timing · advisory coast only"
        right={<Badge tone="cyan">{snapshot.lights.length} SIGNALS</Badge>}
      />
      <div className="signal-grid">
        {snapshot.lights.slice(0, 3).map((light) => (
          <div key={light.id} className={classNames('signal-cell', light.phase)}>
            <div className="signal-head">
              <span>{light.id}</span>
              <span>{Math.round(light.confidence * 100)}%</span>
            </div>
            <div className="signal-lamp">
              <span style={{ width: 9, height: 9, borderRadius: '50%', background: 'currentColor' }} />
            </div>
            <div className="signal-time">{countdown(light.phaseRemainingMs)}</div>
            <div className="signal-name">{light.name}</div>
          </div>
        ))}
      </div>
      <div className="spacer-12" />
      <div className="row between" style={{ fontFamily: 'var(--font-mono)', fontSize: 8, color: 'var(--muted)' }}>
        <span>PHASE LEARNER</span>
        <span>{snapshot.lights[0] ? `${(snapshot.lights[0].greenMs / 1000).toFixed(0)}s GREEN / ${(snapshot.lights[0].redMs / 1000).toFixed(0)}s RED+AMBER` : 'AWAITING DATA'}</span>
      </div>
    </Panel>
  );
}

function RadarPanel({ snapshot }: { snapshot: Snapshot }) {
  const peers = snapshot.convoyPeers;
  const maxDistance = Math.max(120, ...peers.map((p) => p.distanceM));
  return (
    <Panel className="panel-pad radar-panel" data-testid="mesh-radar">
      <PanelHead
        icon={<Crosshair size={14} />}
        title="Geohash Mesh Radar"
        sub={`${snapshot.mesh.room} · ${snapshot.mesh.path.toUpperCase()} · ${snapshot.mesh.latencyMs.toFixed(0)} ms`}
        right={<Badge tone="emerald"><Dot tone="live" /> {peers.length} NEAR</Badge>}
      />
      <div className="radar-shell">
        <div className="radar">
          <svg viewBox="0 0 128 128" aria-hidden="true">
            <defs>
              <linearGradient id="sweep" x1="0" y1="1" x2="1" y2="0">
                <stop offset="0%" stopColor="rgba(0,245,155,0.42)" />
                <stop offset="100%" stopColor="rgba(0,245,155,0)" />
              </linearGradient>
            </defs>
            <circle cx="64" cy="64" r="60" fill="rgba(0,245,155,0.025)" stroke="rgba(0,245,155,0.16)" />
            <circle cx="64" cy="64" r="44" fill="none" stroke="rgba(0,245,155,0.1)" strokeDasharray="2 4" />
            <circle cx="64" cy="64" r="28" fill="none" stroke="rgba(0,245,155,0.1)" strokeDasharray="2 4" />
            <line x1="4" y1="64" x2="124" y2="64" stroke="rgba(255,255,255,0.07)" />
            <line x1="64" y1="4" x2="64" y2="124" stroke="rgba(255,255,255,0.07)" />
            <path d="M64 64 L64 4 A60 60 0 0 1 116 94 Z" fill="url(#sweep)" opacity="0.5" />
            <path d="M64 54 L70 74 L64 70 L58 74 Z" fill="var(--emerald)" opacity="0.9" />
            {peers.slice(0, 8).map((peer) => {
              const rad = ((peer.bearingDeg - snapshot.vehicle.headingDeg) * Math.PI) / 180;
              const distance = Math.min(1, peer.distanceM / maxDistance);
              const x = 64 + Math.sin(rad) * distance * 50;
              const y = 64 - Math.cos(rad) * distance * 50;
              return (
                <g key={peer.id}>
                  <circle cx={x} cy={y} r="5" fill="rgba(0,210,255,0.16)" />
                  <circle cx={x} cy={y} r="2.2" fill="var(--cyan)" />
                </g>
              );
            })}
          </svg>
        </div>
        <div className="radar-stats">
          <div>
            <div className="radar-big">{peers.length.toString().padStart(2, '0')}</div>
            <div className="radar-label">SIGNED VEHICLES IN RANGE</div>
          </div>
          <div className="peer-line">
            <span>ROOM</span>
            <strong>{shortHex(snapshot.mesh.room)}</strong>
          </div>
          <div className="peer-line">
            <span>FRAMES</span>
            <strong>
              {snapshot.mesh.framesIn}↓ / {snapshot.mesh.framesOut}↑
            </strong>
          </div>
          {peers[0] ? (
            <div className="peer-line">
              <span>NEAREST</span>
              <strong>
                {peers[0].label} · {peers[0].distanceM}m
              </strong>
            </div>
          ) : (
            <div className="peer-line">
              <span>OPEN A 2ND TAB</span>
              <strong>TO FORM MESH</strong>
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}

function KeyCard({ snapshot }: { snapshot: Snapshot }) {
  const percent = Math.max(0, Math.min(100, (snapshot.identity.secondsRemaining / 600) * 100));
  return (
    <Panel className="panel-pad key-card">
      <PanelHead
        icon={<KeyRound size={14} />}
        title="Ephemeral Identity"
        sub="ECDSA P-256 · rotates every 10 min"
        right={<Badge tone="cyan">{snapshot.identity.powBits}-BIT POW</Badge>}
      />
      <div className="key-card-row">
        <div className="key-orbit" style={{ '--p': `${percent}%` } as React.CSSProperties}>
          <span>{countdown(snapshot.identity.secondsRemaining * 1000)}</span>
        </div>
        <div className="key-info">
          <div className="key-id" data-testid="identity-signer">
            {snapshot.identity.signerIdHex.toUpperCase()}
          </div>
          <div className="key-meta">
            <span>EPOCH {snapshot.identity.epoch}</span>
            <span>KEY {snapshot.identity.pubkeyPrefix}</span>
            <span>POW OK</span>
          </div>
        </div>
      </div>
      <div className="trust-strip">
        <div className="trust-cell">
          <span>ACCEPT</span>
          <strong className="good" data-testid="stat-accepted">
            {snapshot.trust.accepted}
          </strong>
        </div>
        <div className="trust-cell">
          <span>REJECT</span>
          <strong className="bad" data-testid="stat-rejected">
            {snapshot.trust.rejected}
          </strong>
        </div>
        <div className="trust-cell">
          <span>CUPHOLD</span>
          <strong className="warn" data-testid="stat-cupholder">
            {snapshot.trust.cupholderRejects}
          </strong>
        </div>
        <div className="trust-cell">
          <span>SPOOF</span>
          <strong className="bad" data-testid="stat-quarantined">
            {snapshot.trust.quarantined + snapshot.trust.invalidFrames}
          </strong>
        </div>
      </div>
      {snapshot.lastRejection ? (
        <>
          <div className="spacer-12" />
          <div className="rejection-banner" data-testid="last-rejection">
            <Shield size={13} />
            {snapshot.lastRejection}
          </div>
        </>
      ) : null}
      {snapshot.lastQuarantine ? (
        <>
          <div className="spacer-8" />
          <div className="rejection-banner critical" data-testid="last-quarantine">
            <AlertTriangle size={13} />
            {snapshot.lastQuarantine}
          </div>
        </>
      ) : null}
    </Panel>
  );
}

function ObdMini({ snapshot, onOpenObd }: { snapshot: Snapshot; onOpenObd: () => void }) {
  const find = (pid: string) => snapshot.obd.values.find((value) => value.pid === pid);
  const rpm = find('0C');
  const coolant = find('05');
  const battery = find('42');
  return (
    <Panel className="obd-mini" data-testid="cockpit-obd">
      <PanelHead
        icon={<Zap size={14} />}
        title="OBD-II Telemetry"
        sub={snapshot.obd.connected ? snapshot.obd.deviceName ?? 'Read-only link' : 'No adapter connected'}
        right={
          <Badge tone={snapshot.obd.connected ? 'emerald' : 'default'}>
            <Dot tone={snapshot.obd.connected ? 'live' : 'off'} />
            {snapshot.obd.connected ? 'READ-ONLY' : 'IDLE'}
          </Badge>
        }
      />
      {snapshot.obd.connected ? (
        <div className="obd-values">
          <div className="obd-value-row">
            <span>RPM</span>
            <div className="obd-bar">
              <i style={{ width: `${Math.min(100, ((Number(rpm?.value) || 0) / 7000) * 100)}%` }} />
            </div>
            <strong>{rpm ? `${rpm.value}` : '—'}</strong>
          </div>
          <div className="obd-value-row">
            <span>COOLANT</span>
            <div className="obd-bar">
              <i style={{ width: `${Math.min(100, ((Number(coolant?.value) || 0) / 130) * 100)}%` }} />
            </div>
            <strong>{coolant ? `${coolant.value}°` : '—'}</strong>
          </div>
          <div className="obd-value-row">
            <span>BATTERY</span>
            <div className="obd-bar">
              <i style={{ width: `${Math.min(100, ((Number(battery?.value) || 0) / 16) * 100)}%` }} />
            </div>
            <strong>{battery ? `${battery.value}V` : '—'}</strong>
          </div>
        </div>
      ) : (
        <div className="obd-empty">
          Strict read-only ELM327 engine. Connect a Bluetooth adapter or launch the synthetic emulator to stream Mode 01 PIDs.
        </div>
      )}
      <div className="row gap-8" style={{ marginTop: 12 }}>
        <button type="button" className="btn btn-cyan btn-tiny" onClick={onOpenObd}>
          <BatteryCharging size={12} /> OPEN DIAGNOSTICS
        </button>
        <span className="mono muted" style={{ fontSize: 7.5 }}>
          {snapshot.obd.connected ? `${snapshot.obd.latencyMs} ms · ${snapshot.obd.values.length} PIDs` : 'MODE 01/03 ONLY'}
        </span>
      </div>
    </Panel>
  );
}

function HazardFeed({ snapshot }: { snapshot: Snapshot }) {
  return (
    <Panel className="panel-pad" data-testid="hazard-feed">
      <PanelHead
        icon={<AlertTriangle size={14} />}
        title="Cooperative Hazard Feed"
        sub="Quorum-confirmed · signed & kinematically screened"
        right={<Badge tone={snapshot.hazards.length ? 'crimson' : 'default'}>{snapshot.hazards.length} LIVE</Badge>}
      />
      {snapshot.hazards.length === 0 ? (
        <EmptyState icon={<Shield size={20} />}>
          No confirmed hazards in this geohash cell.
          <br />
          Signed peer traffic is screened at 6 Hz.
        </EmptyState>
      ) : (
        <div className="hazard-feed">
          {snapshot.hazards.slice(0, 6).map((hazard) => (
            <div key={hazard.id} className={classNames('hazard-item', hazard.type === 'brake' ? 'critical' : 'warn')} data-testid="hazard-item">
              <div className={classNames('hazard-icon', hazard.type !== 'brake' ? 'warn' : '')}>
                <AlertTriangle size={12} />
              </div>
              <div className="hazard-copy">
                <div className="hazard-title">{hazard.message}</div>
                <div className="hazard-meta">
                  <span>{hazard.distanceM} m</span>
                  <span>Q{hazard.quorum}/{hazard.type === 'brake' ? 1 : 2}</span>
                  <span>{timeAgo(hazard.confirmedAt)}</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

function BlackBoxMini({ snapshot }: { snapshot: Snapshot }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const runtime = getRuntime();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawLoopHud(canvas, snapshot);
  }, [snapshot]);

  useEffect(() => {
    if (canvasRef.current && snapshot.ready) {
      runtime.attachHudCanvas(canvasRef.current);
    }
  }, [snapshot.ready, runtime]);

  return (
    <Panel className="canvas-card" data-testid="blackbox-mini">
      <PanelHead
        icon={<Camera size={14} />}
        title="Loop Dashcam BlackBox"
        sub="60 s circular RAM · telemetry + HUD clip"
        right={
          <Badge tone={snapshot.recording.active ? 'crimson' : 'default'}>
            <Dot tone={snapshot.recording.active ? 'crimson' : 'off'} />
            {snapshot.recording.active ? 'REC' : 'STANDBY'}
          </Badge>
        }
      />
      <canvas ref={canvasRef} width={640} height={300} className="hud-canvas" aria-label="Loop dashcam HUD preview" />
      <div className="recorder-row">
        <div className="rec-state">
          <ScanLine size={12} />
          BUFFER <strong>{snapshot.recording.bufferedSeconds}s</strong> / 60 · {snapshot.incidents.length} INCIDENTS
        </div>
        <div className="row gap-8">
          <button type="button" className="btn btn-tiny" onClick={() => runtime.armDashcam()} data-testid="dashcam-arm">
            <Camera size={11} /> ARM
          </button>
          <button type="button" className="btn btn-danger btn-tiny" onClick={() => runtime.captureManualIncident()} data-testid="capture-incident">
            <CircleDot size={11} /> CAPTURE
          </button>
        </div>
      </div>
    </Panel>
  );
}

export function CockpitView({
  snapshot,
  onOpenObd,
}: {
  snapshot: Snapshot;
  onOpenObd: () => void;
}) {
  const runtime = getRuntime();
  const mirror = snapshot.behavior.windshieldMirror;
  return (
    <div className="cockpit-stage">
      <div className="view-head">
        <div className="view-heading">
          <div className="view-kicker">
            <span className="dot live" /> OBS-COCKPIT · LIVE TELEMETRY
          </div>
          <h1 className="view-title">
            Green-Light Surfing <span className="muted">/</span> Signed Hazard Mesh
          </h1>
          <p className="view-sub">
            Immediate solo GLOSA, 60-second loop BlackBox, and an ECDSA-signed V2V bubble. No account. No cloud. No servers required.
          </p>
        </div>
        <div className="view-actions mode-tools">
          <button
            type="button"
            className={classNames('tool-toggle', mirror && 'on')}
            onClick={() => runtime.toggleMirror()}
            data-testid="mirror-toggle"
          >
            <Eye /> WINDSHIELD MIRROR
          </button>
          <button
            type="button"
            className={classNames('tool-toggle', snapshot.behavior.vulnerableRoadUser && 'on')}
            onClick={() => runtime.toggleVulnerableRoadUser()}
            data-testid="v2p-toggle"
          >
            <Bike /> 2-WHEEL SHIELD
          </button>
          <button type="button" className="btn btn-primary" onClick={() => runtime.captureManualIncident()} data-testid="cockpit-capture">
            <Camera size={13} /> CAPTURE EVIDENCE
          </button>
        </div>
      </div>

      <div className={classNames(mirror && 'mirror-stage')} data-testid="mirror-stage" data-mirrored={mirror}>
        <div className="cockpit-grid">
          <div className="cockpit-main">
            <SpeedPanel snapshot={snapshot}>
              <GlosaRibbon snapshot={snapshot} />
            </SpeedPanel>
            <div className="cockpit-lower">
              <GBall snapshot={snapshot} />
              <Signals snapshot={snapshot} />
            </div>
            <div className="cockpit-lower">
              <RadarPanel snapshot={snapshot} />
              <BlackBoxMini snapshot={snapshot} />
            </div>
          </div>
          <aside className="cockpit-rail">
            <KeyCard snapshot={snapshot} />
            <ObdMini snapshot={snapshot} onOpenObd={onOpenObd} />
            <HazardFeed snapshot={snapshot} />
          </aside>
        </div>
      </div>

      {mirror ? (
        <div className="mirror-flag" data-testid="mirror-active">
          <Eye size={13} /> WINDSHIELD PROJECTION · HORIZONTALLY REFLECTED
        </div>
      ) : null}
    </div>
  );
}
