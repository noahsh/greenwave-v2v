/**
 * Anti-spoof kinematic plausibility, replay protection and multi-peer quorum.
 * Crypto verification happens before ingest; this layer decides whether the claim is
 * physically possible and sufficiently corroborated to be trusted.
 *
 * Security boundary: only frames whose ECDSA signature has verified may reach ingest.
 * Unauthenticated frame failures are counted globally by the runtime and can never
 * mutate a peer's trust track.
 */
import { encodeGeohash, haversineM, angleDiff } from './geohash';
import type { TrustStats, V2VPacket } from './types';

const REPLAY_WINDOW_MS = 10_000;
const QUORUM_WINDOW_MS = 4_000;
const PAST_WINDOW_MS = 8_000;
const FUTURE_WINDOW_MS = 2_000;

export interface TrustDecision {
  accepted: boolean;
  reason: string;
  trust: number;
  spoofSuspected: boolean;
  cupholderFalseAlarm: boolean;
  quorum: number;
  confirmed: boolean;
  quarantine: boolean;
  hazardKey: string | null;
}

interface PeerTrack {
  signerId: number;
  trust: number;
  quarantined: boolean;
  quarantineReason: string | null;
  lastSeenAt: number;
  violations: number;
  nonBrakeStates: number;
  last: {
    t: number;
    lat: number;
    lon: number;
    speedMps: number;
    headingDeg: number;
  } | null;
  seenSeq: Map<number, number>;
}

interface Contributor {
  at: number;
  trust: number;
}

interface HazardCluster {
  key: string;
  type: string;
  firstAt: number;
  lastAt: number;
  contributors: Map<number, Contributor>;
  maxSeverity: number;
  lat: number;
  lon: number;
}

export interface TrustConfig {
  staticHazardQuorum: number;
  emergencyQuorum: number;
  maxPlausibleSpeedMps: number;
  quarantineTrust: number;
}

export const DEFAULT_TRUST_CONFIG: TrustConfig = {
  staticHazardQuorum: 2,
  emergencyQuorum: 1,
  maxPlausibleSpeedMps: 100,
  quarantineTrust: 0.25,
};

const emptyStats = (): TrustStats => ({
  accepted: 0,
  rejected: 0,
  quarantined: 0,
  cupholderRejects: 0,
  spoofs: 0,
  replays: 0,
  cryptoFailures: 0,
  invalidFrames: 0,
});

function isStaticHazard(type: V2VPacket['type']): boolean {
  return type === 'pothole' || type === 'hydroplane' || type === 'hazard';
}

/** Full kinematic plausibility + quorum engine over already-authenticated frames. */
export class KinematicTrustEngine {
  private peers = new Map<number, PeerTrack>();
  private clusters = new Map<string, HazardCluster>();
  private stats: TrustStats = emptyStats();
  private readonly config: TrustConfig;

  constructor(config: Partial<TrustConfig> = {}) {
    this.config = { ...DEFAULT_TRUST_CONFIG, ...config };
  }

  getStats(): TrustStats {
    return { ...this.stats };
  }

  get peerCount(): number {
    return this.peers.size;
  }

  get quarantinedSignerIds(): number[] {
    return [...this.peers.values()].filter((p) => p.quarantined).map((p) => p.signerId);
  }

  trackOf(signerId: number): { trust: number; quarantined: boolean; violations: number } | null {
    const peer = this.peers.get(signerId);
    return peer ? { trust: peer.trust, quarantined: peer.quarantined, violations: peer.violations } : null;
  }

  private ensurePeer(signerId: number): PeerTrack {
    let peer = this.peers.get(signerId);
    if (!peer) {
      peer = {
        signerId,
        trust: 1,
        quarantined: false,
        quarantineReason: null,
        lastSeenAt: Date.now(),
        violations: 0,
        nonBrakeStates: 0,
        last: null,
        seenSeq: new Map(),
      };
      this.peers.set(signerId, peer);
    }
    return peer;
  }

  private rememberSeq(peer: PeerTrack, seq: number, now: number): boolean {
    for (const [remembered, at] of peer.seenSeq) {
      if (now - at > REPLAY_WINDOW_MS) peer.seenSeq.delete(remembered);
    }
    if (peer.seenSeq.has(seq)) return false;
    peer.seenSeq.set(seq, now);
    if (peer.seenSeq.size > 512) {
      const oldest = peer.seenSeq.keys().next().value;
      if (oldest !== undefined) peer.seenSeq.delete(oldest);
    }
    return true;
  }

  /** Mark an authenticated signer as untrusted (impossible kinematics only). */
  quarantine(signerId: number, reason: string, spoof = true): void {
    const peer = this.ensurePeer(signerId);
    if (!peer.quarantined) this.stats.quarantined++;
    peer.quarantined = true;
    peer.quarantineReason = reason;
    peer.trust = 0;
    if (spoof) this.stats.spoofs++;
  }

  /**
   * Count a cryptographic/announcement rejection. This is deliberately signerless:
   * a forged frame can claim any victim signerId, so it must never silence that peer.
   */
  noteCryptoFailure(_claimedSignerId: number, _reason: string): void {
    this.stats.cryptoFailures++;
    this.stats.invalidFrames++;
    this.stats.spoofs++;
    this.stats.rejected++;
  }

  /** Count a structurally valid but stale/reordered frame without assigning blame. */
  noteDroppedFrame(_reason: string): void {
    this.stats.rejected++;
  }

  /** Register a locally observed phone-drop false alarm (never surfaced as a collision). */
  noteCupholderRejection(_reason: string): void {
    this.stats.cupholderRejects++;
    this.stats.rejected++;
  }

  /** Detect a phone-drop signature in a brake/collision claim. */
  detectCupholderPacket(packet: V2VPacket): boolean {
    const verticalG = Math.abs(packet.accelZMg) / 1000;
    const horizontalG = Math.hypot(packet.accelXMg, packet.accelYMg) / 1000;
    const verticalShare = verticalG / Math.max(0.001, verticalG + horizontalG);
    const stationary = packet.speedMps < 2.5;
    const noBrake = packet.brakePct < 15;
    return verticalG > 1.45 && verticalShare > 0.55 && noBrake && (stationary || horizontalG < 0.35);
  }

  /**
   * Ingest an authenticated frame. Enforces monotonic state, freshness, replay,
   * plausibility, and a time-bounded, trust-weighted quorum.
   */
  ingest(packet: V2VPacket, now = Date.now()): TrustDecision {
    const peer = this.ensurePeer(packet.signerId);
    peer.lastSeenAt = now;
    const base: TrustDecision = {
      accepted: false,
      reason: '',
      trust: peer.trust,
      spoofSuspected: false,
      cupholderFalseAlarm: false,
      quorum: 0,
      confirmed: false,
      quarantine: peer.quarantined,
      hazardKey: null,
    };

    if (peer.quarantined) {
      this.stats.rejected++;
      return { ...base, reason: peer.quarantineReason ?? 'quarantined signer' };
    }
    const age = now - packet.timestampMs;
    if (age > PAST_WINDOW_MS || age < -FUTURE_WINDOW_MS) {
      this.stats.rejected++;
      return { ...base, reason: age > 0 ? 'stale timestamp' : 'future-dated timestamp' };
    }
    if (!this.rememberSeq(peer, packet.seq, now)) {
      this.stats.replays++;
      this.stats.rejected++;
      return { ...base, reason: 'replay: duplicate signer+seq' };
    }

    // High-G cupholder screening applies to collision/brake claims, never to static
    // road-hazard reports (a pothole impact is naturally vertical and brake-free).
    if (packet.type === 'brake' && this.detectCupholderPacket(packet)) {
      this.stats.cupholderRejects++;
      this.stats.rejected++;
      peer.trust = Math.max(0.5, peer.trust - 0.05);
      return {
        ...base,
        reason: 'cupholder signature: vertical-dominant impact, no forward Δv',
        cupholderFalseAlarm: true,
        trust: peer.trust,
      };
    }

    let severe = false;
    let violation: string | null = null;
    const staticReport = isStaticHazard(packet.type);
    const prev = staticReport ? null : peer.last;
    // A brake requires at least two prior accepted non-brake states. One first-contact
    // heartbeat is not kinematic corroboration.
    const hadTrack = peer.nonBrakeStates >= 2;

    if (prev && packet.timestampMs <= prev.t) {
      peer.violations++;
      this.stats.rejected++;
      return {
        ...base,
        reason: `non-monotonic timestamp (${Math.round(prev.t - packet.timestampMs)} ms backwards)`,
        trust: peer.trust,
      };
    }

    if (staticReport && peer.last) {
      const reportDistance = haversineM(peer.last, packet);
      if (reportDistance > 2_500) {
        peer.violations++;
        peer.trust = Math.max(0, peer.trust - 0.1);
        this.stats.rejected++;
        return {
          ...base,
          reason: `hazard report ${reportDistance.toFixed(0)} m from signer track`,
          trust: peer.trust,
        };
      }
    }

    if (prev) {
      const dt = (packet.timestampMs - prev.t) / 1000;
      const impliedSpeed = haversineM(prev, packet) / dt;
      const residual = Math.abs(impliedSpeed - packet.speedMps);
      const allowed = Math.max(8, packet.speedMps * 0.6 + 4);
      const accel = (packet.speedMps - prev.speedMps) / dt;
      const headingResidual = Math.abs(angleDiff(packet.headingDeg, prev.headingDeg));
      if (impliedSpeed > this.config.maxPlausibleSpeedMps) {
        severe = true;
        violation = `impossible displacement: ${impliedSpeed.toFixed(0)} m/s implied`;
      } else if (residual > allowed) {
        violation = `GNSS/speed mismatch: ${residual.toFixed(1)} m/s residual`;
        severe = residual > allowed * 3;
      } else if (Math.abs(accel) > 14) {
        severe = true;
        violation = `impossible longitudinal acceleration: ${accel.toFixed(1)} m/s²`;
      } else if (headingResidual > 45 + 4 * dt) {
        violation = `impossible heading change: ${headingResidual.toFixed(0)}°`;
        severe = headingResidual > 150;
      }
    }

    if (violation && severe) {
      this.stats.rejected++;
      this.quarantine(packet.signerId, violation, true);
      return { ...base, reason: violation, spoofSuspected: true, quarantine: true };
    }
    if (violation) {
      peer.violations++;
      peer.trust = Math.max(0, peer.trust - 0.2);
      this.stats.rejected++;
      return {
        ...base,
        reason: violation,
        trust: peer.trust,
        spoofSuspected: false,
        quarantine: false,
      };
    }

    peer.trust = Math.min(1, peer.trust + 0.01);
    // A brake packet must never establish the very track used to corroborate itself.
    // Only non-emergency vehicle states advance the kinematic baseline.
    if (!staticReport && packet.type !== 'brake') {
      peer.nonBrakeStates = Math.min(1_000_000, peer.nonBrakeStates + 1);
      peer.last = {
        t: packet.timestampMs,
        lat: packet.lat,
        lon: packet.lon,
        speedMps: packet.speedMps,
        headingDeg: packet.headingDeg,
      };
    }
    this.stats.accepted++;

    let quorum = 0;
    let confirmed = false;
    let hazardKey: string | null = null;

    if (isStaticHazard(packet.type) || packet.type === 'brake') {
      const cell = encodeGeohash(packet.lat, packet.lon, 7);
      const kind = isStaticHazard(packet.type) ? packet.type : 'brake';
      hazardKey = `${cell}:${kind}`;
      const existing = this.clusters.get(hazardKey);
      const cluster: HazardCluster =
        existing && now - existing.lastAt <= QUORUM_WINDOW_MS
          ? existing
          : {
              key: hazardKey,
              type: packet.type,
              firstAt: now,
              lastAt: now,
              contributors: new Map<number, Contributor>(),
              maxSeverity: 0,
              lat: packet.lat,
              lon: packet.lon,
            };

      // Remove stale, low-trust or quarantined contributors before counting.
      for (const [signerId, contributor] of cluster.contributors) {
        const track = this.peers.get(signerId);
        if (
          now - contributor.at > QUORUM_WINDOW_MS ||
          !track ||
          track.quarantined ||
          track.trust < 0.35
        ) {
          cluster.contributors.delete(signerId);
        }
      }

      // Emergency braking requires a prior tracked non-brake state. Static hazards
      // require two trusted signers; they do not need a vehicle track merely to report.
      const eligible = kind === 'brake' ? hadTrack : true;
      if (eligible && peer.trust >= 0.35) {
        cluster.contributors.set(packet.signerId, { at: now, trust: peer.trust });
      }
      cluster.lastAt = now;
      cluster.maxSeverity = Math.max(cluster.maxSeverity, packet.severity);
      cluster.lat = packet.lat;
      cluster.lon = packet.lon;
      this.clusters.set(hazardKey, cluster);
      quorum = cluster.contributors.size;
      const threshold = kind === 'brake' ? this.config.emergencyQuorum : this.config.staticHazardQuorum;
      confirmed =
        quorum >= threshold &&
        packet.confidencePct >= 40 &&
        (kind !== 'brake' || hadTrack);
    }

    this.pruneClusters(now);
    return {
      accepted: true,
      reason: confirmed
        ? 'verified + quorum confirmed'
        : hazardKey
          ? 'verified, awaiting quorum/track'
          : 'verified',
      trust: peer.trust,
      spoofSuspected: false,
      cupholderFalseAlarm: false,
      quorum,
      confirmed,
      quarantine: false,
      hazardKey,
    };
  }

  private pruneClusters(now: number): void {
    for (const [key, cluster] of this.clusters) {
      if (now - cluster.lastAt > QUORUM_WINDOW_MS * 2) this.clusters.delete(key);
    }
  }

  /** Optionally unquarantine all demo peers (never used by production ingest path). */
  resetQuarantine(): void {
    for (const peer of this.peers.values()) {
      peer.quarantined = false;
      peer.quarantineReason = null;
      peer.trust = 0.7;
    }
  }
}
