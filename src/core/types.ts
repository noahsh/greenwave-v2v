/** Shared domain types. All SI units unless a suffix says otherwise. */
import type { NavigationSnapshot } from '../nav/types';

export type ViewMode = 'drive' | 'cockpit' | 'pill' | 'swarm' | 'convoy';

export type PacketType =
  | 'heartbeat'
  | 'brake'
  | 'hazard'
  | 'pothole'
  | 'hydroplane'
  | 'convoy'
  | 'glosa'
  | 'spat'
  | 'ack';

export const PACKET_TYPE_CODE: Record<PacketType, number> = {
  heartbeat: 1,
  brake: 2,
  hazard: 3,
  pothole: 4,
  hydroplane: 5,
  convoy: 6,
  glosa: 7,
  spat: 8,
  ack: 9,
};

export const PACKET_CODE_TYPE: Record<number, PacketType> = {
  1: 'heartbeat',
  2: 'brake',
  3: 'hazard',
  4: 'pothole',
  5: 'hydroplane',
  6: 'convoy',
  7: 'glosa',
  8: 'spat',
  9: 'ack',
};

/** Immutable signed V2V payload as stored in the 64-byte frame. */
export interface V2VPacket {
  version: number;
  type: PacketType;
  flags: number;
  severity: number;
  seq: number;
  timestampMs: number;
  lat: number;
  lon: number;
  speedMps: number;
  headingDeg: number;
  accelXMg: number;
  accelYMg: number;
  accelZMg: number;
  yawRateDps: number;
  brakePct: number;
  confidencePct: number;
  quorum: number;
  geohash30: number;
  targetSpeedMps: number;
  ttlMs: number;
  powNonce: number;
  keyEpoch: number;
  signerId: number;
}

export interface PeerAnnouncement {
  signerId: number;
  publicKey: string;
  keyEpoch: number;
  powNonce: number;
  powBits: number;
  label?: string;
  /** ECDSA P-256 proof-of-possession over the canonical announcement payload. */
  signature: string;
}

export interface VerifiedFrame {
  packet: V2VPacket;
  signature: Uint8Array;
  path: MeshPath;
  receivedAt: number;
  verification: 'valid' | 'invalid' | 'unknown-key' | 'stale' | 'replay';
}

export type MeshPath = 'broadcast' | 'webrtc' | 'relay' | 'ble' | 'offline';

export interface MeshStatus {
  path: MeshPath;
  primaryPath: MeshPath;
  peers: number;
  latencyMs: number;
  room: string;
  relayActive: boolean;
  webrtcState: 'off' | 'connecting' | 'live' | 'unavailable';
  broadcastState: 'off' | 'listening';
  framesIn: number;
  framesOut: number;
  lastError: string | null;
}

export interface TrustStats {
  accepted: number;
  rejected: number;
  quarantined: number;
  cupholderRejects: number;
  spoofs: number;
  replays: number;
  cryptoFailures: number;
  invalidFrames: number;
}

export interface HazardAlert {
  id: string;
  type: 'brake' | 'pothole' | 'hydroplane' | 'debris' | 'convoy' | 'spoof';
  lat: number;
  lon: number;
  severity: number;
  signerIds: number[];
  quorum: number;
  confirmedAt: number;
  distanceM: number;
  source: 'self' | MeshPath;
  message: string;
}

export interface PacketLogEntry {
  id: string;
  at: number;
  type: PacketType;
  signerIdHex: string;
  path: MeshPath;
  bytes: number;
  status: 'accepted' | 'rejected' | 'quarantined';
  reason: string;
  latencyMs: number;
}

export interface PlacedPacket {
  id: string;
  bytes: Uint8Array;
  packet: V2VPacket;
  at: number;
}

export interface BehaviorOptions {
  windshieldMirror: boolean;
  vulnerableRoadUser: boolean;
  audioEnabled: boolean;
  globalP2P: boolean;
  relayFallback: boolean;
}

export interface MotionEstimate {
  timestamp: number;
  linearAccel: { x: number; y: number; z: number };
  gravity: { x: number; y: number; z: number };
  gForce: number;
  longitudinalG: number;
  lateralG: number;
  verticalG: number;
  jerk: number;
  headingDeg: number;
  speedMps: number;
  cupholderScore: number;
  falseAlarmRejected: boolean;
  impactDetected: boolean;
  reasons: string[];
}

export interface SimVehicle {
  id: number;
  name: string;
  lane: number;
  s: number;
  speedMps: number;
  accelMps2: number;
  desiredSpeedMps: number;
  lat: number;
  lon: number;
  headingDeg: number;
  brakePct: number;
  glosaTargetMps: number;
  emergency: boolean;
  color: string;
}

export interface TrafficLight {
  id: string;
  name: string;
  lat: number;
  lon: number;
  s: number;
  phase: 'green' | 'amber' | 'red';
  phaseRemainingMs: number;
  cycleMs: number;
  greenMs: number;
  redMs: number;
  confidence: number;
}

export interface GlosaAdvice {
  targetSpeedMps: number;
  currentSpeedMps: number;
  distanceM: number;
  etaMs: number;
  phase: 'green' | 'amber' | 'red' | 'unknown';
  timeToGreenMs: number;
  locked: boolean;
  greensAhead: number;
  confidence: number;
  message: string;
  nextGreenInMs: number;
  greenWindowMs: number;
}

export interface ConvoyPeer {
  id: string;
  label: string;
  distanceM: number;
  bearingDeg: number;
  online: boolean;
  joinedAt: number;
}

export interface BlackBoxIncident {
  id: string;
  at: number;
  kind: 'hard-brake' | 'impact' | 'pothole' | 'manual';
  gForce: number;
  speedMps: number;
  lat: number;
  lon: number;
  note: string;
  telemetrySamples: number;
  clipAvailable: boolean;
}

export interface RuntimeMessage {
  id: string;
  at: number;
  message: string;
  tone: 'info' | 'warn' | 'critical' | 'good';
}

export interface ObdValue {
  pid: string;
  name: string;
  value: number | string;
  unit: string;
  at: number;
}

export interface ObdSnapshot {
  connected: boolean;
  source: 'bluetooth' | 'emulator' | 'none';
  readOnlyVerified: boolean;
  latencyMs: number;
  values: ObdValue[];
  dtcs: string[];
  lastError: string | null;
  deviceName: string | null;
}

export interface AudioState {
  enabled: boolean;
  ready: boolean;
  lastCue: string | null;
}

/** Dashcam capability and circular-buffer state exposed to the cockpit. */
export interface CameraStatus {
  active: boolean;
  supported: boolean;
  facingMode: 'environment' | 'user';
  error: string | null;
  bufferedSeconds: number;
  mimeType: string;
  width: number;
  height: number;
  evidenceCount: number;
}

export type DrivePermission = 'unknown' | 'granted' | 'denied' | 'unsupported';

export interface DriveState {
  active: boolean;
  starting: boolean;
  phase: 'off' | 'starting' | 'waiting-gps' | 'live' | 'error';
  error: string | null;
  lat: number | null;
  lon: number | null;
  accuracyM: number | null;
  speedMps: number;
  headingDeg: number;
  gpsAt: number | null;
  gpsPermission: DrivePermission;
  imuAvailable: boolean;
  imuPermission: DrivePermission;
  motion: MotionEstimate;
  geohash: string;
  startedAt: number | null;
  elapsedMs: number;
  distanceM: number;
  maxSpeedMps: number;
  packetsSent: number;
  hazardsReported: number;
  wakeLock: boolean;
  fullscreen: boolean;
  pendingHazards: number;
}

export interface TelemetryFrame {
  t: number;
  speedMps: number;
  gForce: number;
  longG: number;
  latG: number;
  brakePct: number;
  targetMps: number;
  lat: number;
  lon: number;
  headingDeg: number;
  meshPeers: number;
  hazardCount: number;
}

export interface RuntimeSnapshot {
  ready: boolean;
  bootError: string | null;
  vehicle: SimVehicle;
  vehicles: SimVehicle[];
  lights: TrafficLight[];
  glosa: GlosaAdvice;
  mesh: MeshStatus;
  trust: TrustStats;
  hazards: HazardAlert[];
  packets: PacketLogEntry[];
  crdt: { lights: number; hazards: number; persisted: boolean };
  drive: DriveState;
  nav: NavigationSnapshot;
  identity: {
    signerIdHex: string;
    secondsRemaining: number;
    powBits: number;
    epoch: number;
    rotatedAt: number;
    pubkeyPrefix: string;
  };
  behavior: BehaviorOptions;
  motion: MotionEstimate;
  obd: ObdSnapshot;
  audio: AudioState;
  camera: CameraStatus;
  incidents: BlackBoxIncident[];
  recording: { active: boolean; bufferedSeconds: number; armed: boolean };
  convoyRoom: string;
  convoyPeers: ConvoyPeer[];
  messages: RuntimeMessage[];
  networkOnline: boolean;
  lastRejection: string | null;
  lastQuarantine: string | null;
  simRunning: boolean;
}

export type RoamerRoomRole = 'current' | 'ahead_1' | 'ahead_2';
