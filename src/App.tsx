import { useEffect, useState } from 'react';
import { Cpu, Lock, ShieldCheck, TriangleAlert, WifiOff } from 'lucide-react';
import { TopNavHud } from './components/TopNavHud';
import { CockpitView } from './components/CockpitView';
import { DriveView } from './components/DriveView';
import { FloatingPillManager } from './components/FloatingPillManager';
import { SwarmSimulatorView } from './components/SwarmSimulatorView';
import { ConvoyAndVaultView } from './components/ConvoyAndVaultView';
import { ObdDiagnosticsModal } from './components/ObdDiagnosticsModal';
import { useGreenWave } from './runtime/useGreenWave';
import { getRuntime } from './runtime/GreenWaveRuntime';
import type { RuntimeSnapshot, ViewMode } from './core/types';

function BootScreen({ snapshot }: { snapshot: RuntimeSnapshot }) {
  const latest = snapshot.messages[0]?.message ?? 'Minting ephemeral write key…';
  return (
    <div className="boot-screen" data-testid="boot-screen">
      <div className="boot-inner">
        <div className="boot-mark">
          <svg viewBox="0 0 40 40" width="38" height="38" fill="none" aria-hidden="true">
            <path d="M4 26c6-10 12-15 20-15 5 0 9.5 1.8 13 5.4" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" opacity="0.4" />
            <path d="M4 26c6-10 12-15 20-15 5 0 9.5 1.8 13 5.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="36.5" cy="17" r="2.2" fill="currentColor" />
            <path d="M13 32h11l-3 5h-7z" fill="currentColor" opacity="0.7" />
          </svg>
        </div>
        <h1 className="boot-title">GREENWAVE</h1>
        <p className="boot-sub">DECENTRALIZED COCKPIT · BOOT SEQUENCE</p>
        <div className="boot-bar">
          <i />
        </div>
        <p className="boot-log">{latest}</p>
        {snapshot.bootError ? (
          <>
            <p className="boot-error">{snapshot.bootError}</p>
            <button type="button" className="btn btn-primary" onClick={() => location.reload()}>
              RETRY BOOT
            </button>
          </>
        ) : null}
        <div className="mono" style={{ fontSize: 7, color: '#3f4f60', letterSpacing: '.18em', marginTop: 8 }}>
          ECDSA P-256 · HASHCASH · 6 VEHICLE IDS · READ-ONLY OBD
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const snapshot = useGreenWave();
  const [mode, setMode] = useState<ViewMode>(() => {
    if (typeof location !== 'undefined') {
      const requested = new URLSearchParams(location.search).get('mode');
      if (
        requested === 'drive' ||
        requested === 'cockpit' ||
        requested === 'pill' ||
        requested === 'swarm' ||
        requested === 'convoy'
      ) {
        return requested;
      }
    }
    if (
      typeof window !== 'undefined' &&
      (window.matchMedia('(display-mode: standalone)').matches ||
        (navigator as Navigator & { standalone?: boolean }).standalone === true)
    ) {
      return 'drive';
    }
    return 'cockpit';
  });
  const [obdOpen, setObdOpen] = useState(false);
  const runtime = getRuntime();

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === '1') setMode('cockpit');
      else if (event.key === '2') setMode('pill');
      else if (event.key === '3') setMode('swarm');
      else if (event.key === '4') setMode('convoy');
      else if (event.key.toLowerCase() === 'd') setMode('drive');
      else if (event.key.toLowerCase() === 'm') runtime.toggleMirror();
      else if (event.key.toLowerCase() === 'o') setObdOpen((open) => !open);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [runtime]);

  if (!snapshot.ready) return <BootScreen snapshot={snapshot} />;

  if (snapshot.drive.active) {
    return <DriveView snapshot={snapshot} onOpenDemo={() => setMode('cockpit')} />;
  }

  return (
    <div className="app-root" data-testid="app-root" data-ready={snapshot.ready} data-view={mode}>
      <TopNavHud snapshot={snapshot} mode={mode} onMode={setMode} onOpenObd={() => setObdOpen(true)} />
      <main className="shell">
        <div key={mode} style={{ animation: 'fade-in 220ms ease both' }}>
          {mode === 'drive' ? <DriveView snapshot={snapshot} onOpenDemo={() => setMode('cockpit')} /> : null}
          {mode === 'cockpit' ? <CockpitView snapshot={snapshot} onOpenObd={() => setObdOpen(true)} /> : null}
          {mode === 'pill' ? <FloatingPillManager snapshot={snapshot} /> : null}
          {mode === 'swarm' ? <SwarmSimulatorView snapshot={snapshot} /> : null}
          {mode === 'convoy' ? <ConvoyAndVaultView snapshot={snapshot} /> : null}
        </div>

        <footer className="footer">
          <div className="footer-badges">
            <span>
              <Lock size={10} /> ECDSA P-256 · EPHEMERAL
            </span>
            <span>
              <ShieldCheck size={10} /> READ-ONLY OBD FIREWALL
            </span>
            <span>
              <Cpu size={10} /> ZERO CLOUD REQUIRED
            </span>
            <span>
              <WifiOff size={10} /> LOCAL-FIRST MESH
            </span>
          </div>
          <span>GREENWAVE V2V v1.2 · NAV + LIVE DRIVE · OBS-COCKPIT · ADVISORY ONLY</span>
        </footer>
      </main>

      {obdOpen ? <ObdDiagnosticsModal snapshot={snapshot} onClose={() => setObdOpen(false)} /> : null}

      {snapshot.trust.quarantined + snapshot.trust.invalidFrames > 0 && snapshot.lastQuarantine ? (
        <div className="status-pill crimson" style={{ position: 'fixed', right: 18, top: 86, zIndex: 50 }}>
          <TriangleAlert size={11} /> {snapshot.trust.quarantined + snapshot.trust.invalidFrames} QUARANTINED
        </div>
      ) : null}
    </div>
  );
}
