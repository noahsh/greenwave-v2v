/**
 * WebAudio HRTF hazard sonar. A threat is placed at its true relative bearing around
 * the driver's head; pulse cadence rises with proximity/severity. Green-wave lock uses
 * a consonant three-note chime, spoof quarantine a low denial buzz.
 */
import { angleDiff } from '../core/geohash';
import type { AudioState } from '../core/types';

export class SpatialAudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private enabled = false;
  private ready = false;
  private lastCue: string | null = null;
  private cueListeners = new Set<(state: AudioState) => void>();

  get state(): AudioState {
    return { enabled: this.enabled, ready: this.ready, lastCue: this.lastCue };
  }

  onChange(listener: (state: AudioState) => void): () => void {
    this.cueListeners.add(listener);
    return () => this.cueListeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.cueListeners) listener(this.state);
  }

  private async ensureContext(): Promise<AudioContext | null> {
    if (typeof AudioContext === 'undefined') return null;
    try {
      if (!this.ctx) {
        this.ctx = new AudioContext({ latencyHint: 'interactive' });
        this.compressor = this.ctx.createDynamicsCompressor();
        this.compressor.threshold.value = -18;
        this.compressor.knee.value = 12;
        this.compressor.ratio.value = 6;
        this.compressor.attack.value = 0.003;
        this.compressor.release.value = 0.22;
        this.master = this.ctx.createGain();
        this.master.gain.value = this.enabled ? 0.6 : 0;
        this.compressor.connect(this.master);
        this.master.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      this.ready = this.ctx.state === 'running';
      this.updateListener(0);
      return this.ctx;
    } catch {
      this.ready = false;
      return null;
    }
  }

  async setEnabled(enabled: boolean): Promise<boolean> {
    this.enabled = enabled;
    if (enabled) {
      const ctx = await this.ensureContext();
      if (!ctx || !this.master) {
        this.enabled = false;
        this.emit();
        return false;
      }
      this.master.gain.cancelScheduledValues(ctx.currentTime);
      this.master.gain.linearRampToValueAtTime(0.6, ctx.currentTime + 0.15);
    } else if (this.ctx && this.master) {
      this.master.gain.cancelScheduledValues(this.ctx.currentTime);
      this.master.gain.linearRampToValueAtTime(0, this.ctx.currentTime + 0.1);
    }
    this.emit();
    return this.enabled;
  }

  /** Update the binaural listener heading (degrees clockwise from north). */
  updateListener(headingDeg: number): void {
    if (!this.ctx) return;
    const listener = this.ctx.listener;
    const rad = (headingDeg * Math.PI) / 180;
    const forwardX = Math.sin(rad);
    const forwardZ = -Math.cos(rad);
    try {
      listener.forwardX.setValueAtTime(forwardX, this.ctx.currentTime);
      listener.forwardY.setValueAtTime(0, this.ctx.currentTime);
      listener.forwardZ.setValueAtTime(forwardZ, this.ctx.currentTime);
      listener.upX.setValueAtTime(0, this.ctx.currentTime);
      listener.upY.setValueAtTime(1, this.ctx.currentTime);
      listener.upZ.setValueAtTime(0, this.ctx.currentTime);
      listener.positionX.setValueAtTime(0, this.ctx.currentTime);
      listener.positionY.setValueAtTime(0, this.ctx.currentTime);
      listener.positionZ.setValueAtTime(0, this.ctx.currentTime);
    } catch {
      // Older Safari exposes only setOrientation/setPosition; the default is safe.
    }
  }

  private makePanner(relativeBearingDeg: number, distanceM: number): PannerNode {
    const ctx = this.ctx as AudioContext;
    const panner = ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = 4;
    panner.maxDistance = 120;
    panner.rolloffFactor = 1.2;
    const rad = (relativeBearingDeg * Math.PI) / 180;
    const radius = Math.max(2, Math.min(14, distanceM / 10));
    const x = Math.sin(rad) * radius;
    const z = -Math.cos(rad) * radius;
    try {
      panner.positionX.value = x;
      panner.positionY.value = 0.35;
      panner.positionZ.value = z;
    } catch {
      panner.setPosition(x, 0.35, z);
    }
    panner.connect(this.compressor as DynamicsCompressorNode);
    return panner;
  }

  private noisePulse(
    panner: PannerNode,
    at: number,
    duration: number,
    gainValue: number,
    centerHz: number,
  ): void {
    const ctx = this.ctx as AudioContext;
    const frames = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < frames; i++) {
      const t = i / frames;
      data[i] = (Math.random() * 2 - 1) * Math.exp(-5 * t) * 0.35;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = centerHz;
    filter.Q.value = 1.4;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(gainValue, at);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    source.connect(filter).connect(gain).connect(panner);
    source.start(at);
    source.stop(at + duration);
  }

  private tone(
    at: number,
    duration: number,
    frequency: number,
    endFrequency: number,
    gainValue: number,
    destination: AudioNode,
  ): void {
    const ctx = this.ctx as AudioContext;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(frequency, at);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFrequency), at + duration);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(gainValue, at + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    osc.connect(gain).connect(destination);
    osc.start(at);
    osc.stop(at + duration + 0.02);
  }

  private cue(label: string): void {
    this.lastCue = label;
    this.emit();
  }

  /** Directional warning ping placed at the hazard bearing relative to the driver. */
  async hazardSonar(
    hazardBearingDeg: number,
    headingDeg: number,
    severity: number,
    distanceM: number,
  ): Promise<void> {
    if (!this.enabled) return;
    const ctx = await this.ensureContext();
    if (!ctx || !this.compressor) return;
    this.updateListener(headingDeg);
    const relative = angleDiff(hazardBearingDeg, headingDeg);
    const panner = this.makePanner(relative, distanceM);
    const urgency = Math.max(0.2, Math.min(1, severity / 100 + (150 - Math.min(150, distanceM)) / 300));
    const pulses = urgency > 0.7 ? 3 : urgency > 0.4 ? 2 : 1;
    const base = ctx.currentTime + 0.02;
    for (let i = 0; i < pulses; i++) {
      const at = base + i * (0.16 / Math.max(0.5, urgency));
      const pan = this.makePanner(relative, distanceM);
      this.tone(at, 0.11, 1150 + urgency * 220, 640, 0.16 * urgency, pan);
      this.noisePulse(pan, at, 0.1, 0.12 * urgency, 2600);
    }
    panner.disconnect();
    this.cue(`sonar ${Math.round(relative)}° / ${Math.round(distanceM)} m`);
  }

  /** A rising three-note lock chime. */
  async greenWaveLock(): Promise<void> {
    if (!this.enabled) return;
    const ctx = await this.ensureContext();
    if (!ctx || !this.compressor) return;
    const base = ctx.currentTime + 0.01;
    [660, 880, 1174.7].forEach((frequency, index) => {
      this.tone(base + index * 0.085, 0.22, frequency, frequency * 1.01, 0.11, this.compressor as AudioNode);
    });
    this.cue('green wave lock');
  }

  /** Low two-pulse denial for quarantined spoof packets. */
  async spoofBlocked(): Promise<void> {
    if (!this.enabled) return;
    const ctx = await this.ensureContext();
    if (!ctx || !this.compressor) return;
    const base = ctx.currentTime + 0.01;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.value = 88;
    gain.gain.setValueAtTime(0.0001, base);
    gain.gain.exponentialRampToValueAtTime(0.08, base + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, base + 0.18);
    osc.connect(gain).connect(this.compressor);
    osc.start(base);
    osc.stop(base + 0.2);
    this.cue('spoof quarantined');
  }

  /** Convoy formation ping, neutral center image. */
  async convoyPing(): Promise<void> {
    if (!this.enabled) return;
    const ctx = await this.ensureContext();
    if (!ctx || !this.compressor) return;
    const base = ctx.currentTime + 0.01;
    this.tone(base, 0.14, 520, 520, 0.08, this.compressor);
    this.tone(base + 0.16, 0.2, 680, 684, 0.08, this.compressor);
    this.cue('convoy ping');
  }

  dispose(): void {
    void this.ctx?.close();
    this.ctx = null;
    this.master = null;
    this.compressor = null;
    this.ready = false;
    this.enabled = false;
    this.cueListeners.clear();
  }
}
