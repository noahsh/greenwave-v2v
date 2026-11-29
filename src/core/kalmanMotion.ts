/**
 * 60 Hz IMU conditioning: gravity removal via a per-axis Kalman filter, tilt/yaw
 * alignment, G-force decomposition and the cupholder-drop false-alarm classifier.
 */
import type { MotionEstimate } from './types';

export class Kalman1D {
  private x: number;
  private p = 1;
  constructor(
    initial: number,
    private readonly q = 2.5e-4,
    private readonly r = 0.04,
  ) {
    this.x = initial;
  }

  update(measurement: number, processNoiseScale = 1): number {
    this.p += this.q * processNoiseScale;
    const k = this.p / (this.p + this.r);
    this.x += k * (measurement - this.x);
    this.p *= 1 - k;
    return this.x;
  }

  get value(): number {
    return this.x;
  }

  reset(value: number): void {
    this.x = value;
    this.p = 1;
  }
}

export interface ImuSample {
  t: number;
  /** Body-frame specific force including gravity, m/s². */
  ax: number;
  ay: number;
  az: number;
  /** Optional body angular rate, rad/s. */
  gx?: number;
  gy?: number;
  gz?: number;
  headingDeg: number;
  speedMps: number;
  lat: number;
  lon: number;
  brakePct?: number;
}

interface MotionSample {
  t: number;
  linear: { x: number; y: number; z: number };
  vertical: number;
  magnitude: number;
  speed: number;
  lat: number;
  lon: number;
  brake: number;
}

const G = 9.80665;
const WINDOW_MS = 2_400;
const MAX_SAMPLES = 180;

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

/** Stateful 60 Hz pipeline; push one sample per frame. */
export class MotionPipeline {
  private gravityX: Kalman1D | null = null;
  private gravityY: Kalman1D | null = null;
  private gravityZ: Kalman1D | null = null;
  private samples: MotionSample[] = [];
  private lastSpeed = 0;
  private lastEstimate: MotionEstimate = {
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
  };

  get last(): MotionEstimate {
    return this.lastEstimate;
  }

  reset(): void {
    this.gravityX = null;
    this.gravityY = null;
    this.gravityZ = null;
    this.samples = [];
    this.lastSpeed = 0;
  }

  /** Feed one IMU/GNSS sample and receive the conditioned motion estimate. */
  push(sample: ImuSample): MotionEstimate {
    if (!this.gravityX || !this.gravityY || !this.gravityZ) {
      this.gravityX = new Kalman1D(sample.ax, 1.2e-5, 0.04);
      this.gravityY = new Kalman1D(sample.ay, 1.2e-5, 0.04);
      this.gravityZ = new Kalman1D(sample.az, 1.2e-5, 0.04);
    }
    const roughX = sample.ax - this.gravityX.value;
    const roughY = sample.ay - this.gravityY.value;
    const roughZ = sample.az - this.gravityZ.value;
    const roughMagnitude = Math.hypot(roughX, roughY, roughZ);
    // Freeze gravity during genuine vehicle acceleration or a large shock. At rest we
    // still adapt slowly to phone tilt so orientation changes do not become phantom G.
    const freezeGravity = roughMagnitude > 0.6 && (sample.speedMps > 2.5 || roughMagnitude > 6);
    const gx = freezeGravity ? this.gravityX.value : this.gravityX.update(sample.ax);
    const gy = freezeGravity ? this.gravityY.value : this.gravityY.update(sample.ay);
    const gz = freezeGravity ? this.gravityZ.value : this.gravityZ.update(sample.az);

    const linear = { x: sample.ax - gx, y: sample.ay - gy, z: sample.az - gz };

    // Build a tilt basis that preserves vertical specific force. We must never project
    // the vertical shock out of the signal: that is exactly the cupholder signature.
    const gNorm = Math.hypot(gx, gy, gz) || 1;
    const gHat = { x: gx / gNorm, y: gy / gNorm, z: gz / gNorm };
    let forward = {
      x: 1 - gHat.x * gHat.x,
      y: -gHat.x * gHat.y,
      z: -gHat.x * gHat.z,
    };
    const forwardNorm = Math.hypot(forward.x, forward.y, forward.z);
    if (forwardNorm < 1e-4) {
      forward = { x: 0, y: 1, z: 0 };
    } else {
      forward = {
        x: forward.x / forwardNorm,
        y: forward.y / forwardNorm,
        z: forward.z / forwardNorm,
      };
    }
    const right = {
      x: gHat.y * forward.z - gHat.z * forward.y,
      y: gHat.z * forward.x - gHat.x * forward.z,
      z: gHat.x * forward.y - gHat.y * forward.x,
    };
    const longitudinal = linear.x * forward.x + linear.y * forward.y + linear.z * forward.z;
    const lateral = linear.x * right.x + linear.y * right.y + linear.z * right.z;
    const vertical = linear.x * gHat.x + linear.y * gHat.y + linear.z * gHat.z;

    const magnitude = Math.hypot(linear.x, linear.y, linear.z);
    const prevSpeed = this.lastSpeed;
    const jerk = (sample.speedMps - prevSpeed) * 60;
    this.lastSpeed = sample.speedMps;

    const entry: MotionSample = {
      t: sample.t,
      linear,
      vertical,
      magnitude,
      speed: sample.speedMps,
      lat: sample.lat,
      lon: sample.lon,
      brake: sample.brakePct ?? 0,
    };
    this.samples.push(entry);
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    while (this.samples.length && sample.t - this.samples[0].t > WINDOW_MS) this.samples.shift();

    // Window features.
    let peakG = 0;
    let peakVerticalShare = 0;
    let minSpeed = Number.POSITIVE_INFINITY;
    let maxSpeed = Number.NEGATIVE_INFINITY;
    let minLat = Number.POSITIVE_INFINITY;
    let maxLat = Number.NEGATIVE_INFINITY;
    let minLon = Number.POSITIVE_INFINITY;
    let maxLon = Number.NEGATIVE_INFINITY;
    let anyBrake = false;
    for (const s of this.samples) {
      const gForce = Math.hypot(s.linear.x, s.linear.y, s.linear.z) / G;
      if (gForce > peakG) peakG = gForce;
      const v = Math.abs(s.vertical);
      const h = Math.hypot(s.linear.x, s.linear.y);
      peakVerticalShare = Math.max(peakVerticalShare, v / Math.max(0.001, v + h));
      minSpeed = Math.min(minSpeed, s.speed);
      maxSpeed = Math.max(maxSpeed, s.speed);
      minLat = Math.min(minLat, s.lat);
      maxLat = Math.max(maxLat, s.lat);
      minLon = Math.min(minLon, s.lon);
      maxLon = Math.max(maxLon, s.lon);
      if (s.brake > 8) anyBrake = true;
    }

    const magnitudes = this.samples.map((s) => s.magnitude);
    const mean = magnitudes.reduce((a, b) => a + b, 0) / Math.max(1, magnitudes.length);
    let lowEnergy = 0;
    let highEnergy = 0;
    for (let i = 0; i < magnitudes.length; i++) {
      const low = magnitudes.slice(Math.max(0, i - 5), i + 1).reduce((a, b) => a + b, 0) / Math.min(6, i + 1);
      lowEnergy += (magnitudes[i] - low) ** 2;
      highEnergy += (magnitudes[i] - mean) ** 2;
      if (i > 0) {
        highEnergy += ((magnitudes[i] - magnitudes[i - 1]) * 2) ** 2;
      }
    }
    const hfRatio = highEnergy / Math.max(0.0001, lowEnergy + highEnergy);

    // GNSS displacement over the window (great-circle approximation at corridor scale).
    const dLat = (maxLat - minLat) * 111_320;
    const dLon = (maxLon - minLon) * 111_320 * Math.cos((sample.lat * Math.PI) / 180);
    const gnssDisplacement = Math.hypot(dLat, dLon);
    const deltaV = maxSpeed - minSpeed;
    const stationary = sample.speedMps < 2.5 || gnssDisplacement < 4;
    const noBrake = !anyBrake;
    const forwardDominant = peakVerticalShare < 0.55;
    const lowForwardChange = !anyBrake && deltaV < 1.2 && Math.abs(longitudinal) / G < 0.35;

    const peakScore = clamp01((peakG - 1.2) / 1.4);
    const verticalScore = clamp01((peakVerticalShare - 0.4) / 0.45);
    const hfScore = clamp01((hfRatio - 0.3) / 0.5);
    const stationaryScore = stationary || lowForwardChange ? 1 : 0.25;
    const cupholderScore =
      peakG < 1.15
        ? 0
        : clamp01(0.3 * peakScore + 0.25 * verticalScore + 0.2 * hfScore + 0.25 * stationaryScore);

    const reasons: string[] = [];
    if (peakG > 1.6) reasons.push(`peak ${peakG.toFixed(2)} g`);
    if (peakVerticalShare > 0.55) reasons.push(`vertical share ${(peakVerticalShare * 100).toFixed(0)}%`);
    if (hfRatio > 0.42) reasons.push(`high-frequency ratio ${(hfRatio * 100).toFixed(0)}%`);
    if (stationary) reasons.push('no GNSS displacement');
    if (noBrake) reasons.push('no brake pressure');
    if (deltaV < 1.2) reasons.push(`Δv ${deltaV.toFixed(2)} m/s`);

    const falseAlarmRejected =
      cupholderScore >= 0.62 &&
      peakG > 1.6 &&
      peakVerticalShare > 0.55 &&
      hfRatio > 0.42 &&
      noBrake &&
      deltaV < 1.2;

    const impactDetected = !falseAlarmRejected && peakG > 2.0 && (deltaV > 1.8 || forwardDominant);

    this.lastEstimate = {
      timestamp: sample.t,
      linearAccel: linear,
      gravity: { x: gx, y: gy, z: gz },
      gForce: magnitude / G,
      longitudinalG: longitudinal / G,
      lateralG: lateral / G,
      verticalG: vertical / G,
      jerk,
      headingDeg: sample.headingDeg,
      speedMps: sample.speedMps,
      cupholderScore,
      falseAlarmRejected,
      impactDetected,
      reasons,
    };
    return this.lastEstimate;
  }
}
