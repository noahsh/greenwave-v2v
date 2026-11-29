/**
 * Signal Phase & Timing learner and GLOSA constant-speed coast solver.
 * Phase transitions are learned from timed observations; declared SPaT data re-anchors
 * the cycle. The solver never exceeds the legal speed limit, treats amber as non-green,
 * and rate-limits advisories so they behave like a coast recommendation, not a step.
 */
import type { GlosaAdvice } from './types';

export type SignalPhase = 'green' | 'amber' | 'red';

export interface SignalObservation {
  greenMs?: number;
  redMs?: number;
  phaseRemainingMs?: number;
  declaredConfidence?: number;
}

export interface SignalModel {
  lightId: string;
  greenMs: number;
  redMs: number;
  cycleMs: number;
  greenStart: number;
  greenUntil: number;
  lastPhase: 'green' | 'red';
  lastObservedPhase: SignalPhase;
  amberStart: number;
  amberUntil: number;
  lastSeenAt: number;
  lastTransitionAt: number;
  observations: number;
  confidence: number;
}

export interface ProjectedSignal {
  phase: 'green' | 'amber' | 'red';
  remainingMs: number;
  timeToGreenMs: number;
  confidence: number;
  nextGreenInMs: number;
}

const MIN_GREEN_MS = 4_000;
const MAX_GREEN_MS = 150_000;
const MIN_RED_MS = 4_000;
const MAX_RED_MS = 180_000;
const DEFAULT_GREEN_MS = 24_000;
const DEFAULT_RED_MS = 36_000;
const DEFAULT_AMBER_MS = 3_000;
const MAX_COAST_SPEED_MPS = 36.11;
const SLEW_RATE_MPS2 = 0.6;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const ema = (previous: number, next: number, alpha: number): number =>
  previous * (1 - alpha) + next * alpha;

export interface CorridorStop {
  lightId: string;
  distanceM: number;
}

function legalLimit(value: number | undefined): number {
  // Safety precedence: never raise a low limit to an advisory floor.
  return clamp(value ?? 27.78, 0, MAX_COAST_SPEED_MPS);
}

/** SPaT learner + green-wave advisory engine. Units: metres, m/s, epoch ms. */
export class GlosaEngine {
  private models = new Map<string, SignalModel>();
  private slew = new Map<string, { at: number; targetMps: number }>();

  get modelCount(): number {
    return this.models.size;
  }

  getModel(lightId: string): SignalModel | null {
    return this.models.get(lightId) ?? null;
  }

  /** Feed an observed phase (or a SPaT declaration) at epoch-time `at`. */
  observe(lightId: string, phase: SignalPhase, at: number, declared: SignalObservation = {}): SignalModel {
    const normalized: 'green' | 'red' = phase === 'red' ? 'red' : 'green';
    const declaredGreen = declared.greenMs ? clamp(declared.greenMs, MIN_GREEN_MS, MAX_GREEN_MS) : undefined;
    const declaredRed = declared.redMs ? clamp(declared.redMs, MIN_RED_MS, MAX_RED_MS) : undefined;
    const declaredAmber = phase === 'amber' ? Math.max(1_000, declared.phaseRemainingMs ?? DEFAULT_AMBER_MS) : 0;
    let model = this.models.get(lightId);
    if (!model) {
      const greenMs = declaredGreen ?? DEFAULT_GREEN_MS;
      const redMs = declaredRed ?? DEFAULT_RED_MS;
      const phaseDuration = phase === 'red' ? redMs : phase === 'amber' ? greenMs : greenMs;
      const remaining =
        declared.phaseRemainingMs !== undefined
          ? clamp(declared.phaseRemainingMs, 0, phaseDuration)
          : undefined;
      const phaseStart = at - (remaining !== undefined ? phaseDuration - remaining : 0);
      const greenStart =
        phase === 'green'
          ? phaseStart
          : phase === 'red'
            ? at + (remaining ?? redMs)
            : at - greenMs;
      model = {
        lightId,
        greenMs,
        redMs,
        cycleMs: greenMs + redMs,
        greenStart,
        greenUntil: phase === 'amber' ? at : greenStart + greenMs,
        lastPhase: phase === 'red' ? 'red' : 'green',
        lastObservedPhase: phase,
        amberStart: phase === 'amber' ? at : 0,
        amberUntil: phase === 'amber' ? at + (remaining ?? DEFAULT_AMBER_MS) : 0,
        lastSeenAt: at,
        lastTransitionAt:
          phase === 'amber' ? at - greenMs : phase === 'green' ? phaseStart : phaseStart,
        observations: declared.declaredConfidence !== undefined ? 1 : 0,
        confidence: declared.declaredConfidence ?? (remaining !== undefined ? 0.62 : 0.2),
      };
      this.models.set(lightId, model);
      return model;
    }

    const previousObserved = model.lastObservedPhase;

    if (phase === 'amber') {
      // Amber ends the current green window immediately. Handle amplitude before the
      // red→amber transition so a protected phase can never project as green.
      if (previousObserved !== 'amber') {
        model.amberStart = at;
        model.amberUntil = at + declaredAmber;
        if (model.lastPhase === 'red') {
          model.lastPhase = 'green';
          model.greenStart = at;
          model.greenUntil = at;
          model.lastTransitionAt = at;
        } else {
          model.greenUntil = Math.min(model.greenUntil || at, at);
        }
      } else {
        model.amberUntil = Math.max(model.amberUntil, at + declaredAmber);
      }
      if (declaredGreen) model.greenMs = declaredGreen;
      if (declaredRed) model.redMs = declaredRed;
      model.confidence = Math.max(model.confidence, declared.declaredConfidence ?? 0.62);
      model.lastObservedPhase = 'amber';
      model.cycleMs = model.greenMs + model.redMs;
      model.lastSeenAt = at;
      return model;
    }

    model.amberStart = 0;
    model.amberUntil = 0;
    const transitioned = normalized !== model.lastPhase;

    if (transitioned) {
      // A genuine cycle transition. If amber was observed, exclude it from green time.
      let duration = at - model.lastTransitionAt;
      if (normalized === 'red' && previousObserved === 'amber' && model.amberStart > 0) {
        duration = model.amberStart - model.lastTransitionAt;
      }
      if (normalized === 'green' && duration >= MIN_GREEN_MS && duration <= MAX_RED_MS) {
        model.redMs = clamp(ema(model.redMs, duration, 0.45), MIN_RED_MS, MAX_RED_MS);
        model.observations++;
        model.confidence = Math.min(0.98, model.confidence + 0.09);
      } else if (normalized === 'red' && duration >= MIN_GREEN_MS && duration <= MAX_GREEN_MS) {
        model.greenMs = clamp(ema(model.greenMs, duration, 0.45), MIN_GREEN_MS, MAX_GREEN_MS);
        model.observations++;
        model.confidence = Math.min(0.98, model.confidence + 0.09);
      }
      model.lastPhase = normalized;
      model.lastTransitionAt = at;
      model.greenStart = normalized === 'green' ? at : at + model.redMs;
      model.greenUntil = model.greenStart + model.greenMs;
    } else if (declaredGreen || declaredRed || declared.phaseRemainingMs !== undefined) {
      // SPaT declarations re-anchor the projected cycle without inventing false transitions.
      if (declaredGreen) model.greenMs = declaredGreen;
      if (declaredRed) model.redMs = declaredRed;
      if (declared.phaseRemainingMs !== undefined) {
        const duration = normalized === 'green' ? model.greenMs : model.redMs;
        const remaining = clamp(declared.phaseRemainingMs, 0, duration);
        model.greenStart =
          normalized === 'green' ? at - (duration - remaining) : at + remaining;
        model.greenUntil = model.greenStart + model.greenMs;
      }
      model.confidence = Math.max(model.confidence, declared.declaredConfidence ?? 0.62);
    } else if (model.confidence < 0.55) {
      model.confidence = Math.min(0.55, model.confidence + 0.002);
    }

    if (declaredGreen) model.greenMs = declaredGreen;
    if (declaredRed) model.redMs = declaredRed;
    if (normalized === 'red') {
      if (declared.phaseRemainingMs !== undefined) {
        const remaining = clamp(declared.phaseRemainingMs, 0, model.redMs);
        model.greenStart = at + remaining;
      } else if (transitioned) {
        model.greenStart = at + model.redMs;
      }
    }
    model.greenUntil = model.greenStart + model.greenMs;
    model.lastObservedPhase = phase;
    model.cycleMs = model.greenMs + model.redMs;
    model.lastSeenAt = at;
    return model;
  }

  /** Project a signal's phase at time `at`; `referenceNow` guards stale models. */
  project(lightId: string, at: number, referenceNow = Date.now()): ProjectedSignal {
    const model = this.models.get(lightId);
    if (!model) {
      return {
        phase: 'red',
        remainingMs: DEFAULT_RED_MS,
        timeToGreenMs: DEFAULT_RED_MS,
        confidence: 0,
        nextGreenInMs: DEFAULT_RED_MS,
      };
    }
    const cycle = model.greenMs + model.redMs;
    if (referenceNow - model.lastSeenAt > cycle * 2) {
      return {
        phase: 'red',
        remainingMs: 0,
        timeToGreenMs: 0,
        confidence: 0,
        nextGreenInMs: 0,
      };
    }
    if (model.amberUntil > model.amberStart && at >= model.amberStart && at <= model.amberUntil) {
      const remaining = model.amberUntil - at;
      return {
        phase: 'amber',
        remainingMs: remaining,
        timeToGreenMs: remaining + model.redMs,
        confidence: model.confidence,
        nextGreenInMs: remaining + model.redMs,
      };
    }
    const elapsed = (((at - model.greenStart) % cycle) + cycle) % cycle;
    const cycleIndex = Math.floor((at - model.greenStart) / cycle);
    if (elapsed < model.greenMs) {
      // The observed cycle may have ended early in amber; never project that
      // overhang back to green. Later cycles use the learned green duration.
      if (cycleIndex >= 0 && (cycleIndex > 0 || at <= model.greenUntil)) {
        const remaining = model.greenMs - elapsed;
        return {
          phase: 'green',
          remainingMs: remaining,
          timeToGreenMs: 0,
          confidence: model.confidence,
          nextGreenInMs: remaining + model.redMs,
        };
      }
    }
    const remainingRed = cycle - elapsed;
    return {
      phase: 'red',
      remainingMs: remainingRed,
      timeToGreenMs: remainingRed,
      confidence: model.confidence,
      nextGreenInMs: remainingRed,
    };
  }

  private applySlew(key: string, rawTarget: number, now: number): number {
    const previous = this.slew.get(key);
    let target = rawTarget;
    if (previous && now > previous.at && now - previous.at < 10_000) {
      const maxDelta = SLEW_RATE_MPS2 * ((now - previous.at) / 1000);
      target = previous.targetMps + clamp(rawTarget - previous.targetMps, -maxDelta, maxDelta);
    }
    target = Math.max(0, target);
    this.slew.set(key, { at: now, targetMps: target });
    return target;
  }

  private noAdvice(
    distanceM: number,
    speedMps: number,
    limitMps: number,
    message: string,
    confidence = 0,
  ): GlosaAdvice {
    const target = clamp(speedMps, 0, limitMps);
    return {
      targetSpeedMps: target,
      currentSpeedMps: clamp(speedMps, 0, MAX_COAST_SPEED_MPS),
      distanceM,
      etaMs: distanceM > 0 ? (distanceM / Math.max(0.5, target)) * 1000 : 0,
      phase: 'unknown',
      timeToGreenMs: 0,
      nextGreenInMs: 0,
      greenWindowMs: 0,
      locked: false,
      greensAhead: 0,
      confidence,
      message,
    };
  }

  /** Solve for the constant coast speed that arrives at the signal on green. */
  advise(input: {
    lightId: string;
    distanceM: number;
    speedMps: number;
    now: number;
    speedLimitMps?: number;
  }): GlosaAdvice {
    const limit = legalLimit(input.speedLimitMps);
    const distance = Math.max(0, input.distanceM);
    const current = clamp(input.speedMps, 0, MAX_COAST_SPEED_MPS);
    const model = this.models.get(input.lightId);
    const currentProjection = this.project(input.lightId, input.now, input.now);

    if (!model || model.confidence < 0.1) {
      return this.noAdvice(
        distance,
        Math.min(current, limit),
        limit,
        'ACQUIRING SPaT',
        model?.confidence ?? 0,
      );
    }
    if (limit < 0.25) {
      return this.noAdvice(distance, 0, 0, 'LIMIT · HOLD', model.confidence);
    }

    const speedClamp = clamp(current, 0, limit);
    if (distance < 3) {
      return {
        targetSpeedMps: speedClamp,
        currentSpeedMps: current,
        distanceM: distance,
        etaMs: 0,
        phase: currentProjection.phase,
        timeToGreenMs: currentProjection.timeToGreenMs,
        nextGreenInMs: currentProjection.nextGreenInMs,
        greenWindowMs: currentProjection.remainingMs,
        locked: false,
        greensAhead: currentProjection.phase === 'green' ? 1 : 0,
        confidence: model.confidence,
        message: 'AT STOP LINE',
      };
    }

    interface Candidate {
      speed: number;
      arrival: number;
      marginMs: number;
      delta: number;
    }
    const minSpeed = Math.min(5, limit);
    const candidates: Candidate[] = [];
    for (let speed = minSpeed; speed <= limit + 1e-9; speed += 0.25) {
      const arrival = input.now + (distance / speed) * 1000;
      const projected = this.project(input.lightId, arrival, input.now);
      if (projected.phase === 'green' && projected.remainingMs >= 3_500) {
        candidates.push({
          speed,
          arrival,
          marginMs: projected.remainingMs,
          delta: Math.abs(speed - current),
        });
      }
    }

    const rawTarget =
      candidates.length > 0
        ? candidates.sort((a, b) => a.delta - b.delta)[0].speed
        : speedClamp;
    const target = clamp(
      this.applySlew(input.lightId, rawTarget, input.now),
      0,
      limit,
    );
    const limitedBySlew = Math.abs(target - rawTarget) > 0.3;
    const locked =
      !limitedBySlew &&
      model.confidence >= 0.55 &&
      currentProjection.phase === 'green' &&
      Math.abs(target - current) <= 8 / 3.6;
    const etaMs = (distance / Math.max(0.5, target)) * 1000;
    const arrivalPhase = this.project(input.lightId, input.now + etaMs, input.now);
    const message =
      currentProjection.phase === 'amber'
        ? 'HOLD AMBER'
        : locked
          ? 'GREEN WAVE LOCK'
          : candidates.length === 0
            ? arrivalPhase.phase === 'green'
              ? 'HOLD GREEN PACE'
              : 'HOLD — RED WINDOW'
            : currentProjection.phase === 'red'
              ? 'COAST TO GREEN'
              : 'ADJUST TO GREEN';
    return {
      targetSpeedMps: target,
      currentSpeedMps: current,
      distanceM: distance,
      etaMs,
      phase: currentProjection.phase,
      timeToGreenMs: currentProjection.timeToGreenMs,
      nextGreenInMs: currentProjection.nextGreenInMs,
      greenWindowMs: currentProjection.remainingMs,
      locked,
      greensAhead: currentProjection.phase === 'green' ? 1 : 0,
      confidence: model.confidence,
      message,
    };
  }

  /**
   * Solve one constant speed across a corridor and count consecutive green arrivals.
   * Distances must be increasing along the direction of travel.
   */
  corridorAdvice(input: {
    stops: CorridorStop[];
    speedMps: number;
    now: number;
    speedLimitMps?: number;
  }): GlosaAdvice {
    if (input.stops.length === 0) {
      return this.advise({
        lightId: 'none',
        distanceM: 0,
        speedMps: input.speedMps,
        now: input.now,
        speedLimitMps: input.speedLimitMps,
      });
    }
    const limit = legalLimit(input.speedLimitMps);
    if (limit < 0.25) {
      return this.noAdvice(input.stops[0].distanceM, 0, 0, 'LIMIT · HOLD');
    }
    const first = input.stops[0];
    const firstProjection = this.project(first.lightId, input.now, input.now);
    const minSpeed = Math.min(5, limit);
    let best: { speed: number; greens: number; delta: number; arrival: number } | null = null;

    for (let speed = minSpeed; speed <= limit + 1e-9; speed += 0.25) {
      let greens = 0;
      let consecutive = true;
      for (const stop of input.stops) {
        const arrival = input.now + (stop.distanceM / speed) * 1000;
        const projected = this.project(stop.lightId, arrival, input.now);
        if (projected.phase === 'green' && projected.remainingMs >= 3_000) {
          if (consecutive) greens++;
        } else {
          consecutive = false;
        }
      }
      const delta = Math.abs(speed - input.speedMps);
      const arrival = input.now + (first.distanceM / speed) * 1000;
      if (!best || greens > best.greens || (greens === best.greens && delta < best.delta)) {
        best = { speed, greens, delta, arrival };
      }
    }

    const rawTarget = best ? best.speed : input.speedMps;
    const target = clamp(
      this.applySlew(`corridor:${input.stops.map((stop) => stop.lightId).join(',')}`, rawTarget, input.now),
      0,
      limit,
    );
    const confidence =
      Math.min(...input.stops.map((s) => this.models.get(s.lightId)?.confidence ?? 0)) || 0;
    const locked =
      confidence >= 0.55 &&
      firstProjection.phase === 'green' &&
      Math.abs(target - input.speedMps) <= 8 / 3.6;
    const message =
      firstProjection.phase === 'amber'
        ? 'HOLD AMBER'
        : !best || best.greens === 0
          ? 'HOLD — RED WINDOW'
          : `${best.greens} GREENS`;
    return {
      targetSpeedMps: target,
      currentSpeedMps: input.speedMps,
      distanceM: first.distanceM,
      etaMs: Math.max(0, (first.distanceM / Math.max(0.5, target)) * 1000),
      phase: firstProjection.phase,
      timeToGreenMs: firstProjection.timeToGreenMs,
      nextGreenInMs: firstProjection.nextGreenInMs,
      greenWindowMs: firstProjection.remainingMs,
      locked,
      greensAhead: best?.greens ?? 0,
      confidence,
      message,
    };
  }
}
