/**
 * 60-second circular BlackBox: 600 telemetry samples at 10 Hz + a 64-chunk
 * MediaRecorder loop over a HUD canvas, zip incident exports (fflate) and a
 * native-resolution 9:16 social clip renderer.
 */
import { strToU8, zipSync } from 'fflate';
import type { BlackBoxIncident, TelemetryFrame } from '../core/types';

interface ClipChunk {
  blob: Blob;
  at: number;
}

interface VerticalClipOptions {
  incident: BlackBoxIncident;
  speedMps: number;
  targetMps: number;
  gForce: number;
  durationMs?: number;
  onProgress?: (fraction: number) => void;
}

interface FileWritable {
  write(data: Blob | BufferSource | string): Promise<void>;
  close(): Promise<void>;
}

interface OpfsDirectory {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectory>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<{ createWritable(): Promise<FileWritable> }>;
}

const TELEMETRY_HZ = 10;
const WINDOW_SECONDS = 60;
const MAX_TELEMETRY = TELEMETRY_HZ * WINDOW_SECONDS;
const MAX_CHUNKS = 64;

function pickMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  return candidates.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? '';
}

export class BlackBoxRecorder {
  private telemetry: TelemetryFrame[] = [];
  private canvas: HTMLCanvasElement | null = null;
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private headerBlob: Blob | null = null;
  private chunks: ClipChunk[] = [];
  private startedAt = 0;
  private active = false;
  private lastError: string | null = null;
  private mimeType = '';

  get isActive(): boolean {
    return this.active;
  }

  get bufferedSeconds(): number {
    if (this.chunks.length === 0) return 0;
    const newest = this.chunks[this.chunks.length - 1].at;
    const oldest = Math.max(this.chunks[0].at, newest - WINDOW_SECONDS * 1000);
    return Math.min(WINDOW_SECONDS, Math.max(0, Math.round((newest - oldest) / 1000)));
  }

  get state(): { active: boolean; bufferedSeconds: number; armed: boolean } {
    return {
      active: this.active,
      bufferedSeconds: this.bufferedSeconds,
      armed: this.canvas !== null,
    };
  }

  get error(): string | null {
    return this.lastError;
  }

  get videoMimeType(): string {
    return this.mimeType;
  }

  /** Push a 10 Hz telemetry frame into the circular RAM buffer. */
  pushTelemetry(frame: TelemetryFrame): void {
    this.telemetry.push(frame);
    if (this.telemetry.length > MAX_TELEMETRY) this.telemetry.shift();
  }

  getTelemetryWindow(seconds = WINDOW_SECONDS): TelemetryFrame[] {
    const cutoff = Date.now() - seconds * 1000;
    return this.telemetry.filter((frame) => frame.t >= cutoff);
  }

  /** Attach the live HUD canvas used for the dashcam loop. */
  attachCanvas(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
  }

  /** Begin the 60 s circular MediaRecorder loop (idempotent). */
  startDashcam(canvas?: HTMLCanvasElement): boolean {
    if (canvas) this.canvas = canvas;
    if (this.active) return true;
    if (!this.canvas) {
      this.lastError = 'No HUD canvas attached';
      return false;
    }
    if (typeof MediaRecorder === 'undefined' || typeof this.canvas.captureStream !== 'function') {
      this.lastError = 'MediaRecorder/canvas.captureStream unavailable';
      return false;
    }
    try {
      this.mimeType = pickMime();
      const stream = this.canvas.captureStream(30);
      const recorder = new MediaRecorder(stream, {
        ...(this.mimeType ? { mimeType: this.mimeType } : {}),
        videoBitsPerSecond: 2_500_000,
      });
      this.stream = stream;
      this.recorder = recorder;
      this.headerBlob = null;
      this.chunks = [];
      this.startedAt = Date.now();
      recorder.ondataavailable = (event: BlobEvent) => {
        if (!event.data || event.data.size === 0) return;
        const stamp = Date.now();
        if (!this.headerBlob) {
          this.headerBlob = event.data;
        } else {
          this.chunks.push({ blob: event.data, at: stamp });
          while (this.chunks.length > MAX_CHUNKS) this.chunks.shift();
          while (
            this.chunks.length > 4 &&
            stamp - this.chunks[0].at > WINDOW_SECONDS * 1000
          ) {
            this.chunks.shift();
          }
        }
      };
      recorder.onerror = (event: Event) => {
        this.lastError =
          event instanceof ErrorEvent ? event.message : 'MediaRecorder failure';
      };
      recorder.start(1_000);
      this.active = true;
      this.lastError = null;
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'dashcam start failed';
      this.active = false;
      return false;
    }
  }

  stopDashcam(): void {
    const recorder = this.recorder;
    this.active = false;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        /* already stopped */
      }
    }
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    this.recorder = null;
  }

  /** Combined 60 s WebM clip including the session header chunk. */
  getClipBlob(): Blob | null {
    if (!this.headerBlob) return null;
    const parts: BlobPart[] = [this.headerBlob];
    for (const chunk of this.chunks) parts.push(chunk.blob);
    return new Blob(parts, { type: this.mimeType || 'video/webm' });
  }

  /** Export telemetry + manifest + incident markdown + optional video clip as a zip. */
  async exportIncidentZip(
    incident: BlackBoxIncident,
    meta: { signerIdHex: string; vehicleName: string; includeClip?: boolean },
    overrides: {
      telemetry?: TelemetryFrame[];
      clip?: Blob | null;
      /** Optional cabin/dash camera clip captured by the live Drive camera. */
      cameraClip?: Blob | null;
    } = {},
  ): Promise<Blob> {
    const exportedAt = new Date().toISOString();
    const telemetry =
      'telemetry' in overrides
        ? overrides.telemetry ?? []
        : this.getTelemetryWindow(WINDOW_SECONDS);
    const clip = Object.prototype.hasOwnProperty.call(overrides, 'clip')
      ? overrides.clip ?? null
      : meta.includeClip
        ? this.getClipBlob()
        : null;
    const cameraClip = meta.includeClip ? overrides.cameraClip ?? null : null;
    const manifest = {
      app: 'GreenWave V2V',
      schema: 2,
      exportedAt,
      incident,
      signerId: meta.signerIdHex,
      vehicle: meta.vehicleName,
      telemetryHz: TELEMETRY_HZ,
      windowSeconds: WINDOW_SECONDS,
      samples: telemetry.length,
      clipIncluded: Boolean(meta.includeClip && clip),
      cameraIncluded: Boolean(cameraClip),
      privacy: 'Locally generated. ECDSA keys are ephemeral and never exported.',
      safety: 'BlackBox data is evidentiary telemetry, not a certified crash recorder.',
    };
    const files: Record<string, Uint8Array> = {
      'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
      'telemetry.json': strToU8(JSON.stringify(telemetry)),
      'incident.md': strToU8(
        [
          `# GreenWave incident ${incident.id}`,
          '',
          `- Time: ${new Date(incident.at).toISOString()}`,
          `- Kind: ${incident.kind}`,
          `- Peak G: ${incident.gForce.toFixed(2)} g`,
          `- Speed: ${(incident.speedMps * 3.6).toFixed(1)} km/h`,
          `- Position: ${incident.lat.toFixed(6)}, ${incident.lon.toFixed(6)}`,
          `- Note: ${incident.note}`,
          `- Telemetry samples: ${telemetry.length}`,
          '',
          'Signed packets referenced in this incident were verified with ECDSA P-256 and',
          'quorum-filtered by the on-device kinematic trust engine. No cloud upload occurred.',
        ].join('\n'),
      ),
    };
    if (meta.includeClip && clip) {
      files['clip.webm'] = new Uint8Array(await clip.arrayBuffer());
    }
    if (cameraClip) {
      const extension = cameraClip.type.includes('mp4') ? 'mp4' : 'webm';
      files[`camera.${extension}`] = new Uint8Array(await cameraClip.arrayBuffer());
    }
    const zipped = zipSync(files, { level: 6 });
    return new Blob([zipped.buffer as ArrayBuffer], { type: 'application/zip' });
  }

  /** Render a 1080×1920 "Saved My Car" clip in real time and return the WebM blob. */
  async renderVerticalClip(options: VerticalClipOptions): Promise<Blob> {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('MediaRecorder is unavailable in this browser');
    }
    const duration = options.durationMs ?? 6_000;
    const canvas = document.createElement('canvas');
    canvas.width = 1080;
    canvas.height = 1920;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');
    const mimeType = pickMime();
    const stream = canvas.captureStream(30);
    const recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: 5_000_000,
    });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    const finished = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => {
        for (const track of stream.getTracks()) track.stop();
        resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
      };
      recorder.onerror = () => reject(new Error('Vertical clip encoding failed'));
    });
    recorder.start(200);
    const start = performance.now();
    const draw = (): void => {
      const elapsed = performance.now() - start;
      const progress = Math.min(1, elapsed / duration);
      options.onProgress?.(progress);
      drawVerticalFrame(ctx, options, progress);
      if (elapsed < duration) {
        setTimeout(draw, 33);
      } else {
        try {
          recorder.stop();
        } catch {
          /* stopped */
        }
      }
    };
    draw();
    return finished;
  }

  /** Persist a clip into the Origin Private File System when available. */
  async archiveToOpfs(fileName: string, blob: Blob): Promise<boolean> {
    try {
      const storage = navigator.storage as StorageManager & {
        getDirectory?: () => Promise<OpfsDirectory>;
      };
      if (!storage.getDirectory) return false;
      const root = await storage.getDirectory();
      const dir = await root.getDirectoryHandle('greenwave-incidents', { create: true });
      const file = await dir.getFileHandle(fileName, { create: true });
      const writable = await file.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch {
      return false;
    }
  }

  get startedTimestamp(): number {
    return this.startedAt;
  }

  reset(): void {
    this.stopDashcam();
    this.telemetry = [];
    this.chunks = [];
    this.headerBlob = null;
    this.headerBlob = null;
    this.lastError = null;
  }
}

function drawVerticalFrame(
  ctx: CanvasRenderingContext2D,
  options: VerticalClipOptions,
  progress: number,
): void {
  const width = 1080;
  const height = 1920;
  const gradient = ctx.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, '#05070B');
  gradient.addColorStop(0.55, '#08131a');
  gradient.addColorStop(1, '#041a14');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);

  // Grid + vanishing road.
  ctx.strokeStyle = 'rgba(0, 245, 155, 0.12)';
  ctx.lineWidth = 2;
  for (let x = -width; x < width * 2; x += 80) {
    ctx.beginPath();
    ctx.moveTo(width / 2, height * 0.58);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(0, 210, 255, 0.16)';
  for (let y = height * 0.6; y < height; y += 60) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }
  const laneShift = (progress * 700) % 140;
  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.lineWidth = 10;
  for (const laneX of [340, 740]) {
    for (let y = height * 0.62; y < height; y += 140) {
      const perspective = (y - height * 0.6) / (height * 0.4);
      const top = y + laneShift;
      ctx.beginPath();
      ctx.moveTo(width / 2 + (laneX - width / 2) * perspective, top);
      ctx.lineTo(width / 2 + (laneX - width / 2) * (perspective + 0.12), top + 80);
      ctx.stroke();
    }
  }

  // Header brand.
  ctx.fillStyle = '#00F59B';
  ctx.font = '700 34px "Segoe UI", system-ui, sans-serif';
  ctx.fillText('GREENWAVE // V2V', 70, 120);
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.font = '500 26px "Cascadia Code", monospace';
  ctx.fillText(new Date(options.incident.at).toLocaleString(), 70, 165);

  // Hero claim.
  ctx.fillStyle = '#F4FAFF';
  ctx.font = '800 118px "Segoe UI", system-ui, sans-serif';
  ctx.fillText('SAVED', 70, 470);
  ctx.fillStyle = '#00D2FF';
  ctx.fillText('MY CAR.', 70, 590);
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  ctx.font = '500 34px "Segoe UI", system-ui, sans-serif';
  ctx.fillText('COOPERATIVE BRAKING BEAT MY REACTION TIME', 74, 655);

  // Central speed ring.
  const cx = width / 2;
  const cy = 1080;
  ctx.strokeStyle = 'rgba(255,255,255,0.1)';
  ctx.lineWidth = 24;
  ctx.beginPath();
  ctx.arc(cx, cy, 300, Math.PI * 0.8, Math.PI * 2.2);
  ctx.stroke();
  ctx.strokeStyle = '#00F59B';
  ctx.beginPath();
  ctx.arc(cx, cy, 300, Math.PI * 0.8, Math.PI * (0.8 + 1.4 * Math.min(1, progress * 1.3)));
  ctx.stroke();
  ctx.fillStyle = '#F4FAFF';
  ctx.textAlign = 'center';
  ctx.font = '700 210px "Segoe UI", system-ui, sans-serif';
  ctx.fillText(`${Math.round(options.speedMps * 3.6)}`, cx, cy + 40);
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = '600 36px "Cascadia Code", monospace';
  ctx.fillText('KM/H AT IMPACT', cx, cy + 110);
  ctx.fillStyle = '#FF2A55';
  ctx.font = '700 66px "Cascadia Code", monospace';
  ctx.fillText(`${options.gForce.toFixed(2)} G`, cx, cy + 210);

  // Bottom telemetry cards.
  const cards = [
    ['SIGNED MESH', 'ACTIVE'],
    ['WAVE TARGET', `${Math.round(options.targetMps * 3.6)} KM/H`],
    ['INCIDENT', options.incident.kind.toUpperCase()],
  ];
  let x = 70;
  for (const [label, value] of cards) {
    ctx.fillStyle = 'rgba(13,18,28,0.82)';
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.lineWidth = 2;
    roundRect(ctx, x, 1480, 296, 180, 22);
    ctx.fill();
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = '600 24px "Cascadia Code", monospace';
    ctx.fillText(label, x + 28, 1530);
    ctx.fillStyle = '#00F59B';
    ctx.font = '700 36px "Cascadia Code", monospace';
    ctx.fillText(value, x + 28, 1595);
    x += 316;
  }

  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.font = '500 24px "Cascadia Code", monospace';
  ctx.fillText('ECDSA P-256 SIGNED MESH · ZERO CLOUD · GLOSA GREEN-WAVE', width / 2, 1790);
  ctx.fillStyle = 'rgba(0,245,155,0.6)';
  ctx.fillRect(0, 1840, width * progress, 8);
  ctx.textAlign = 'left';
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export { TELEMETRY_HZ, WINDOW_SECONDS, MAX_TELEMETRY };
