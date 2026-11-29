/**
 * Six-vehicle cooperative highway simulator. Every car holds its own ECDSA identity,
 * computes IDM physics at 60 Hz, signs real 128-byte frames at 2 Hz, and reacts to
 * quorum-confirmed hazards. Chaos actions exercise real crypto/kinematics, not flags.
 */
import { destinationPoint, haversineM, type LatLon } from '../core/geohash';
import {
  IdentityManager,
  signerIdHex,
  type EphemeralIdentity,
} from '../core/cryptoIdentity';
import {
  FLAG_EMERGENCY,
  FLAG_SIMULATED,
  makePacket,
  signPacket,
  type SignedFrame,
} from '../core/packetCodec';
import { KinematicTrustEngine } from '../core/kinematicTrust';
import { MotionPipeline } from '../core/kalmanMotion';
import { GlosaEngine } from '../core/glosaEngine';
import { encodeGeohash } from '../core/geohash';
import type {
  GlosaAdvice,
  MotionEstimate,
  PeerAnnouncement,
  SimVehicle,
  TrafficLight,
  V2VPacket,
} from '../core/types';

export const SIM_CORRIDOR = {
  origin: { lat: 45.5231, lon: -122.6765 } as LatLon,
  headingDeg: 34,
  lengthM: 3_200,
  speedLimitMps: 25,
};

const G = 9.80665;
const VEHICLE_LENGTH_M = 4.6;
const LANE_WIDTH_M = 3.6;
const PHYSICS_HZ = 60;
const SNAPSHOT_HZ = 10;

interface CarSpec {
  name: string;
  lane: number;
  s: number;
  speed: number;
  desired: number;
  color: string;
}

const CAR_SPECS: CarSpec[] = [
  { name: 'You', lane: 1, s: 290, speed: 24.8, desired: 26, color: '#00F59B' },
  { name: 'Aurora-2', lane: 1, s: 368, speed: 24.6, desired: 25.5, color: '#00D2FF' },
  { name: 'Kestrel-3', lane: 1, s: 446, speed: 24.4, desired: 25.2, color: '#7C5CFF' },
  { name: 'Sable-4', lane: 0, s: 1_045, speed: 26.2, desired: 27, color: '#FFB020' },
  { name: 'Nova-5', lane: 2, s: 1_128, speed: 25.4, desired: 26.4, color: '#FF6B9A' },
  { name: 'Cobalt-6', lane: 0, s: 1_211, speed: 25.8, desired: 26.8, color: '#8BE9FD' },
];

interface CarState extends CarSpec {
  id: number;
  accel: number;
  emergencyUntil: number;
  cooperativeBrakeUntil: number;
  cupholderUntil: number;
  seq: number;
  identity: IdentityManager | null;
  lastLat: number;
  lastLon: number;
}

interface LightSpec {
  id: string;
  name: string;
  s: number;
  offsetMs: number;
  greenMs: number;
  amberMs: number;
  redMs: number;
}

export interface SimSnapshot {
  now: number;
  origin: LatLon;
  headingDeg: number;
  vehicles: SimVehicle[];
  lights: TrafficLight[];
  glosa: GlosaAdvice;
  motion: MotionEstimate;
  cupholderRejected: boolean;
  cupholderScore: number;
  simRunning: boolean;
}

export interface SimPacketEvent {
  frame: Uint8Array;
  packet: V2VPacket;
  kind: 'heartbeat' | 'brake' | 'cupholder' | 'pothole' | 'spoof';
  local: boolean;
}

export interface SimCallbacks {
  onSnapshot: (snapshot: SimSnapshot) => void;
  onPacket: (event: SimPacketEvent) => void;
  onAnnouncement: (announcement: PeerAnnouncement, primary: boolean) => void;
  onSpoofAnnouncement: (announcement: PeerAnnouncement) => void;
  onEvent: (message: string, tone: 'info' | 'warn' | 'critical' | 'good') => void;
}

export interface SimVehicleRecord {
  id: number;
  name: string;
  lane: number;
  s: number;
  speedMps: number;
  accelMps2: number;
  emergency: boolean;
  glosaTargetMps: number;
  lat: number;
  lon: number;
  headingDeg: number;
  brakePct: number;
  desiredSpeedMps: number;
  color: string;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

function idmAcceleration(
  speed: number,
  desired: number,
  gap: number,
  deltaV: number,
  comfortableBrake = 2.4,
): number {
  const a = 1.7;
  const b = comfortableBrake;
  const T = 1.35;
  const s0 = 2.2;
  const sStar = s0 + speed * T + (speed * deltaV) / (2 * Math.sqrt(a * b));
  const free = 1 - Math.pow(speed / Math.max(1, desired), 4);
  const interaction = gap > 0.01 ? Math.pow(sStar / gap, 2) : 10;
  return clamp(a * (free - interaction), -9.5, 3.2);
}

/** Owns the six car identities, physics, signals, GLOSA learners and chaos injectors. */
export class HighwaySwarmSim {
  readonly trust: KinematicTrustEngine;
  readonly glosa: GlosaEngine;
  private readonly cars: CarState[];
  private readonly lights: LightSpec[];
  private readonly motionPipelines = new Map<number, MotionPipeline>();
  private readonly startTime = Date.now();
  private lastTick = 0;
  private lastSnapshotAt = 0;
  private lastHeartbeatAt = 0;
  private lastSpatAt = 0;
  private lastBrakeBurstAt = 0;
  private running = false;
  private ready = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private callbacks: SimCallbacks;
  private primaryIdentity: IdentityManager;
  private secondaryIdentities: IdentityManager[] = [];
  private latestSnapshot: SimSnapshot;
  private spoofedOnce = false;
  private cupholderRejected = false;
  private cupholderScore = 0;
  private vruMode = false;
  private noiseState = 0x9e3779b9;
  private localAnnouncements = new Map<number, PeerAnnouncement>();

  constructor(
    primaryIdentity: IdentityManager,
    callbacks: SimCallbacks,
    trust = new KinematicTrustEngine(),
  ) {
    this.primaryIdentity = primaryIdentity;
    this.callbacks = callbacks;
    this.trust = trust;
    this.glosa = new GlosaEngine();
    this.cars = CAR_SPECS.map((spec, index) => {
      const position = this.positionFor(spec.s, spec.lane);
      return {
        ...spec,
        id: index,
        accel: 0,
        emergencyUntil: 0,
        cooperativeBrakeUntil: 0,
        cupholderUntil: 0,
        seq: 0,
        identity: null,
        lastLat: position.lat,
        lastLon: position.lon,
      };
    });
    this.lights = this.buildLights();
    for (const car of this.cars) this.motionPipelines.set(car.id, new MotionPipeline());
    this.latestSnapshot = this.computeSnapshot(Date.now());
  }

  get snapshot(): SimSnapshot {
    return this.latestSnapshot;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isReady(): boolean {
    return this.ready;
  }

  getSignerIndex(signerId: number): number {
    return this.cars.findIndex((car) => car.identity?.current?.signerId === signerId);
  }

  private buildLights(): LightSpec[] {
    const now = this.startTime;
    const specs = [
      { id: 'GW-01', name: 'Harbor & 5th', s: 820, offset: 0 },
      { id: 'GW-02', name: 'Harbor & 9th', s: 1_620, offset: 0 },
      { id: 'GW-03', name: 'Harbor & 14th', s: 2_420, offset: 0 },
    ];
    const green = 32_000;
    const amber = 3_000;
    const red = 31_000;
    const cycle = green + amber + red;
    return specs.map((spec) => {
      // Align the green window with a 25 m/s arrival at simulator boot, giving the
      // cockpit a legitimate 3-green corridor immediately.
      const distance = Math.max(0, spec.s - 290);
      const arrival = (distance / 25) * 1000;
      const midGreen = green * 0.5;
      const offsetMs = (((midGreen - (now + arrival)) % cycle) + cycle) % cycle;
      return {
        id: spec.id,
        name: spec.name,
        s: spec.s,
        offsetMs,
        greenMs: green,
        amberMs: amber,
        redMs: red,
      };
    });
  }

  private signalPhase(light: LightSpec, at: number): {
    phase: 'green' | 'amber' | 'red';
    remainingMs: number;
    cycleMs: number;
  } {
    const cycle = light.greenMs + light.amberMs + light.redMs;
    const elapsed = (((at + light.offsetMs) % cycle) + cycle) % cycle;
    if (elapsed < light.greenMs) {
      return { phase: 'green', remainingMs: light.greenMs - elapsed, cycleMs: cycle };
    }
    if (elapsed < light.greenMs + light.amberMs) {
      return {
        phase: 'amber',
        remainingMs: light.greenMs + light.amberMs - elapsed,
        cycleMs: cycle,
      };
    }
    return {
      phase: 'red',
      remainingMs: cycle - elapsed,
      cycleMs: cycle,
    };
  }

  private positionFor(s: number, lane: number): LatLon {
    const along = destinationPoint(SIM_CORRIDOR.origin, SIM_CORRIDOR.headingDeg, s);
    const lateral = (lane - 1) * LANE_WIDTH_M;
    return destinationPoint(along, SIM_CORRIDOR.headingDeg + 90, lateral);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.callbacks.onEvent('Initializing six ECDSA vehicle identities + Hashcash…', 'info');
    const secondaries: IdentityManager[] = [];
    for (let i = 1; i < this.cars.length; i++) {
      const manager = new IdentityManager({ powBits: 13, label: `car-${i}` });
      secondaries.push(manager);
    }
    this.secondaryIdentities = secondaries;
    try {
      await this.primaryIdentity.init();
      await Promise.all(secondaries.map((manager) => manager.init()));
    } catch (error) {
      this.callbacks.onEvent(
        error instanceof Error ? error.message : 'Identity initialization failed',
        'critical',
      );
      return;
    }

    this.cars.forEach((car, index) => {
      car.identity = index === 0 ? this.primaryIdentity : secondaries[index - 1];
    });

    try {
      const announcements = await Promise.all(
        this.cars.map(async (car) => {
          const signed = await car.identity!.signedAnnouncement(car.name);
          this.localAnnouncements.set(signed.signerId, signed);
          return signed;
        }),
      );
      this.cars.forEach((car, index) => {
        this.callbacks.onAnnouncement(announcements[index], index === 0);
        car.identity?.onChange(() => {
          void (async () => {
            try {
              const updated = await car.identity?.signedAnnouncement(car.name);
              if (updated) {
                this.localAnnouncements.set(updated.signerId, updated);
                this.callbacks.onAnnouncement(updated, index === 0);
              }
            } catch {
              /* identity rotation race */
            }
          })();
        });
      });
    } catch {
      this.callbacks.onEvent('Announcement proof-of-possession signing failed', 'critical');
      return;
    }

    this.ready = true;
    this.running = true;
    this.lastTick = performance.now();
    this.timer = setInterval(() => this.tick(), 1000 / PHYSICS_HZ);
    void this.emitHeartbeats();
    this.callbacks.onEvent('Swarm online · 6 identities · real signed frames', 'good');
    this.emitSnapshot(true);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const manager of this.secondaryIdentities) manager.dispose();
    this.secondaryIdentities = [];
  }

  /** Pause physics and signed heartbeats while keeping identities for a later demo. */
  pause(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.latestSnapshot = this.computeSnapshot(Date.now());
    this.callbacks.onSnapshot(this.latestSnapshot);
    this.callbacks.onEvent('Demo corridor paused · live sensors take over', 'info');
  }

  /** Resume the demo corridor after a live drive session ends. */
  resume(): void {
    if (!this.ready || this.running) return;
    this.running = true;
    this.lastTick = performance.now();
    this.timer = setInterval(() => this.tick(), 1000 / PHYSICS_HZ);
    void this.emitHeartbeats();
    this.emitSnapshot(true);
    this.callbacks.onEvent('Demo corridor resumed', 'info');
  }

  private tick(): void {
    if (!this.running) return;
    const nowPerf = performance.now();
    const dt = clamp((nowPerf - this.lastTick) / 1000, 0.0001, 0.08);
    this.lastTick = nowPerf;
    const now = Date.now();

    for (const car of this.cars) {
      this.stepPhysics(car, dt, now);
      this.feedMotion(car, now);
    }
    if (now - this.lastSpatAt > 900) {
      this.observeSignals(now);
      this.lastSpatAt = now;
    }
    if (now - this.lastSnapshotAt >= 1000 / SNAPSHOT_HZ) {
      this.emitSnapshot(false);
    }
    if (now - this.lastHeartbeatAt >= 500) {
      this.lastHeartbeatAt = now;
      void this.emitHeartbeats();
    }
    if (this.cars[1].emergencyUntil > now && now - this.lastBrakeBurstAt >= 50) {
      this.lastBrakeBurstAt = now;
      void this.emitBrakePacket(1, 0.85);
    }
    if (this.spoofPending && now >= this.spoofPendingAt) {
      this.spoofPending = false;
      void this.emitSpoof();
    }
  }

  private spoofPending = false;
  private spoofPendingAt = 0;

  private stepPhysics(car: CarState, dt: number, now: number): void {
    let acceleration = 0;
    const lightAhead = this.lights
      .filter((light) => light.s > car.s + 4)
      .sort((a, b) => a.s - b.s)[0];
    let stopGap = Number.POSITIVE_INFINITY;
    if (lightAhead) {
      const signal = this.signalPhase(lightAhead, now);
      if (signal.phase !== 'green') {
        stopGap = lightAhead.s - car.s - VEHICLE_LENGTH_M;
      }
    }

    const leader = this.cars
      .filter((other) => other.id !== car.id && other.lane === car.lane && other.s > car.s)
      .sort((a, b) => a.s - b.s)[0];
    const leaderGap = leader ? leader.s - car.s - VEHICLE_LENGTH_M : Number.POSITIVE_INFINITY;

    if (now < car.emergencyUntil) {
      acceleration = -0.8 * G;
    } else if (now < car.cooperativeBrakeUntil) {
      acceleration = -4.4;
    } else if (leaderGap <= stopGap && Number.isFinite(leaderGap)) {
      acceleration = idmAcceleration(
        car.speed,
        car.desired,
        Math.max(0.2, leaderGap),
        car.speed - (leader?.speed ?? 0),
      );
    } else if (Number.isFinite(stopGap)) {
      acceleration = idmAcceleration(car.speed, car.desired, Math.max(0.2, stopGap), car.speed, 2.6);
    } else {
      acceleration = idmAcceleration(car.speed, car.desired, Number.POSITIVE_INFINITY, 0);
    }

    car.speed = clamp(car.speed + acceleration * dt, 0, 38);
    car.s += car.speed * dt;
    car.accel = acceleration;
    const position = this.positionFor(car.s, car.lane);
    car.lastLat = position.lat;
    car.lastLon = position.lon;
  }

  private feedMotion(car: CarState, now: number): void {
    const pipeline = this.motionPipelines.get(car.id);
    if (!pipeline) return;
    let az = G;
    if (now < car.cupholderUntil) {
      const remaining = (car.cupholderUntil - now) / 500;
      az += 17 + Math.sin(now / 21) * 9 * Math.max(0, remaining);
    }
    const ax = car.accel + (this.nextNoise() - 0.5) * 0.35;
    const ay = Math.sin(now / 2_100 + car.id) * 0.22 + (this.nextNoise() - 0.5) * 0.18;
    pipeline.push({
      t: now,
      ax,
      ay,
      az: az + (this.nextNoise() - 0.5) * 0.22,
      headingDeg: SIM_CORRIDOR.headingDeg,
      speedMps: car.speed,
      lat: car.lastLat,
      lon: car.lastLon,
      brakePct: car.accel < -2 ? 80 : 0,
    });
  }

  /** Deterministic LCG so simulated telemetry/physics runs are reproducible. */
  private nextNoise(): number {
    this.noiseState = (Math.imul(this.noiseState, 1_664_525) + 1_013_904_223) >>> 0;
    return this.noiseState / 0xffff_ffff;
  }

  private observeSignals(now: number): void {
    for (const light of this.lights) {
      const signal = this.signalPhase(light, now);
      this.glosa.observe(light.id, signal.phase, now, {
        greenMs: light.greenMs,
        redMs: light.redMs,
        phaseRemainingMs: signal.remainingMs,
        declaredConfidence: 0.68,
      });
    }
  }

  private corridorAdvice(car: CarState, now: number): GlosaAdvice {
    const stops = this.lights
      .filter((light) => light.s > car.s)
      .sort((a, b) => a.s - b.s)
      .slice(0, 3)
      .map((light) => ({
        lightId: light.id,
        distanceM: Math.max(0, light.s - car.s),
      }));
    if (stops.length === 0) {
      return this.glosa.advise({
        lightId: 'none',
        distanceM: 0,
        speedMps: car.speed,
        now,
        speedLimitMps: SIM_CORRIDOR.speedLimitMps,
      });
    }
    return this.glosa.corridorAdvice({
      stops,
      speedMps: car.speed,
      now,
      speedLimitMps: SIM_CORRIDOR.speedLimitMps * (this.vruMode ? 0.9 : 1),
    });
  }

  private computeSnapshot(now: number): SimSnapshot {
    const advice = this.corridorAdvice(this.cars[0], now);
    const vehicles: SimVehicle[] = this.cars.map((car) => {
      const position = this.positionFor(car.s, car.lane);
      return {
        id: car.id,
        name: car.name,
        lane: car.lane,
        s: Math.round(car.s * 10) / 10,
        speedMps: Math.round(car.speed * 100) / 100,
        accelMps2: Math.round(car.accel * 100) / 100,
        desiredSpeedMps: car.desired,
        lat: position.lat,
        lon: position.lon,
        headingDeg: SIM_CORRIDOR.headingDeg,
        brakePct: car.accel < -2.5 ? Math.min(100, Math.round(-car.accel * 18)) : 0,
        glosaTargetMps: car.id === 0 ? advice.targetSpeedMps : car.desired,
        emergency: now < car.emergencyUntil,
        color: car.color,
      };
    });
    const lights: TrafficLight[] = this.lights.map((light) => {
      const signal = this.signalPhase(light, now);
      const position = this.positionFor(light.s, 1);
      const model = this.glosa.getModel(light.id);
      return {
        id: light.id,
        name: light.name,
        lat: position.lat,
        lon: position.lon,
        s: light.s,
        phase: signal.phase,
        phaseRemainingMs: signal.remainingMs,
        cycleMs: signal.cycleMs,
        greenMs: light.greenMs,
        redMs: light.redMs + light.amberMs,
        confidence: model?.confidence ?? 0.2,
      };
    });
    const pipeline = this.motionPipelines.get(0);
    const motion = pipeline?.last ?? new MotionPipeline().last;
    const car2Pipeline = this.motionPipelines.get(2);
    this.cupholderScore = car2Pipeline?.last.cupholderScore ?? this.cupholderScore;
    this.cupholderRejected =
      car2Pipeline?.last.falseAlarmRejected ?? this.cupholderRejected;
    return {
      now,
      origin: SIM_CORRIDOR.origin,
      headingDeg: SIM_CORRIDOR.headingDeg,
      vehicles,
      lights,
      glosa: advice,
      motion,
      cupholderRejected: this.cupholderRejected,
      cupholderScore: this.cupholderScore,
      simRunning: this.running,
    };
  }

  private emitSnapshot(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastSnapshotAt < 1000 / SNAPSHOT_HZ) return;
    this.lastSnapshotAt = now;
    this.latestSnapshot = this.computeSnapshot(now);
    this.callbacks.onSnapshot(this.latestSnapshot);
  }

  private nextSeq(car: CarState): number {
    car.seq = (car.seq + 1) & 0xffff;
    return car.seq;
  }

  private carPacket(
    car: CarState,
    overrides: Partial<V2VPacket> & { type: V2VPacket['type'] },
  ): V2VPacket {
    return makePacket({
      seq: this.nextSeq(car),
      timestampMs: Date.now(),
      lat: car.lastLat,
      lon: car.lastLon,
      speedMps: car.speed,
      headingDeg: SIM_CORRIDOR.headingDeg,
      accelXMg: Math.round((car.accel / G) * 1000),
      accelYMg: 0,
      accelZMg: 1000,
      brakePct: car.accel < -2 ? 80 : 0,
      confidencePct: 94,
      geohash30: 0,
      ttlMs: 4_000,
      flags: FLAG_SIMULATED,
      ...overrides,
    });
  }

  private async signAndDispatch(
    car: CarState,
    packet: V2VPacket,
    kind: SimPacketEvent['kind'],
  ): Promise<void> {
    if (!car.identity) return;
    try {
      const signed: SignedFrame = await signPacket(packet, car.identity);
      this.callbacks.onPacket({
        frame: signed.frame,
        packet: signed.packet,
        kind,
        local: true,
      });
    } catch {
      // Key rotation windows can drop one frame; the next heartbeat recovers.
    }
  }

  private async emitHeartbeats(): Promise<void> {
    const advice = this.corridorAdvice(this.cars[0], Date.now());
    await Promise.all(
      this.cars.map((car) => {
        const target = car.id === 0 ? advice.targetSpeedMps : car.desired;
        return this.signAndDispatch(
          car,
          this.carPacket(car, {
            type: 'heartbeat',
            targetSpeedMps: target,
            severity: 0,
            confidencePct: 92,
          }),
          'heartbeat',
        );
      }),
    );
  }

  private async emitBrakePacket(carIndex: number, severity: number): Promise<void> {
    const car = this.cars[carIndex];
    if (!car) return;
    await this.signAndDispatch(
      car,
      this.carPacket(car, {
        type: 'brake',
        severity: Math.round(severity * 100),
        flags: FLAG_EMERGENCY | FLAG_SIMULATED,
        brakePct: 96,
        accelXMg: Math.round(-0.8 * 1000),
        confidencePct: 97,
        ttlMs: 2_000,
      }),
      'brake',
    );
  }

  /** Chaos 1: car #2 (Aurora-2) black-ice 0.8 g panic stop. */
  triggerBlackIce(): void {
    const car = this.cars[1];
    car.emergencyUntil = Date.now() + 2_200;
    this.lastBrakeBurstAt = 0;
    this.callbacks.onEvent('Black-ice event injected on Aurora-2 · 0.8 g', 'critical');
    void this.emitBrakePacket(1, 0.95);
  }

  /**
   * Chaos 2: phone drops into the cupholder on Kestrel-3. The IMU pipeline sees a
   * vertical spike; a panic packet is emitted so peers must reject it.
   */
  triggerCupholderDrop(): void {
    const car = this.cars[2];
    car.cupholderUntil = Date.now() + 450;
    this.cupholderRejected = false;
    this.callbacks.onEvent('Cupholder impact detected on Kestrel-3 · testing classifier', 'warn');
    this.signAndDispatch(
      car,
      this.carPacket(car, {
        type: 'brake',
        severity: 88,
        flags: FLAG_EMERGENCY | FLAG_SIMULATED,
        accelXMg: 120,
        accelYMg: 80,
        accelZMg: 2_450,
        brakePct: 0,
        confidencePct: 95,
        ttlMs: 2_000,
        speedMps: car.speed,
      }),
      'cupholder',
    ).catch(() => undefined);
  }

  /** Chaos 3: fake identity announcement + tampered signature => ECDSA quarantine. */
  triggerSpoof(): void {
    if (this.spoofPending) return;
    this.spoofPending = true;
    this.spoofPendingAt = Date.now() + 80;
    this.callbacks.onEvent('Injecting spoofed troll identity · awaiting ECDSA verdict', 'warn');
  }

  private async emitSpoof(): Promise<void> {
    try {
      const ghost = new IdentityManager({ powBits: 13, label: 'ghost-troll' });
      const identity = await ghost.init();
      const announcement = await ghost.signedAnnouncement('ghost-troll');
      this.callbacks.onSpoofAnnouncement(announcement);
      const position = this.positionFor(700, 2);
      const packet = makePacket({
        type: 'brake',
        timestampMs: Date.now(),
        lat: position.lat,
        lon: position.lon,
        speedMps: 55,
        headingDeg: SIM_CORRIDOR.headingDeg,
        severity: 100,
        flags: FLAG_EMERGENCY,
        signerId: identity.signerId,
        keyEpoch: identity.keyEpoch,
        powNonce: identity.powNonce,
        brakePct: 100,
        confidencePct: 100,
        ttlMs: 4_000,
        geohash30: 0,
      });
      packet.seq = (packet.seq + 1) & 0xffff;
      const signed = await signPacket(packet, ghost);
      const tampered = new Uint8Array(signed.frame);
      tampered[64 + 3] ^= 0xff;
      this.callbacks.onPacket({
        frame: tampered,
        packet: signed.packet,
        kind: 'spoof',
        local: true,
      });
      ghost.dispose();
      this.spoofedOnce = true;
      this.callbacks.onEvent('Troll frame emitted · cryptographic quarantine expected', 'warn');
    } catch {
      this.callbacks.onEvent('Spoof injection failed to mint', 'warn');
    }
  }

  /** Static hazard reported independently by two cars for a real 2-of-N quorum. */
  triggerPotholeQuorum(): void {
    const pothole = this.positionFor(1_510, 1);
    const now = Date.now();
    [3, 4].forEach((index, reportIndex) => {
      const car = this.cars[index];
      if (!car) return;
      setTimeout(() => {
        this.signAndDispatch(
          car,
          this.carPacket(car, {
            type: 'pothole',
            lat: pothole.lat,
            lon: pothole.lon,
            severity: 72,
            confidencePct: 90,
            ttlMs: 60_000,
            brakePct: 0,
            timestampMs: Date.now(),
          }),
          'pothole',
        ).catch(() => undefined);
      }, reportIndex * 180);
    });
    this.callbacks.onEvent(`Pothole quorum reports queued at ${pothole.lat.toFixed(5)}`, 'info');
    void now;
  }

  /** Let quorum-confirmed hazards brake cooperative following cars. */
  applyCooperativeHazard(sourceSignerId: number, lat: number, lon: number, severity: number): void {
    const sourceIndex = this.getSignerIndex(sourceSignerId);
    const hazardS = haversineM(SIM_CORRIDOR.origin, { lat, lon });
    const now = Date.now();
    const horizon = this.vruMode ? 460 : 320;
    let affected = 0;
    for (const car of this.cars) {
      if (car.id === sourceIndex) continue;
      const gap = hazardS - car.s;
      if (gap > 0 && gap < horizon && severity > 50) {
        car.cooperativeBrakeUntil = Math.max(car.cooperativeBrakeUntil, now + 1_200);
        affected++;
      }
    }
    if (affected > 0) {
      this.callbacks.onEvent(
        `Cooperative safety: ${affected} car${affected > 1 ? 's' : ''} pre-braking on verified hazard`,
        'critical',
      );
    }
  }

  /** VRU profile lowers the advisory limit and widens the cooperative hazard horizon. */
  setVulnerableRoadUser(enabled: boolean): void {
    this.vruMode = enabled;
  }

  get vulnerableRoadUser(): boolean {
    return this.vruMode;
  }

  getAnnouncements(): PeerAnnouncement[] {
    return [...this.localAnnouncements.values()];
  }

  get signerLabels(): Record<number, string> {
    const out: Record<number, string> = {};
    for (const car of this.cars) {
      const identity = car.identity?.current;
      if (identity) out[identity.signerId] = car.name;
    }
    return out;
  }

  get spooferWasInjected(): boolean {
    return this.spoofedOnce;
  }

  /** Diagnostic metadata consumed by the visible debug hook. */
  get identitiesDebug(): {
    name: string;
    signerId: string;
    epoch: number;
    secondsRemaining: number;
    geohash: string;
  }[] {
    return this.cars.map((car) => {
      const identity: EphemeralIdentity | undefined = car.identity?.current ?? undefined;
      const position = this.positionFor(car.s, car.lane);
      return {
        name: car.name,
        signerId: identity ? signerIdHex(identity.signerId) : 'pending',
        epoch: identity?.keyEpoch ?? 0,
        secondsRemaining: car.identity?.secondsRemaining() ?? 0,
        geohash: encodeGeohash(position.lat, position.lon, 6),
      };
    });
  }
}
