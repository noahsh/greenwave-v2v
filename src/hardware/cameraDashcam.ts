/**
 * Real camera dashcam: getUserMedia (rear camera by default) feeding a
 * MediaRecorder loop that retains the last ~60 s of WebM/MP4 in RAM. The loop
 * is exposed as a playable snapshot, frozen incident evidence and a preview
 * MediaStream for the cockpit.
 *
 * Browser-only at runtime, but every exported helper is dependency-free so it
 * can be unit-tested in Node without DOM mocks.
 */

export type CameraFacingMode = 'environment' | 'user';

export interface CameraStartOptions {
  facingMode?: CameraFacingMode;
  width?: number;
  height?: number;
  fps?: number;
}

export interface CameraDashcamState {
  active: boolean;
  supported: boolean;
  facingMode: CameraFacingMode;
  error: string | null;
  bufferedSeconds: number;
  mimeType: string;
  width: number;
  height: number;
}

/** Structural subset of the MediaRecorder constructor used for MIME probing. */
export interface MediaRecorderLike {
  isTypeSupported(type: string): boolean;
}

interface CameraChunk {
  blob: Blob;
  at: number;
}

interface ResolvedCameraOptions {
  facingMode: CameraFacingMode;
  width: number;
  height: number;
  fps: number;
}

export const CAMERA_WINDOW_SECONDS = 60;
export const CAMERA_TIMESLICE_MS = 1_000;
export const CAMERA_MAX_CHUNKS = 64;
export const CAMERA_MAX_EVIDENCE = 3;
export const CAMERA_DEFAULT_WIDTH = 1280;
export const CAMERA_DEFAULT_HEIGHT = 720;
export const CAMERA_DEFAULT_FPS = 30;

/** Preference order: WebM first so header + cluster concatenation stays playable. */
export const CAMERA_MIME_CANDIDATES: readonly string[] = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4',
];

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Merge defaults and clamp the requested geometry: width 160–3840, height 120–2160, fps 1–60. */
export function normalizeCameraOptions(options: CameraStartOptions = {}): ResolvedCameraOptions {
  return {
    facingMode: options.facingMode === 'user' ? 'user' : 'environment',
    width: clampInt(options.width, CAMERA_DEFAULT_WIDTH, 160, 3840),
    height: clampInt(options.height, CAMERA_DEFAULT_HEIGHT, 120, 2160),
    fps: clampInt(options.fps, CAMERA_DEFAULT_FPS, 1, 60),
  };
}

/** Return the first MIME type the recorder accepts, or '' when none are advertised. */
export function chooseCameraMime(recorder: MediaRecorderLike | null | undefined): string {
  if (!recorder || typeof recorder.isTypeSupported !== 'function') return '';
  for (const mime of CAMERA_MIME_CANDIDATES) {
    try {
      if (recorder.isTypeSupported(mime)) return mime;
    } catch {
      // A throwing probe just means "not supported"; try the next container.
    }
  }
  return '';
}

/**
 * Keep the newest chunks inside the rolling window and hard chunk cap.
 * `chunks` is never mutated; the returned array is a tail slice.
 */
export function retainRecentChunks<T extends { at: number }>(
  chunks: readonly T[],
  newestAt: number,
  windowMs: number = CAMERA_WINDOW_SECONDS * 1000,
  maxChunks: number = CAMERA_MAX_CHUNKS,
  minChunks = 4,
): T[] {
  if (chunks.length === 0) return [];
  const safeMax = Math.max(1, Math.floor(maxChunks));
  const safeMin = Math.min(safeMax, Math.max(0, Math.floor(minChunks)));
  let start = 0;
  while (chunks.length - start > safeMax) start += 1;
  while (chunks.length - start > safeMin && newestAt - chunks[start].at > windowMs) {
    start += 1;
  }
  return chunks.slice(start);
}

/** Rounded, capped duration implied by the oldest/newest retained timestamp (ms). */
export function bufferedSecondsBetween(
  oldestAt: number | null,
  newestAt: number | null,
  windowSeconds: number = CAMERA_WINDOW_SECONDS,
): number {
  if (
    oldestAt === null ||
    newestAt === null ||
    !Number.isFinite(oldestAt) ||
    !Number.isFinite(newestAt) ||
    newestAt <= oldestAt
  ) {
    return 0;
  }
  const cap = Math.max(0, windowSeconds);
  return Math.min(cap, Math.round((newestAt - oldestAt) / 1000));
}

/** File extension matching the recorder's container, used for `camera.webm`/`camera.mp4`. */
export function cameraClipExtension(mimeType: string): 'webm' | 'mp4' {
  return mimeType.toLowerCase().includes('mp4') ? 'mp4' : 'webm';
}

function readErrorField(error: unknown, field: 'name' | 'message'): string {
  if (typeof error !== 'object' || error === null) {
    return typeof error === 'string' && field === 'message' ? error : '';
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : '';
}

/** Map getUserMedia/MediaRecorder failures to actionable, human-readable messages. */
export function describeCameraError(error: unknown): string {
  const name = readErrorField(error, 'name');
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'Camera permission denied. Allow camera access for this site in browser settings.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No camera was found on this device.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'The camera is busy in another app. Close it and try again.';
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'The camera does not support the requested direction, resolution or frame rate.';
    case 'SecurityError':
      return 'Camera access requires HTTPS or localhost.';
    case 'AbortError':
      return 'Camera start was interrupted. Try again.';
    case 'TypeError':
      return 'Camera constraints are invalid on this device.';
    default: {
      const message = readErrorField(error, 'message');
      return message || 'Camera could not start.';
    }
  }
}

function isSecureCameraContext(): boolean {
  // Non-window runtimes fail the capability check first; they are not "insecure".
  if (typeof window === 'undefined') return true;
  if (typeof window.isSecureContext === 'boolean') return window.isSecureContext;
  const { protocol, hostname } = window.location;
  return (
    protocol === 'https:' ||
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]'
  );
}

function mediaRecorderConstructor(): typeof MediaRecorder | undefined {
  return typeof MediaRecorder === 'undefined' ? undefined : MediaRecorder;
}

function stopStream(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) {
    try {
      track.stop();
    } catch {
      // Track may already be ended by the OS.
    }
  }
}

function describeRecorderEvent(event: Event): string {
  if (typeof ErrorEvent !== 'undefined' && event instanceof ErrorEvent && event.message) {
    return `Camera recording failed: ${event.message}`;
  }
  return 'Camera recording failed. Restart the dashcam.';
}

async function requestCameraStream(
  settings: ResolvedCameraOptions,
  strictFacing: boolean,
): Promise<MediaStream> {
  const video: MediaTrackConstraints = {
    facingMode: strictFacing ? { exact: settings.facingMode } : { ideal: settings.facingMode },
    width: { ideal: settings.width },
    height: { ideal: settings.height },
    frameRate: { ideal: settings.fps, max: settings.fps },
  };
  // Audio is deliberately never requested: evidence is video-only and local.
  return navigator.mediaDevices.getUserMedia({ audio: false, video });
}

export class CameraDashcam {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private recorder: MediaRecorder | null = null;
  private headerBlob: Blob | null = null;
  private headerAt = 0;
  private chunks: CameraChunk[] = [];
  private evidence: Blob[] = [];
  private active = false;
  private starting: Promise<boolean> | null = null;
  private session = 0;
  private facingMode: CameraFacingMode = 'environment';
  private options: ResolvedCameraOptions = normalizeCameraOptions();
  private lastError: string | null = null;
  private mimeType = '';
  private width = 0;
  private height = 0;

  /** True only when getUserMedia and MediaRecorder both exist. */
  isSupported(): boolean {
    if (typeof navigator === 'undefined') return false;
    const media = navigator.mediaDevices;
    if (!media || typeof media.getUserMedia !== 'function') return false;
    return typeof MediaRecorder !== 'undefined';
  }

  /** Current capture state; `supported` is probed live and never cached. */
  get state(): CameraDashcamState {
    return {
      active: this.active,
      supported: this.isSupported(),
      facingMode: this.facingMode,
      error: this.lastError,
      bufferedSeconds: this.bufferedSeconds,
      mimeType: this.mimeType,
      width: this.width,
      height: this.height,
    };
  }

  /** Live camera MediaStream for a preview element, or null while stopped. */
  get previewStream(): MediaStream | null {
    return this.stream;
  }

  /** Whole seconds retained by the circular buffer, rounded and capped at 60. */
  get bufferedSeconds(): number {
    const newestAt = this.chunks.length > 0 ? this.chunks[this.chunks.length - 1].at : this.headerAt;
    return bufferedSecondsBetween(
      this.headerAt > 0 ? this.headerAt : null,
      newestAt > 0 ? newestAt : null,
    );
  }

  /** Number of frozen evidence clips retained in RAM (max 3). */
  get evidenceCount(): number {
    return this.evidence.length;
  }

  /**
   * Attach (or detach with null) the preview element, bind the live stream and
   * start muted inline playback. Keeps the element across stop() restarts.
   */
  attachPreview(video: HTMLVideoElement | null): void {
    if (this.video && this.video !== video) {
      this.video.srcObject = null;
    }
    this.video = video;
    if (!video) return;
    video.muted = true;
    video.playsInline = true;
    if (!this.stream) return;
    video.srcObject = this.stream;
    this.playPreview(video);
  }

  /**
   * Acquire the camera and start the 60 s loop. Idempotent while active; a
   * concurrent call shares the in-flight promise. Returns false with state.error
   * on unsupported browsers, insecure origins, denied permission or no device.
   */
  start(options: CameraStartOptions = {}): Promise<boolean> {
    if (this.active) return Promise.resolve(true);
    if (this.starting) return this.starting;
    return this.launch(options, false);
  }

  /**
   * Stop the recorder and camera tracks, clear the preview srcObject and keep
   * the last retained window available to snapshot(). Evidence is preserved.
   */
  stop(): void {
    this.session += 1;
    this.active = false;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Recorder may have already faulted.
        }
      }
    }
    stopStream(this.stream);
    this.stream = null;
    this.releasePreview();
    this.width = 0;
    this.height = 0;
  }

  /** Begin (or verify) the 1 s MediaRecorder timeslice loop; needs a live stream. */
  startClip(): boolean {
    if (this.recorder && this.recorder.state !== 'inactive') return true;
    return this.startClipForSession(this.session);
  }

  /** Playable blob of the retained ~60 s (header chunk + recent clusters), or null. */
  snapshot(): Blob | null {
    if (!this.headerBlob) return null;
    const parts: BlobPart[] = [this.headerBlob];
    for (const chunk of this.chunks) parts.push(chunk.blob);
    return new Blob(parts, { type: this.mimeType || 'video/webm' });
  }

  /** Freeze a snapshot for evidence while recording continues; retains max 3. */
  takeIncidentClip(): Blob | null {
    const clip = this.snapshot();
    if (!clip) return null;
    this.evidence.push(clip);
    while (this.evidence.length > CAMERA_MAX_EVIDENCE) this.evidence.shift();
    return clip;
  }

  /** Discard all frozen evidence blobs. */
  clearEvidence(): void {
    this.evidence = [];
  }

  /**
   * Stop and restart on the opposite facing mode. While inactive it only stores
   * the preference. On failure the previous camera is restored when possible.
   */
  async switchFacingMode(): Promise<boolean> {
    if (this.starting) await this.starting;
    if (!this.isSupported()) {
      this.lastError = 'Camera capture is not supported in this browser.';
      return false;
    }
    const previous = this.facingMode;
    const next: CameraFacingMode = previous === 'environment' ? 'user' : 'environment';
    if (!this.active) {
      this.facingMode = next;
      this.lastError = null;
      return true;
    }
    const previousOptions: CameraStartOptions = { ...this.options };
    this.stop();
    this.facingMode = next;
    const switching = this.launch({ ...previousOptions, facingMode: next }, true);
    const attempt = this.session;
    const switched = await switching;
    if (switched) return true;
    // A concurrent stop()/start() superseded this switch; do not resurrect capture.
    if (this.session !== attempt) return false;

    const failure = this.lastError ?? 'The requested camera is unavailable.';
    this.facingMode = previous;
    const restored = await this.launch(
      { ...previousOptions, facingMode: previous },
      false,
    );
    this.lastError = restored
      ? `${failure} Previous camera restored.`
      : `${failure} Previous camera could not be restored.`;
    return false;
  }

  private launch(options: CameraStartOptions, strictFacing: boolean): Promise<boolean> {
    const settings = normalizeCameraOptions({
      facingMode: options.facingMode ?? this.facingMode,
      width: options.width ?? this.options.width,
      height: options.height ?? this.options.height,
      fps: options.fps ?? this.options.fps,
    });
    const task = this.begin(settings, strictFacing);
    this.starting = task;
    task.then(
      () => {
        if (this.starting === task) this.starting = null;
      },
      () => {
        if (this.starting === task) this.starting = null;
      },
    );
    return task;
  }

  private async begin(settings: ResolvedCameraOptions, strictFacing: boolean): Promise<boolean> {
    const session = ++this.session;
    if (!isSecureCameraContext()) {
      this.lastError = 'Camera access requires HTTPS or localhost.';
      return false;
    }
    if (!this.isSupported()) {
      this.lastError =
        'Camera capture is not supported in this browser. Use a browser with getUserMedia and MediaRecorder.';
      return false;
    }

    this.facingMode = settings.facingMode;
    let stream: MediaStream;
    try {
      stream = await requestCameraStream(settings, strictFacing);
    } catch (error) {
      if (session === this.session) this.lastError = describeCameraError(error);
      return false;
    }
    if (session !== this.session) {
      stopStream(stream);
      return false;
    }

    try {
      this.stream = stream;
      this.options = settings;
      const track = stream.getVideoTracks()[0];
      const actual = track?.getSettings();
      this.width = actual?.width ?? settings.width;
      this.height = actual?.height ?? settings.height;
      this.mimeType = '';
      this.headerBlob = null;
      this.headerAt = 0;
      this.chunks = [];
      this.bindPreviewStream();
      if (!this.startClipForSession(session)) {
        this.cleanupCapture();
        return false;
      }
      this.lastError = null;
      return true;
    } catch (error) {
      if (session === this.session) {
        this.lastError = describeCameraError(error);
        this.cleanupCapture();
      }
      return false;
    }
  }

  private startClipForSession(session: number): boolean {
    if (!this.stream) {
      this.lastError = 'Camera stream is not ready.';
      return false;
    }
    const Recorder = mediaRecorderConstructor();
    if (!Recorder) {
      this.lastError = 'MediaRecorder is not available in this browser.';
      return false;
    }
    const mime = chooseCameraMime(Recorder);
    let selectedMime = mime;
    let recorder: MediaRecorder;
    try {
      recorder = new Recorder(this.stream, {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 2_500_000,
      });
    } catch {
      try {
        selectedMime = '';
        recorder = new Recorder(this.stream, { videoBitsPerSecond: 2_500_000 });
      } catch (error) {
        this.lastError = describeCameraError(error);
        return false;
      }
    }
    this.mimeType = recorder.mimeType || selectedMime || 'video/webm';
    this.recorder = recorder;
    this.headerBlob = null;
    this.headerAt = 0;
    this.chunks = [];

    recorder.ondataavailable = (event: BlobEvent): void => {
      if (session !== this.session || this.recorder !== recorder) return;
      if (!event.data || event.data.size === 0) return;
      const at = Date.now();
      if (!this.headerBlob) {
        // First WebM chunk carries the EBML header; later blobs are clusters.
        this.headerBlob = event.data;
        this.headerAt = at;
        return;
      }
      this.chunks.push({ blob: event.data, at });
      this.chunks = retainRecentChunks(this.chunks, at);
    };
    recorder.onerror = (event: Event): void => {
      if (session !== this.session || this.recorder !== recorder) return;
      const message = describeRecorderEvent(event);
      this.stop();
      this.lastError = message;
    };

    try {
      recorder.start(CAMERA_TIMESLICE_MS);
    } catch (error) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      if (this.recorder === recorder) this.recorder = null;
      this.lastError = describeCameraError(error);
      return false;
    }
    this.active = true;
    this.lastError = null;
    return true;
  }

  private bindPreviewStream(): void {
    if (!this.video || !this.stream) return;
    this.video.srcObject = this.stream;
    this.playPreview(this.video);
  }

  private playPreview(video: HTMLVideoElement): void {
    try {
      void Promise.resolve(video.play()).catch(() => undefined);
    } catch {
      // Autoplay may require a user gesture; the stream remains attached.
    }
  }

  private releasePreview(): void {
    if (!this.video) return;
    try {
      this.video.pause();
    } catch {
      // Detached elements can reject pause in old engines.
    }
    this.video.srcObject = null;
  }

  private cleanupCapture(): void {
    this.active = false;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Already inactive.
        }
      }
    }
    stopStream(this.stream);
    this.stream = null;
    this.releasePreview();
    this.width = 0;
    this.height = 0;
  }
}
