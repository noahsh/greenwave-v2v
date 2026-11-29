/**
 * Live Drive: real GPS + IMU cockpit, signed V2V heartbeats, automatic hard-brake /
 * impact reporting, BlackBox telemetry and geohash room roaming for an actual car.
 * This is intentionally separate from the deterministic six-car demo corridor.
 */
import { bearingDeg, encodeGeohash, haversineM } from '../core/geohash';
import { GeohashRoamer } from '../net/geohashRoamer';
import { IdentityManager } from '../core/cryptoIdentity';
import { FLAG_EMERGENCY, makePacket, signPacket } from '../core/packetCodec';
import { MotionPipeline } from '../core/kalmanMotion';
import type { BlackBoxRecorder } from '../hardware/blackBoxRecorder';
import type { NativeBridge } from '../hardware/nativeBridge';
import type { TriPathMesh } from '../net/triPathMesh';
import type {
  DrivePermission,
  DriveState,
  MotionEstimate,
  RuntimeMessage,
  V2VPacket,
} from '../core/types';

const G = 9.80665;
const MAX_REASONABLE_SPEED = 83; // ~300 km/h
const GPS_STALE_MS = 6_000;

const clamp = (value: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, value));

const emptyMotion = (): MotionEstimate => ({
  timestamp: 0,
  linearAccel: { x: 0, y: 0, z: 0 },
  gravity: { x: 0, y: 0, z: G },
  gForce: 0,
  longitudinalG: 0,
  lateralG: 0,
  verticalG: 0,
  jerk: 0,
  headingDeg: 0,
  speedMps: 0,
  cupholderScore: 0,
  falseAlarmRejected: false,
  impactDetected: false,
  reasons: [],
});

export function createDriveState(): DriveState {
  return {
    active: false,
    starting: false,
    phase: 'off',
    error: null,
    lat: null,
    lon: null,
    accuracyM: null,
    speedMps: 0,
    headingDeg: 0,
    gpsAt: null,
    gpsPermission: 'unknown',
    imuAvailable: false,
    imuPermission: 'unknown',
    motion: emptyMotion(),
    geohash: '',
    startedAt: null,
    elapsedMs: 0,
    distanceM: 0,
    maxSpeedMps: 0,
    packetsSent: 0,
    hazardsReported: 0,
    wakeLock: false,
    fullscreen: false,
    pendingHazards: 0,
  };
}

export type DriveHazardKind = 'pothole' | 'hydroplane' | 'hazard' | 'brake';

interface LiveDriveOptions {
  identity: IdentityManager;
  mesh: TriPathMesh;
  recorder: BlackBoxRecorder;
  bridge: NativeBridge;
  onUpdate: () => void;
  onMessage: (message: string, tone: RuntimeMessage['tone']) => void;
  onIncident: (
    kind: 'hard-brake' | 'impact',
    note: string,
    data: { gForce: number; speedMps: number; lat: number; lon: number },
  ) => void;
  onHazard: (kind: DriveHazardKind, lat: number, lon: number, severity: number) => void;
  onRoomChange: () => void;
  meshPeers: () => number;
}

export class LiveDriveController {
  private state: DriveState = createDriveState();
  private readonly motion = new MotionPipeline();
  private watchId: number | null = null;
  private motionListener: ((event: DeviceMotionEvent) => void) | null = null;
  private visibilityListener: (() => void) | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private roamer: GeohashRoamer | null = null;
  private roamerTimer: ReturnType<typeof setInterval> | null = null;
  private lastFix: { lat: number; lon: number; at: number; speed: number; heading: number } | null =
    null;
  private seq = 0;
  private txChain: Promise<void> = Promise.resolve();
  private brakeStartedAt = 0;
  private lastAutoHazardAt = 0;
  private lastManualHazardAt = 0;
  private lastTelemetryAt = 0;
  private requesting = false;

  constructor(private readonly opts: LiveDriveOptions) {}

  get current(): DriveState {
    return this.state;
  }

  get isSupported(): boolean {
    return typeof navigator !== 'undefined' && Boolean(navigator.geolocation);
  }

  /** Requires a user gesture (especially for iOS motion permission). */
  async start(): Promise<boolean> {
    if (this.state.active) return true;
    if (this.requesting) return false;
    if (!this.isSupported) {
      this.state = {
        ...createDriveState(),
        phase: 'error',
        gpsPermission: 'unsupported',
        error: 'This browser does not expose geolocation.',
      };
      this.opts.onUpdate();
      return false;
    }
    this.requesting = true;
    this.state = {
      ...createDriveState(),
      starting: true,
      phase: 'starting',
    };
    this.opts.onUpdate();

    // Must be initiated first while the tap's transient activation is still alive.
    const motionPermission = await this.requestMotionPermission();
    this.state = {
      ...this.state,
      imuPermission: motionPermission,
      imuAvailable: false,
    };
    if (motionPermission === 'denied') {
      this.opts.onMessage('Motion access denied · GPS-only Drive mode', 'warn');
    }
    void this.tryFullscreen();
    void this.acquireWakeLock();

    let firstResolved = false;
    const geoReady = new Promise<boolean>((resolve) => {
      const finish = (ok: boolean): void => {
        if (firstResolved) return;
        firstResolved = true;
        resolve(ok);
      };
      try {
        this.watchId = navigator.geolocation.watchPosition(
          (position) => {
            this.handleFix(position);
            finish(true);
          },
          (error) => {
            const denied = error.code === error.PERMISSION_DENIED;
            this.state = {
              ...this.state,
              gpsPermission: denied ? 'denied' : this.state.gpsPermission,
              error: denied
                ? 'Location permission denied. Enable precise location for this site.'
                : error.message || 'GPS signal unavailable.',
              phase: denied && this.state.lat === null ? 'error' : this.state.phase,
            };
            this.opts.onUpdate();
            if (!this.state.active) finish(!denied);
          },
          { enableHighAccuracy: true, maximumAge: 1_000, timeout: 15_000 },
        );
      } catch (error) {
        this.state = {
          ...this.state,
          phase: 'error',
          error: error instanceof Error ? error.message : 'Could not start GPS.',
        };
        this.opts.onUpdate();
        finish(false);
      }
      // Don't hold the Start button hostage to a slow first GPS fix. Drive becomes
      // active as WAITING GPS and starts broadcasting only once a fix exists.
      setTimeout(() => finish(true), 4_500);
    });

    const geoOk = await geoReady;
    if (!geoOk) {
      this.cleanupSensors();
      void this.opts.bridge.keepAwake(false);
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
      }
      this.state = { ...this.state, active: false, starting: false, phase: 'error' };
      this.requesting = false;
      this.opts.onUpdate();
      return false;
    }

    this.state = {
      ...this.state,
      active: true,
      starting: false,
      phase: this.state.lat === null ? 'waiting-gps' : 'live',
      startedAt: Date.now(),
      elapsedMs: 0,
      distanceM: 0,
      maxSpeedMps: 0,
      packetsSent: 0,
      hazardsReported: 0,
      error: this.state.gpsPermission === 'denied' ? this.state.error : null,
    };

    if (this.state.imuAvailable) {
      this.motionListener = (event: DeviceMotionEvent) => this.handleMotion(event);
      window.addEventListener('devicemotion', this.motionListener);
    }
    this.visibilityListener = () => {
      if (document.visibilityState === 'visible' && this.state.active) {
        void this.acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', this.visibilityListener);

    this.timers.push(setInterval(() => this.telemetryTick(), 100));
    this.timers.push(setInterval(() => void this.sendHeartbeat(), 500));
    this.roamerTimer = setInterval(() => this.tickRoamer(), 1_500);

    this.requesting = false;
    this.opts.onMessage('Live Drive armed · GPS + IMU · signed geohash mesh', 'good');
    this.opts.onUpdate();
    return true;
  }

  stop(): void {
    if (!this.state.active && !this.state.starting) return;
    this.cleanupSensors();
    void this.opts.bridge.keepAwake(false);
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    const distance = this.state.distanceM;
    this.state = {
      ...this.state,
      active: false,
      starting: false,
      phase: 'off',
      wakeLock: false,
      fullscreen: false,
      error: null,
    };
    this.opts.onMessage(
      `Drive ended · ${(distance / 1000).toFixed(2)} km · ${this.state.hazardsReported} hazards shared`,
      'info',
    );
    this.opts.onUpdate();
  }

  private async requestMotionPermission(): Promise<DrivePermission> {
    if (typeof DeviceMotionEvent === 'undefined') return 'unsupported';
    const api = DeviceMotionEvent as unknown as {
      requestPermission?: () => Promise<'granted' | 'denied'>;
    };
    if (typeof api.requestPermission === 'function') {
      try {
        return (await api.requestPermission()) === 'granted' ? 'granted' : 'denied';
      } catch {
        return 'denied';
      }
    }
    return 'granted';
  }

  private async acquireWakeLock(): Promise<void> {
    try {
      const result = await this.opts.bridge.keepAwake(true);
      this.state = { ...this.state, wakeLock: result.ok };
      this.opts.onUpdate();
    } catch {
      this.state = { ...this.state, wakeLock: false };
    }
  }

  private async tryFullscreen(): Promise<void> {
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
        this.state = { ...this.state, fullscreen: true };
      }
    } catch {
      this.state = { ...this.state, fullscreen: false };
    }
  }

  private handleFix(position: GeolocationPosition): void {
    const now = Date.now();
    const lat = position.coords.latitude;
    const lon = position.coords.longitude;
    const rawSpeed = Number.isFinite(position.coords.speed)
      ? clamp(position.coords.speed ?? 0, 0, MAX_REASONABLE_SPEED)
      : null;
    const rawHeading = Number.isFinite(position.coords.heading)
      ? ((position.coords.heading ?? 0) + 360) % 360
      : null;
    let segment = 0;
    let heading = rawHeading ?? this.state.headingDeg;
    let speed = rawSpeed ?? 0;
    const previousFix = this.lastFix;

    if (this.lastFix) {
      const dt = Math.max(0.2, (now - this.lastFix.at) / 1000);
      const distance = haversineM(this.lastFix, { lat, lon });
      if (distance < 2_500) {
        segment = distance;
        if (rawSpeed === null) speed = clamp(distance / dt, 0, MAX_REASONABLE_SPEED);
        if (rawHeading === null && distance > 2) {
          heading = bearingDeg(this.lastFix, { lat, lon });
        }
      }
    }

    if (this.state.gpsAt !== null && now - this.state.gpsAt < 2_000 && this.state.speedMps > 0) {
      speed = this.state.speedMps * 0.45 + speed * 0.55;
    }
    speed = clamp(speed, 0, MAX_REASONABLE_SPEED);
    const distanceM = this.state.distanceM + segment;
    this.lastFix = { lat, lon, at: now, speed, heading };
    this.state = {
      ...this.state,
      lat,
      lon,
      accuracyM: Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : null,
      speedMps: speed,
      headingDeg: heading,
      gpsAt: now,
      gpsPermission: 'granted',
      phase: 'live',
      distanceM,
      maxSpeedMps: Math.max(this.state.maxSpeedMps, speed),
      geohash: encodeGeohash(lat, lon, 6),
      error: null,
    };
    if (previousFix) {
      const dt = (now - previousFix.at) / 1000;
      const decel = (speed - previousFix.speed) / dt;
      const accuracy = position.coords.accuracy;
      if (
        dt > 0.4 &&
        dt < 4 &&
        Number.isFinite(decel) &&
        decel < -3.2 &&
        speed > 5 &&
        accuracy <= 80
      ) {
        this.triggerGpsBrake(Math.abs(decel) / G, now);
      }
    }
    this.ensureRoamer();
    this.tickTelemetry(now);
    this.opts.onUpdate();
  }

  /** GPS-speed fallback so auto panic-braking works even in an odd phone mount orientation. */
  private triggerGpsBrake(gForce: number, now: number): void {
    if (now - this.lastAutoHazardAt < 10_000) return;
    this.lastAutoHazardAt = now;
    const g = Math.max(gForce, this.state.motion.gForce);
    this.reportHazard('brake', true, 82);
    this.opts.onIncident('hard-brake', 'GPS speed drop · live Drive', {
      gForce: g,
      speedMps: this.state.speedMps,
      lat: this.state.lat ?? 0,
      lon: this.state.lon ?? 0,
    });
    this.opts.onMessage('Automatic hard-brake detected from GPS speed drop', 'critical');
  }

  private ensureRoamer(): void {
    if (this.roamer) return;
    this.roamer = new GeohashRoamer({
      getPosition: () => ({
        lat: this.state.lat ?? 0,
        lon: this.state.lon ?? 0,
        headingDeg: this.state.headingDeg,
        speedMps: this.state.speedMps,
      }),
      onEnterRoom: (room) => {
        this.opts.mesh.switchRoom(room);
        this.opts.onRoomChange();
        this.state = { ...this.state, geohash: room };
        this.opts.onMessage(`Live mesh room → ${room}`, 'info');
      },
      onPrewarmRoom: (room) => this.opts.mesh.prewarmRoom(room),
      prewarmSeconds: 15,
    });
    const room = this.roamer.current.current;
    this.opts.mesh.switchRoom(room);
    this.state = { ...this.state, geohash: room };
    this.opts.onRoomChange();
  }

  private tickRoamer(): void {
    if (!this.state.active || !this.roamer) return;
    this.roamer.tick();
    this.state = { ...this.state, geohash: this.roamer.current.current };
  }

  private handleMotion(event: DeviceMotionEvent): void {
    if (!this.state.active) return;
    const includingGravity = event.accelerationIncludingGravity;
    const acceleration = event.acceleration;
    let ax: number | null = includingGravity?.x ?? null;
    let ay: number | null = includingGravity?.y ?? null;
    let az: number | null = includingGravity?.z ?? null;
    if (ax === null || ay === null || az === null) {
      if (!acceleration || acceleration.x === null || acceleration.y === null || acceleration.z === null) {
        return;
      }
      ax = acceleration.x;
      ay = acceleration.y;
      az = acceleration.z + G;
    }
    const estimate = this.motion.push({
      t: Date.now(),
      ax,
      ay,
      az,
      gx: event.rotationRate?.alpha ? (event.rotationRate.alpha * Math.PI) / 180 : undefined,
      gy: event.rotationRate?.beta ? (event.rotationRate.beta * Math.PI) / 180 : undefined,
      gz: event.rotationRate?.gamma ? (event.rotationRate.gamma * Math.PI) / 180 : undefined,
      headingDeg: this.state.headingDeg,
      speedMps: this.state.speedMps,
      lat: this.state.lat ?? 0,
      lon: this.state.lon ?? 0,
      brakePct: 0,
    });
    this.state = {
      ...this.state,
      motion: estimate,
      imuAvailable: true,
      imuPermission: 'granted',
    };
    this.detectAutoHazard(estimate);
  }

  private detectAutoHazard(estimate: MotionEstimate): void {
    const now = Date.now();
    if (this.state.gpsAt === null || now - this.state.gpsAt > GPS_STALE_MS) return;
    if (estimate.falseAlarmRejected) {
      this.brakeStartedAt = 0;
      return;
    }
    if (
      estimate.impactDetected &&
      now - this.lastAutoHazardAt > 12_000 &&
      this.state.speedMps > 3
    ) {
      this.lastAutoHazardAt = now;
      this.reportHazard('hazard', true, 90);
      this.opts.onIncident('impact', 'Automatic impact detection · live Drive', {
        gForce: estimate.gForce,
        speedMps: this.state.speedMps,
        lat: this.state.lat ?? 0,
        lon: this.state.lon ?? 0,
      });
      return;
    }
    const braking = estimate.longitudinalG < -0.35 && this.state.speedMps > 4;
    if (!braking) {
      this.brakeStartedAt = 0;
      return;
    }
    if (this.brakeStartedAt === 0) this.brakeStartedAt = now;
    if (now - this.brakeStartedAt < 280 || now - this.lastAutoHazardAt < 10_000) return;
    this.lastAutoHazardAt = now;
    this.brakeStartedAt = 0;
    this.reportHazard('brake', true, 82);
    this.opts.onIncident('hard-brake', 'Automatic hard-brake detection · live Drive', {
      gForce: estimate.gForce,
      speedMps: this.state.speedMps,
      lat: this.state.lat ?? 0,
      lon: this.state.lon ?? 0,
    });
  }

  reportPothole(): boolean {
    return this.reportHazard('pothole');
  }

  reportHydroplane(): boolean {
    return this.reportHazard('hydroplane');
  }

  reportDebris(): boolean {
    return this.reportHazard('hazard');
  }

  reportHazard(kind: DriveHazardKind, automatic = false, severityOverride?: number): boolean {
    if (!this.state.active || this.state.lat === null || this.state.lon === null) return false;
    const lat = this.state.lat;
    const lon = this.state.lon;
    const now = Date.now();
    if (!automatic && now - this.lastManualHazardAt < 1_500) return false;
    if (!automatic) this.lastManualHazardAt = now;
    const severity = severityOverride ?? (kind === 'pothole' ? 70 : kind === 'hydroplane' ? 82 : kind === 'brake' ? 85 : 60);
    const type: V2VPacket['type'] =
      kind === 'pothole'
        ? 'pothole'
        : kind === 'hydroplane'
          ? 'hydroplane'
          : kind === 'brake'
            ? 'brake'
            : 'hazard';
    const packet = makePacket({
      type,
      timestampMs: now,
      seq: this.nextSeq(),
      lat,
      lon,
      speedMps: this.state.speedMps,
      headingDeg: this.state.headingDeg,
      accelXMg: Math.round(this.state.motion.longitudinalG * 1000),
      accelYMg: Math.round(this.state.motion.lateralG * 1000),
      accelZMg: Math.round(this.state.motion.verticalG * 1000),
      brakePct: kind === 'brake' ? 90 : 0,
      severity,
      confidencePct: 92,
      ttlMs: type === 'brake' ? 2_500 : 60_000,
      flags: type === 'brake' ? FLAG_EMERGENCY : 0,
    });
    this.state = {
      ...this.state,
      hazardsReported: this.state.hazardsReported + 1,
      pendingHazards: this.state.pendingHazards + 1,
    };
    this.opts.onHazard(kind, lat, lon, severity);
    this.opts.onMessage(
      `${automatic ? 'Auto' : 'Shared'} ${kind} hazard · signed to geohash ${this.state.geohash || 'pending'}`,
      kind === 'brake' ? 'critical' : 'warn',
    );
    void this.transmit(packet, () => {
      this.state = {
        ...this.state,
        pendingHazards: Math.max(0, this.state.pendingHazards - 1),
      };
      this.opts.onUpdate();
    });
    this.opts.onUpdate();
    return true;
  }

  private async sendHeartbeat(): Promise<void> {
    if (
      !this.state.active ||
      this.state.lat === null ||
      this.state.lon === null ||
      this.state.gpsAt === null ||
      Date.now() - this.state.gpsAt > GPS_STALE_MS
    ) {
      return;
    }
    const packet = makePacket({
      type: 'heartbeat',
      timestampMs: Date.now(),
      seq: this.nextSeq(),
      lat: this.state.lat,
      lon: this.state.lon,
      speedMps: this.state.speedMps,
      headingDeg: this.state.headingDeg,
      accelXMg: Math.round(this.state.motion.longitudinalG * 1000),
      accelYMg: Math.round(this.state.motion.lateralG * 1000),
      accelZMg: Math.round(this.state.motion.verticalG * 1000),
      brakePct:
        this.state.motion.longitudinalG < -0.2
          ? Math.min(100, Math.round(-this.state.motion.longitudinalG * 160))
          : 0,
      confidencePct: 92,
      ttlMs: 3_000,
    });
    await this.transmit(packet);
  }

  private nextSeq(): number {
    this.seq = (this.seq + 1) & 0xffff;
    return this.seq;
  }

  private transmit(packet: V2VPacket, after?: () => void): Promise<boolean> {
    let sent = false;
    this.txChain = this.txChain.then(async () => {
      try {
        const signed = await signPacket(packet, this.opts.identity);
        await this.opts.mesh.broadcastFrame(signed.frame);
        sent = true;
        this.state = { ...this.state, packetsSent: this.state.packetsSent + 1 };
        this.opts.onUpdate();
      } catch {
        this.opts.onMessage('Live packet signing/broadcast failed', 'warn');
      } finally {
        after?.();
      }
    });
    return this.txChain.then(() => sent);
  }

  private telemetryTick(): void {
    if (!this.state.active) return;
    this.tickTelemetry();
  }

  private tickTelemetry(now = Date.now()): void {
    if (!this.state.active) return;
    const startedAt = this.state.startedAt ?? now;
    const gpsAge = this.state.gpsAt === null ? Number.POSITIVE_INFINITY : now - this.state.gpsAt;
    const phase =
      gpsAge > 15_000 ? 'waiting-gps' : this.state.phase === 'off' ? 'live' : this.state.phase;
    this.state = {
      ...this.state,
      elapsedMs: now - startedAt,
      phase,
    };
    if (now - this.lastTelemetryAt < 95) return;
    this.lastTelemetryAt = now;
    this.opts.recorder.pushTelemetry({
      t: now,
      speedMps: this.state.speedMps,
      gForce: this.state.motion.gForce,
      longG: this.state.motion.longitudinalG,
      latG: this.state.motion.lateralG,
      brakePct: this.state.motion.longitudinalG < -0.2 ? 80 : 0,
      targetMps: 0,
      lat: this.state.lat ?? 0,
      lon: this.state.lon ?? 0,
      headingDeg: this.state.headingDeg,
      meshPeers: this.opts.meshPeers(),
      hazardCount: this.state.hazardsReported,
    });
    this.opts.onUpdate();
  }

  private cleanupSensors(): void {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    if (this.motionListener) {
      window.removeEventListener('devicemotion', this.motionListener);
      this.motionListener = null;
    }
    if (this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    if (this.roamerTimer) clearInterval(this.roamerTimer);
    this.roamerTimer = null;
    this.roamer = null;
    this.requesting = false;
    this.brakeStartedAt = 0;
  }

  dispose(): void {
    this.stop();
    this.opts.recorder.stopDashcam();
  }
}
