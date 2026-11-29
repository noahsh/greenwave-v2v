import { useEffect, useRef, useState } from 'react';
import {
  GripVertical,
  Maximize2,
  Minimize2,
  MonitorSmartphone,
  PictureInPicture2,
  Pin,
  Radar,
  Rocket,
  ShieldCheck,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import type { RuntimeSnapshot } from '../core/types';
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { Badge, Panel, PanelHead } from './ui';
import { classNames, kmh } from '../lib/format';

const PIP_CSS = `
  html,body { margin:0; padding:0; background:#05070b; color:#eef6ff; font-family:"Segoe UI",system-ui,sans-serif; overflow:hidden; }
  .gw-float { height:100vh; display:flex; align-items:center; gap:12px; padding:12px 14px; box-sizing:border-box;
    background: radial-gradient(120% 160% at 0% 0%, rgba(0,245,155,.16), transparent 55%), linear-gradient(135deg,#07130f,#05090e 65%);
    border:1px solid rgba(0,245,155,.3); border-radius:18px; }
  .gw-mark { width:38px;height:38px;border-radius:12px;display:grid;place-items:center;flex:none;
    border:1px solid rgba(0,245,155,.35); background:rgba(0,245,155,.1); color:#00F59B; font-weight:800; font-size:16px; }
  .gw-body { flex:1; min-width:0; }
  .gw-top { display:flex;align-items:center;justify-content:space-between;gap:8px;font-family:"Cascadia Code",monospace;font-size:8px;letter-spacing:.14em;color:#00F59B;text-transform:uppercase; }
  .gw-live { display:flex;align-items:center;gap:5px; }
  .gw-live i { width:5px;height:5px;border-radius:50%;background:#00F59B;box-shadow:0 0 8px #00F59B; }
  .gw-row { display:flex;align-items:baseline;gap:6px;margin-top:4px; }
  .gw-speed { font-family:"Cascadia Code",monospace;font-size:32px;line-height:1;letter-spacing:-.06em;color:#fff; }
  .gw-unit { font-family:"Cascadia Code",monospace;font-size:8px;color:#66788b; }
  .gw-arrow { color:#66788b;margin:0 3px; }
  .gw-target { font-family:"Cascadia Code",monospace;font-size:21px;color:#00F59B;letter-spacing:-.04em; }
  .gw-msg { margin-top:3px;font-family:"Cascadia Code",monospace;font-size:7.5px;color:#8aa0b3;letter-spacing:.06em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
  .gw-greens { display:flex;gap:3px;margin-top:5px; }
  .gw-greens i { width:8px;height:3px;border-radius:2px;background:rgba(0,245,155,.2); }
  .gw-greens i.on { background:#00F59B;box-shadow:0 0 6px rgba(0,245,155,.7); }
`;

interface PipElements {
  speed: HTMLElement;
  target: HTMLElement;
  message: HTMLElement;
  greens: HTMLElement;
  phase: HTMLElement;
}

export function FloatingPillManager({ snapshot }: { snapshot: RuntimeSnapshot }) {
  const runtime = getRuntime();
  const [pipStatus, setPipStatus] = useState<'idle' | 'active' | 'unsupported' | 'blocked'>('idle');
  const [floatingVisible, setFloatingVisible] = useState(true);
  const [pillPos, setPillPos] = useState({ x: 20, y: 96 });
  const snapshotRef = useRef(snapshot);
  const pipWindowRef = useRef<Window | null>(null);
  const pipElementsRef = useRef<PipElements | null>(null);
  const pipTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const dragRef = useRef<{ startX: number; startY: number; x: number; y: number } | null>(null);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    return () => {
      if (pipTimerRef.current) clearInterval(pipTimerRef.current);
      pipWindowRef.current?.close();
      pipWindowRef.current = null;
      runtime.nativeBridge.setFloatingLauncher(null);
    };
  }, [runtime]);

  const updatePip = (): void => {
    const elements = pipElementsRef.current;
    if (!elements) return;
    const current = snapshotRef.current;
    elements.speed.textContent = String(kmh(current.vehicle.speedMps));
    elements.target.textContent = String(kmh(current.glosa.targetSpeedMps));
    elements.message.textContent = `${current.glosa.message} · ${current.glosa.greensAhead} GREENS · ${current.mesh.peers} PEERS`;
    elements.phase.textContent = current.glosa.phase.toUpperCase();
    elements.greens.innerHTML = '';
    for (let index = 0; index < 3; index++) {
      const dot = document.createElement('i');
      if (index < current.glosa.greensAhead) dot.className = 'on';
      elements.greens.appendChild(dot);
    }
  };

  const openPip = async (): Promise<boolean> => {
    if (!window.documentPictureInPicture) {
      setPipStatus('unsupported');
      setFloatingVisible(true);
      return false;
    }
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      pipWindowRef.current.focus();
      return true;
    }
    try {
      const pip = await window.documentPictureInPicture.requestWindow({
        width: 410,
        height: 116,
        disallowReturnToOpener: false,
      });
      pipWindowRef.current = pip;
      pip.document.title = 'GreenWave Pill';
      const style = pip.document.createElement('style');
      style.textContent = PIP_CSS;
      pip.document.head.appendChild(style);
      pip.document.body.innerHTML = `
        <div class="gw-float">
          <div class="gw-mark">GW</div>
          <div class="gw-body">
            <div class="gw-top">
              <span class="gw-live"><i></i> GREENWAVE // LIVE</span>
              <span data-phase>GREEN</span>
            </div>
            <div class="gw-row">
              <span class="gw-speed" data-speed>0</span>
              <span class="gw-unit">KM/H</span>
              <span class="gw-arrow">→</span>
              <span class="gw-target" data-target>0</span>
              <span class="gw-unit">TARGET</span>
            </div>
            <div class="gw-msg" data-message>ACQUIRING</div>
            <div class="gw-greens" data-greens></div>
          </div>
        </div>`;
      const query = (selector: string): HTMLElement => {
        const found = pip.document.querySelector<HTMLElement>(selector);
        if (!found) throw new Error(`Missing PiP element ${selector}`);
        return found;
      };
      pipElementsRef.current = {
        speed: query('[data-speed]'),
        target: query('[data-target]'),
        message: query('[data-message]'),
        phase: query('[data-phase]'),
        greens: query('[data-greens]'),
      };
      updatePip();
      if (pipTimerRef.current) clearInterval(pipTimerRef.current);
      pipTimerRef.current = setInterval(updatePip, 250);
      pip.addEventListener('pagehide', () => {
        if (pipTimerRef.current) clearInterval(pipTimerRef.current);
        pipTimerRef.current = null;
        pipWindowRef.current = null;
        pipElementsRef.current = null;
        setPipStatus('idle');
      });
      await runtime.nativeBridge.keepAwake(true);
      setPipStatus('active');
      return true;
    } catch {
      setPipStatus('blocked');
      return false;
    }
  };

  useEffect(() => {
    runtime.nativeBridge.setFloatingLauncher(async () => {
      return openPip();
    });
    return () => runtime.nativeBridge.setFloatingLauncher(null);
  }, [runtime]);

  const launch = async (): Promise<void> => {
    const result = await runtime.nativeBridge.showOverlay({
      speedKmh: kmh(snapshot.vehicle.speedMps),
      targetKmh: kmh(snapshot.glosa.targetSpeedMps),
      signal: snapshot.glosa.phase === 'unknown' ? 'unknown' : snapshot.glosa.phase,
      greens: snapshot.glosa.greensAhead,
      message: snapshot.glosa.message,
    });
    if (!result.ok) {
      setFloatingVisible(true);
      setPipStatus(result.mode === 'unsupported' ? 'unsupported' : 'blocked');
    }
  };

  const closeFloating = (): void => {
    setFloatingVisible(false);
    if (runtime.nativeBridge.capabilities.wakeLock) {
      void runtime.nativeBridge.keepAwake(false);
    }
  };

  const beginDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startX: event.clientX, startY: event.clientY, x: pillPos.x, y: pillPos.y };
  };
  const moveDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    const start = dragRef.current;
    if (!start) return;
    setPillPos({
      x: Math.max(8, Math.min(298, start.x + event.clientX - start.startX)),
      y: Math.max(66, Math.min(410, start.y + event.clientY - start.startY)),
    });
  };
  const endDrag = (): void => {
    dragRef.current = null;
  };

  const capabilities = runtime.nativeBridge.capabilities;

  return (
    <div className="cockpit-stage">
      <div className="view-head">
        <div className="view-heading">
          <div className="view-kicker">
            <PictureInPicture2 size={12} /> FLOATING PILL &amp; PIP
          </div>
          <h1 className="view-title">
            Keep the wave <span className="muted">above</span> any map.
          </h1>
          <p className="view-sub">
            A compact glowing speed + GLOSA target pill that floats above Google Maps, Waze, or your desktop. Uses the Document
            Picture-in-Picture API with a draggable in-page dock fallback.
          </p>
        </div>
        <div className="view-actions">
          <button type="button" className="btn btn-primary" onClick={() => void launch()} data-testid="pip-launch">
            <Rocket size={13} /> LAUNCH FLOATING PILL
          </button>
          <button
            type="button"
            className={classNames('btn', floatingVisible && 'btn-cyan')}
            onClick={() => setFloatingVisible((value) => !value)}
            data-testid="pip-toggle-fallback"
          >
            {floatingVisible ? <Minimize2 size={13} /> : <Maximize2 size={13} />} IN-PAGE DOCK
          </button>
        </div>
      </div>

      <div className="float-grid">
        <Panel className="phone-stage">
          <div className="phone" data-testid="pip-preview">
            <div className="phone-notch" />
            <div className="phone-map" />
            <div className="phone-top">
              <div className="phone-search">
                <Radar size={13} /> Search along route
              </div>
              <div className="phone-icon">
                <Pin size={15} />
              </div>
            </div>
            <div className="phone-route" />
            <div
              className="phone-pill"
              style={{ left: pillPos.x, top: pillPos.y, '--pill-x': `${pillPos.x}px`, '--pill-y': `${pillPos.y}px` } as React.CSSProperties}
              onPointerDown={beginDrag}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              data-testid="pill-preview-drag"
            >
              <span className="pill-drag">
                <GripVertical />
              </span>
              <div className="pill-body">
                <div className="pill-top">
                  <span className="pill-status">
                    <span className="dot live" /> GREENWAVE
                  </span>
                  <span className="mono" style={{ fontSize: 6.5, color: 'var(--muted)' }}>
                    {snapshot.mesh.peers} PEERS · {snapshot.mesh.latencyMs.toFixed(0)}ms
                  </span>
                </div>
                <div className="pill-values">
                  <span className="pill-speed">{kmh(snapshot.vehicle.speedMps)}</span>
                  <span className="pill-unit">KM/H</span>
                  <span className="pill-arrow">→</span>
                  <span className="pill-target">{kmh(snapshot.glosa.targetSpeedMps)}</span>
                </div>
                <div className="pill-greens">
                  {[0, 1, 2].map((index) => (
                    <i key={index} className={index < snapshot.glosa.greensAhead ? 'on' : ''} />
                  ))}
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 6, color: 'var(--muted)', marginLeft: 4 }}>
                    {snapshot.glosa.message}
                  </span>
                </div>
              </div>
              <span className="pill-expand">
                <Maximize2 />
              </span>
            </div>
            <div className="phone-bottom">
              <ShieldCheck />
              <div className="phone-bottom-copy">
                <strong>Wave locked ahead</strong>
                <span>{snapshot.glosa.greensAhead} GREENS · SIGNED MESH · NO CLOUD</span>
              </div>
              <span className="mono" style={{ fontSize: 14, color: 'var(--emerald)' }}>
                {kmh(snapshot.glosa.targetSpeedMps)}
              </span>
            </div>
          </div>
        </Panel>

        <div className="float-side">
          <Panel className="panel-pad">
            <PanelHead
              icon={<MonitorSmartphone size={14} />}
              title="Overlay Engine"
              sub="Native first · Document PiP · in-page dock"
              right={<Badge tone={pipStatus === 'active' ? 'emerald' : pipStatus === 'idle' ? 'cyan' : 'amber'}>{pipStatus.toUpperCase()}</Badge>}
            />
            <div className="capability-list">
              <div className="capability-row">
                <span>Document Picture-in-Picture</span>
                <strong className={capabilities.documentPip ? '' : 'off'}>{capabilities.documentPip ? 'AVAILABLE' : 'UNSUPPORTED'}</strong>
              </div>
              <div className="capability-row">
                <span>Android native overlay</span>
                <strong className={capabilities.native ? '' : 'off'}>{capabilities.native ? 'NATIVE SHELL' : 'CAPACITOR READY'}</strong>
              </div>
              <div className="capability-row">
                <span>Screen Wake Lock</span>
                <strong className={capabilities.wakeLock ? '' : 'off'}>{capabilities.wakeLock ? 'AVAILABLE' : 'UNSUPPORTED'}</strong>
              </div>
              <div className="capability-row">
                <span>CarPlay widget bridge</span>
                <strong className={capabilities.carPlay ? '' : 'off'}>{capabilities.carPlay ? 'NATIVE' : 'IOS SHELL ONLY'}</strong>
              </div>
              <div className="capability-row">
                <span>BLE peripheral advertise</span>
                <strong className={capabilities.bleAdvertise ? '' : 'off'}>{capabilities.bleAdvertise ? 'NATIVE' : 'CENTRAL ONLY'}</strong>
              </div>
            </div>
            <div className="notice">
              The pill is advisory only. It reflects the current GLOSA solve and signed mesh peer count. Launching PiP requires a
              user gesture; the in-page dock remains available in every browser.
            </div>
            <div className="float-actions" style={{ marginTop: 12 }}>
              <button type="button" className="btn btn-tiny" onClick={() => void launch()} data-testid="pip-launch-secondary">
                <PictureInPicture2 size={12} /> OPEN PIP
              </button>
              <button type="button" className="btn btn-tiny" onClick={() => void runtime.nativeBridge.keepAwake(true)}>
                <Pin size={12} /> KEEP AWAKE
              </button>
              <button type="button" className="btn btn-tiny" onClick={closeFloating} disabled={!floatingVisible}>
                <Square size={12} /> CLOSE DOCK
              </button>
            </div>
            <div className="spacer-12" />
            <div className="row between" data-testid="pip-status" style={{ fontFamily: 'var(--font-mono)', fontSize: 8, color: 'var(--muted)' }}>
              <span>ROOM {snapshot.mesh.room}</span>
              <span>{snapshot.mesh.path.toUpperCase()} · {snapshot.convoyPeers.length} PEERS</span>
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead icon={<Volume2 size={14} />} title="Pill Telemetry" sub="What the float surface shows" />
            <div className="vault-stats">
              <div className="vault-stat">
                <span>CRUISE</span>
                <strong>{kmh(snapshot.glosa.targetSpeedMps)}</strong>
              </div>
              <div className="vault-stat">
                <span>GREENS</span>
                <strong>{snapshot.glosa.greensAhead}</strong>
              </div>
              <div className="vault-stat">
                <span>PEERS</span>
                <strong>{snapshot.mesh.peers}</strong>
              </div>
            </div>
          </Panel>
        </div>
      </div>

      {floatingVisible ? (
        <div className="float-live-pill" style={{ left: '26px', bottom: '82px' }} data-testid="pip-fallback-pill">
          <span className="dot live" />
          <span className="live-speed">{kmh(snapshot.vehicle.speedMps)}</span>
          <div className="live-copy">
            <strong>GREENWAVE · {snapshot.glosa.message}</strong>
            <span>
              TARGET {kmh(snapshot.glosa.targetSpeedMps)} KM/H · {snapshot.convoyPeers.length} PEERS
            </span>
          </div>
          <button type="button" onClick={closeFloating} aria-label="Close floating dock">
            <X />
          </button>
        </div>
      ) : null}
    </div>
  );
}
