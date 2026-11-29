import { useEffect, useMemo, useRef, useState } from 'react';
import * as QRCode from 'qrcode';
import {
  AlertTriangle,
  Bike,
  Camera,
  Check,
  CircleDot,
  Copy,
  Download,
  Eye,
  FileArchive,
  Film,
  KeyRound,
  Link2,
  Lock,
  QrCode,
  Radio,
  RefreshCw,
  ShieldCheck,
  Siren,
  Video,
} from 'lucide-react';
import type { BlackBoxIncident, RuntimeSnapshot } from '../core/types';
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { Badge, Dot, EmptyState, Panel, PanelHead } from './ui';
import { classNames, copyText, downloadBlob, kmh, shortHex, timeAgo } from '../lib/format';

function drawVaultHud(canvas: HTMLCanvasElement, snapshot: RuntimeSnapshot): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const gradient = ctx.createLinearGradient(0, 0, w, h);
  gradient.addColorStop(0, '#07131a');
  gradient.addColorStop(1, '#04070b');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(0,245,155,.08)';
  for (let x = 0; x < w; x += 28) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  ctx.fillStyle = '#00F59B';
  ctx.font = '700 12px "Cascadia Code", monospace';
  ctx.fillText('GREENWAVE // EVIDENCE LOOP', 18, 26);
  ctx.fillStyle = 'rgba(255,255,255,.92)';
  ctx.font = '600 62px "Cascadia Code", monospace';
  ctx.fillText(String(kmh(snapshot.vehicle.speedMps)), 18, h - 36);
  ctx.fillStyle = 'rgba(255,255,255,.32)';
  ctx.font = '600 12px "Cascadia Code", monospace';
  ctx.fillText('KM/H', 20, h - 18);
  ctx.textAlign = 'right';
  ctx.fillStyle = '#00D2FF';
  ctx.font = '600 22px "Cascadia Code", monospace';
  ctx.fillText(`${kmh(snapshot.glosa.targetSpeedMps)} TARGET`, w - 18, h - 32);
  ctx.fillStyle = 'rgba(255,255,255,.4)';
  ctx.font = '600 9px "Cascadia Code", monospace';
  ctx.fillText(`${snapshot.glosa.message} · ${snapshot.glosa.greensAhead} GREENS`, w - 18, h - 16);
  ctx.textAlign = 'left';
  ctx.fillStyle = snapshot.recording.active ? '#FF2A55' : 'rgba(255,255,255,.3)';
  ctx.beginPath();
  ctx.arc(w - 64, 22, 5, 0, Math.PI * 2);
  ctx.fill();
}

export function ConvoyAndVaultView({ snapshot }: { snapshot: RuntimeSnapshot }) {
  const runtime = getRuntime();
  const [qr, setQr] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [clipProgress, setClipProgress] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const link = useMemo(() => {
    if (typeof location === 'undefined') return `#convoy=${snapshot.convoyRoom}`;
    return `${location.origin}${location.pathname}${location.search}#convoy=${encodeURIComponent(snapshot.convoyRoom)}`;
  }, [snapshot.convoyRoom]);

  useEffect(() => {
    let cancelled = false;
    void QRCode.toDataURL(link, {
      width: 480,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#00F59B', light: '#05070B' },
    })
      .then((url) => {
        if (!cancelled) setQr(url);
      })
      .catch(() => {
        if (!cancelled) setQr('');
      });
    return () => {
      cancelled = true;
    };
  }, [link]);

  useEffect(() => {
    if (!canvasRef.current) return;
    drawVaultHud(canvasRef.current, snapshot);
  }, [snapshot]);

  useEffect(() => {
    if (snapshot.ready && canvasRef.current) runtime.attachHudCanvas(canvasRef.current);
  }, [snapshot.ready, runtime]);

  const copyLink = async (): Promise<void> => {
    const ok = await copyText(link);
    setCopied(ok);
    setToast(ok ? 'Convoy link copied to clipboard' : 'Clipboard blocked · select the link manually');
    setTimeout(() => setCopied(false), 2_000);
  };

  const exportZip = async (incident: BlackBoxIncident): Promise<void> => {
    setBusy(`zip:${incident.id}`);
    setToast(null);
    try {
      const blob = await runtime.exportIncidentZip(incident.id, true);
      downloadBlob(blob, `${incident.id}-blackbox.zip`);
      setToast(`Exported ${incident.id} · telemetry + manifest + clip`);
    } catch (error) {
      setToast(error instanceof Error ? error.message : 'Export failed');
    } finally {
      setBusy(null);
    }
  };

  const renderClip = async (incident: BlackBoxIncident): Promise<void> => {
    setBusy(`clip:${incident.id}`);
    setClipProgress(0);
    try {
      const blob = await runtime.renderVerticalClip(incident.id, (fraction) => setClipProgress(fraction));
      downloadBlob(blob, `${incident.id}-saved-my-car.webm`);
      setToast('9:16 social clip rendered and downloaded');
    } catch (error) {
      setToast(error instanceof Error ? error.message : 'Clip render failed');
    } finally {
      setBusy(null);
      setClipProgress(0);
    }
  };

  const incident = snapshot.incidents[0];
  const telemetrySamples = incident?.telemetrySamples ?? Math.min(600, snapshot.recording.bufferedSeconds * 10);

  return (
    <div className="cockpit-stage">
      <div className="view-head">
        <div className="view-heading">
          <div className="view-kicker">
            <QrCode size={12} /> CONVOY &amp; BLACKBOX VAULT
          </div>
          <h1 className="view-title">
            One link to roll together. <span className="muted">One vault to prove it.</span>
          </h1>
          <p className="view-sub">
            Zero-account convoy pairing via URL fragment + QR, VRU 2-wheel shielding, and a 60-second circular BlackBox with signed
            telemetry exports and a vertical evidence canvas.
          </p>
        </div>
        <div className="view-actions">
          <button type="button" className="btn btn-primary" onClick={() => void copyLink()} data-testid="convoy-copy">
            {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'COPIED' : 'COPY CONVOY LINK'}
          </button>
          <button type="button" className="btn" onClick={() => runtime.generateConvoy()} data-testid="convoy-regenerate">
            <RefreshCw size={13} /> NEW CODE
          </button>
        </div>
      </div>

      <div className="convoy-grid">
        <div className="convoy-left">
          <Panel className="qr-card">
            <div className="qr-frame">
              {qr ? (
                <img src={qr} alt={`Convoy pairing QR for ${snapshot.convoyRoom}`} data-testid="convoy-qr" />
              ) : (
                <div style={{ aspectRatio: '1', display: 'grid', placeItems: 'center', color: 'var(--muted)', fontSize: 10 }}>
                  Generating QR…
                </div>
              )}
            </div>
            <div className="convoy-copy">
              <h3>Convoy Room Secret</h3>
              <div className="convoy-code" data-testid="convoy-code">
                {snapshot.convoyRoom}
              </div>
              <div className="mono muted" style={{ fontSize: 7.5, letterSpacing: '.08em' }}>
                1-TAP · URL FRAGMENT #convoy= · ZERO BACKEND
              </div>
              <input className="convoy-link" readOnly value={link} data-testid="convoy-link" onFocus={(event) => event.currentTarget.select()} />
              <div className="convoy-buttons">
                <button type="button" className="btn btn-tiny" onClick={() => void copyLink()}>
                  <Link2 size={11} /> COPY LINK
                </button>
                <button type="button" className="btn btn-tiny" onClick={() => runtime.generateConvoy()} data-testid="convoy-regenerate-secondary">
                  <RefreshCw size={11} /> ROTATE SECRET
                </button>
              </div>
              <div className="row gap-8" style={{ marginTop: 12 }}>
                <Badge tone="emerald">
                  <Lock size={9} /> EPHEMERAL
                </Badge>
                <Badge tone="cyan">
                  <KeyRound size={9} /> SIGNED MESH
                </Badge>
              </div>
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead
              icon={<Siren size={14} />}
              title="Live Convoy Strip"
              sub="Convoy beacons + nearby signed peers · distance and bearing"
              right={<Badge tone="cyan" data-testid="convoy-peer-count">{snapshot.convoyPeers.length} IN RANGE</Badge>}
            />
            {snapshot.convoyPeers.length === 0 ? (
              <EmptyState icon={<QrCode size={20} />}>
                No paired vehicles in range yet.
                <br />
                Share the QR or open this link in another tab to populate the strip.
              </EmptyState>
            ) : (
              <div className="convoy-strip">
                {snapshot.convoyPeers.map((peer, index) => (
                  <div className="convoy-peer" key={peer.id} data-testid="convoy-peer">
                    <div className="convoy-peer-head">
                      <span>P{index + 1} · {shortHex(peer.id)}</span>
                      <span className="convoy-peer-online" style={{ opacity: peer.online ? 1 : 0.3 }} />
                    </div>
                    <div className="convoy-peer-distance">
                      {peer.distanceM >= 1_000 ? (peer.distanceM / 1_000).toFixed(1) : peer.distanceM}
                      <small>{peer.distanceM >= 1_000 ? 'KM' : 'M'}</small>
                    </div>
                    <div className="convoy-peer-meta">
                      <span>{peer.label}</span>
                      <span>{Math.round(peer.bearingDeg)}°</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel className="panel-pad">
            <div className="shield-card">
              <div className="shield-icon">
                <Bike size={19} />
              </div>
              <div style={{ flex: 1 }}>
                <div className="row between gap-8" style={{ flexWrap: 'wrap' }}>
                  <div>
                    <div className="section-title">Vulnerable Road User Shield</div>
                    <p className="section-sub">Earlier hazard horizon, softer GLOSA slew, cyclist/moto mesh profile.</p>
                  </div>
                  <button
                    type="button"
                    className={classNames('tool-toggle', snapshot.behavior.vulnerableRoadUser && 'on')}
                    onClick={() => runtime.toggleVulnerableRoadUser()}
                    data-testid="vault-v2p"
                  >
                    <ShieldCheck /> {snapshot.behavior.vulnerableRoadUser ? 'SHIELD ACTIVE' : 'ENABLE SHIELD'}
                  </button>
                </div>
                <div className="spacer-12" />
                <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
                  <Badge tone={snapshot.behavior.vulnerableRoadUser ? 'emerald' : 'default'}>
                    <Dot tone={snapshot.behavior.vulnerableRoadUser ? 'live' : 'off'} /> {snapshot.behavior.vulnerableRoadUser ? '2-WHEEL PROFILE' : 'CAR PROFILE'}
                  </Badge>
                  <Badge tone="default">
                    <Eye size={9} /> {snapshot.behavior.windshieldMirror ? 'MIRROR HUD ON' : 'MIRROR OFF'}
                  </Badge>
                  <Badge tone="default">
                    <ShieldCheck size={9} /> {snapshot.behavior.audioEnabled ? 'HRTF SONAR ON' : 'SONAR OFF'}
                  </Badge>
                </div>
              </div>
            </div>
          </Panel>

          <Panel className="panel-pad">
            <PanelHead
              icon={<Radio size={14} />}
              title="Convoy Uplink"
              sub="1-tap pairing · signed beacons · ephemeral room secret"
              right={<Badge tone={snapshot.convoyPeers.some((peer) => peer.online) ? 'emerald' : 'default'}>
                <Dot tone={snapshot.convoyPeers.some((peer) => peer.online) ? 'live' : 'off'} />
                {snapshot.convoyPeers.filter((peer) => peer.online).length} ONLINE
              </Badge>}
            />
            <div className="capability-list">
              <div className="capability-row">
                <span>Mesh room</span>
                <strong>{snapshot.mesh.room}</strong>
              </div>
              <div className="capability-row">
                <span>Signing key</span>
                <strong>{snapshot.identity.signerIdHex.toUpperCase()}</strong>
              </div>
              <div className="capability-row">
                <span>Transport</span>
                <strong>{snapshot.mesh.path.toUpperCase()} · {snapshot.mesh.latencyMs.toFixed(0)}MS</strong>
              </div>
              <div className="capability-row">
                <span>Convoy beacon</span>
                <strong>2.0 s · ECDSA SIGNED</strong>
              </div>
              <div className="capability-row">
                <span>Cloud account</span>
                <strong>NONE REQUIRED</strong>
              </div>
            </div>
            <div className="notice">
              The URL fragment never reaches a server. Open the link on another device in radio range to exchange signed convoy
              beacons. The room secret rotates on demand.
            </div>
          </Panel>
        </div>

        <div className="convoy-right">
          <Panel className="panel-pad" data-testid="blackbox-vault">
            <PanelHead
              icon={<Video size={14} />}
              title="BlackBox Vault"
              sub="Local RAM ring · fflate archive · OPFS mirror"
              right={
                <Badge tone={snapshot.recording.active ? 'crimson' : 'default'}>
                  <Dot tone={snapshot.recording.active ? 'crimson' : 'off'} /> {snapshot.recording.active ? 'RECORDING' : 'STANDBY'}
                </Badge>
              }
            />
            <canvas ref={canvasRef} width={640} height={220} className="hud-canvas" aria-label="BlackBox evidence HUD" />
            <div className="vault-stats" style={{ marginTop: 10 }}>
              <div className="vault-stat">
                <span>BUFFER</span>
                <strong>{snapshot.recording.bufferedSeconds}s</strong>
              </div>
              <div className="vault-stat">
                <span>INCIDENTS</span>
                <strong>{snapshot.incidents.length}</strong>
              </div>
              <div className="vault-stat">
                <span>SAMPLES</span>
                <strong>{telemetrySamples}</strong>
              </div>
            </div>
            <div className="row gap-8" style={{ marginTop: 10, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-tiny" onClick={() => runtime.armDashcam(canvasRef.current ?? undefined)} data-testid="vault-arm">
                <Camera size={11} /> ARM 60s LOOP
              </button>
              <button type="button" className="btn btn-danger btn-tiny" onClick={() => runtime.captureManualIncident()} data-testid="vault-capture">
                <CircleDot size={11} /> CAPTURE NOW
              </button>
              <button type="button" className="btn btn-tiny" onClick={() => runtime.stopDashcam()}>
                STOP
              </button>
            </div>

            <div className="spacer-12" />
            {snapshot.incidents.length === 0 ? (
              <EmptyState icon={<FileArchive size={20} />}>
                The vault is empty. Trigger a hard-brake event, or capture a signed evidence snapshot now.
              </EmptyState>
            ) : (
              <div className="vault-list">
                {snapshot.incidents.map((item) => (
                  <div className="incident-card" key={item.id} data-testid="incident-row">
                    <div className="incident-top">
                      <span className="incident-kind">
                        <AlertTriangle /> {item.kind.replace('-', ' ')}
                      </span>
                      <span className="incident-id">{item.id}</span>
                    </div>
                    <div className="incident-note">{item.note}</div>
                    <div className="incident-meta">
                      <span>{timeAgo(item.at)}</span>
                      <span>
                        SPEED <strong>{kmh(item.speedMps)} km/h</strong>
                      </span>
                      <span>
                        PEAK <strong>{item.gForce.toFixed(2)}g</strong>
                      </span>
                      <span>
                        SAMPLES <strong>{item.telemetrySamples}</strong>
                      </span>
                    </div>
                    <div className="incident-actions">
                      <button
                        type="button"
                        className="btn btn-tiny"
                        onClick={() => void exportZip(item)}
                        disabled={busy !== null}
                        data-testid="export-zip"
                      >
                        <Download size={10} /> {busy === `zip:${item.id}` ? 'ZIPPING…' : 'EXPORT ZIP'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-cyan btn-tiny"
                        onClick={() => void renderClip(item)}
                        disabled={busy !== null}
                        data-testid="export-vertical"
                      >
                        <Film size={10} /> {busy === `clip:${item.id}` ? `${Math.round(clipProgress * 100)}%` : '9:16 CLIP'}
                      </button>
                    </div>
                    {busy === `clip:${item.id}` ? (
                      <div className="progress" style={{ marginTop: 8 }}>
                        <i style={{ width: `${clipProgress * 100}%` }} />
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel className="panel-pad" data-testid="vertical-preview">
            <PanelHead
              icon={<Film size={14} />}
              title="Saved My Car · 9:16"
              sub="Render a vertical evidence canvas from the latest incident"
              right={<Badge tone="violet">SOCIAL</Badge>}
            />
            <div className="vertical-preview">
              <div className="vp-brand">GREENWAVE // SAVED MY CAR</div>
              <div className="vp-hero">
                <strong>SAVED</strong>
                <em>MY CAR.</em>
              </div>
              <div className="vp-bottom">
                <div className="vp-speed">{incident ? kmh(incident.speedMps) : kmh(snapshot.vehicle.speedMps)}</div>
                <div className="vp-label">KM/H · {incident ? `${incident.gForce.toFixed(2)} G` : 'LIVE FEED'} · SIGNED MESH</div>
              </div>
            </div>
            <div className="row gap-8" style={{ marginTop: 12, flexWrap: 'wrap' }}>
              {incident ? (
                <button type="button" className="btn btn-primary btn-tiny" onClick={() => void renderClip(incident)} disabled={busy !== null} data-testid="vertical-preview-render">
                  <Film size={11} /> {busy === `clip:${incident.id}` ? 'RENDERING…' : 'GENERATE 9:16 CLIP'}
                </button>
              ) : (
                <button type="button" className="btn btn-tiny" onClick={() => runtime.captureManualIncident()} data-testid="vertical-preview-capture">
                  <CircleDot size={11} /> CAPTURE FIRST INCIDENT
                </button>
              )}
              <span className="mono muted" style={{ fontSize: 7.5 }}>
                1080 × 1920 · VP9 · LOCAL ONLY
              </span>
            </div>
            <div className="notice">
              The vertical canvas includes speed, peak G, incident kind, and a live GreenWave ribbon. Nothing is uploaded. The archive
              ZIP bundles telemetry.json, manifest.json, incident.md and the optional WebM clip.
            </div>
          </Panel>

          <div className="notice" style={{ marginTop: 0 }}>
            {toast ?? 'BlackBox evidence persists locally. Ephemeral signing keys are never included in exports.'}
          </div>
        </div>
      </div>
    </div>
  );
}
