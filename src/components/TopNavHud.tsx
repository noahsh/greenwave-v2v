import {
  Activity,
  Bluetooth,
  Car,
  Gauge,
  PictureInPicture2,
  Radio,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { RuntimeSnapshot, ViewMode } from '../core/types';
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { classNames } from '../lib/format';

const MODES: { id: ViewMode; label: string; icon: typeof Gauge }[] = [
  { id: 'drive', label: 'Live Drive', icon: Car },
  { id: 'cockpit', label: 'Cockpit HUD', icon: Gauge },
  { id: 'pill', label: 'Floating Pill', icon: PictureInPicture2 },
  { id: 'swarm', label: 'Swarm Lab', icon: Activity },
  { id: 'convoy', label: 'Convoy & Vault', icon: Radio },
];

function LogoMark() {
  return (
    <svg viewBox="0 0 36 36" width="24" height="24" fill="none" aria-hidden="true">
      <path
        d="M3 24c5-9 11-13.5 18-13.5 4.6 0 8.9 1.7 12 5"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        opacity="0.35"
      />
      <path
        d="M3 24c5-9 11-13.5 18-13.5 4.6 0 8.9 1.7 12 5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="31.6" cy="16.5" r="2.2" fill="#00F59B" />
      <path d="M12 29h9l-2.6 4h-5.8z" fill="currentColor" opacity="0.7" />
      <circle cx="11.5" cy="31.4" r="1.4" fill="currentColor" />
      <circle cx="20.5" cy="31.4" r="1.4" fill="currentColor" />
    </svg>
  );
}

export function TopNavHud({
  snapshot,
  mode,
  onMode,
  onOpenObd,
}: {
  snapshot: RuntimeSnapshot;
  mode: ViewMode;
  onMode: (mode: ViewMode) => void;
  onOpenObd: () => void;
}) {
  const runtime = getRuntime();
  const meshLabel =
    snapshot.mesh.path === 'relay'
      ? 'RELAY'
      : snapshot.mesh.path === 'webrtc'
        ? 'WEBRTC'
        : 'LOCAL';
  const keyPercent = Math.max(0, Math.min(100, (snapshot.identity.secondsRemaining / 600) * 100));
  const minutes = Math.floor(snapshot.identity.secondsRemaining / 60);
  const seconds = snapshot.identity.secondsRemaining % 60;

  return (
    <header className="topbar">
      <div className="brand" role="button" tabIndex={0} onClick={() => onMode('cockpit')} onKeyDown={(event) => event.key === 'Enter' && onMode('cockpit')}>
        <div className="brand-mark">
          <LogoMark />
        </div>
        <div className="brand-word">
          <strong>GREENWAVE</strong>
          <span>V2V · COCKPIT OS</span>
        </div>
      </div>

      <nav className="mode-switch" aria-label="View modes">
        {MODES.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              className={classNames('mode-tab', mode === item.id && 'active')}
              onClick={() => onMode(item.id)}
              data-testid={`nav-${item.id}`}
              aria-pressed={mode === item.id}
            >
              <Icon />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="top-actions">
        <div className="status-pill emerald desktop-only" data-testid="mesh-status" title={snapshot.mesh.lastError ?? undefined}>
          <span className="dot live" />
          <span>{meshLabel}</span>
          <strong data-testid="mesh-peer-count">{snapshot.mesh.peers}</strong>
          <span className="muted">PEER{snapshot.mesh.peers === 1 ? '' : 'S'}</span>
          <span className="muted">·</span>
          <span>{snapshot.mesh.latencyMs.toFixed(0)}ms</span>
        </div>

        <div className="key-timer" title="ECDSA P-256 ephemeral key rotation">
          <div className="key-ring" style={{ '--p': `${keyPercent}%` } as React.CSSProperties} />
          <div className="key-timer-text">
            <span>KEY ROTATE</span>
            <strong data-testid="identity-timer">
              {minutes}:{String(seconds).padStart(2, '0')}
            </strong>
          </div>
        </div>

        <button
          type="button"
          className={classNames('icon-button', snapshot.audio.enabled && 'on')}
          onClick={() => void runtime.toggleAudio()}
          aria-label={snapshot.audio.enabled ? 'Mute spatial hazard sonar' : 'Enable spatial hazard sonar'}
          data-testid="audio-toggle"
          title="HRTF hazard sonar"
        >
          {snapshot.audio.enabled ? <Volume2 /> : <VolumeX />}
        </button>

        <button
          type="button"
          className="status-pill cyan"
          onClick={onOpenObd}
          data-testid="obd-open"
          style={{ cursor: 'pointer' }}
        >
          <Bluetooth />
          <strong>OBD-II</strong>
          <span className={snapshot.obd.connected ? 'accent' : 'muted'}>
            {snapshot.obd.connected ? 'READ-ONLY LIVE' : 'DIAG'}
          </span>
        </button>

        <span
          className={classNames('icon-button', snapshot.networkOnline ? 'on' : '')}
          aria-label={snapshot.networkOnline ? 'Online' : 'Offline'}
          title={snapshot.networkOnline ? 'Network online · WebRTC available' : 'Offline · local mesh retained'}
          style={snapshot.networkOnline ? undefined : { color: '#66788b', background: 'rgba(255,255,255,.03)' }}
        >
          {snapshot.networkOnline ? <Wifi /> : <WifiOff />}
        </span>
      </div>
    </header>
  );
}
