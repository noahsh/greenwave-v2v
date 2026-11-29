/**
 * GreenWave orchestrator. Owns the primary identity, six-car sim, tri-path mesh,
 * kinematic trust, Yjs corridor CRDT, HRTF audio, OBD, BlackBox and convoy state.
 * React reads an immutable 10 Hz snapshot through useSyncExternalStore.
 */
import {
  IdentityManager,
  signerIdHex,
  verifyAnnouncement,
  verifyPayloadSignature,
  bytesToBase64,
  base64ToBytes,
} from '../core/cryptoIdentity';
import { KinematicTrustEngine, type TrustDecision } from '../core/kinematicTrust';
import {
  decodeYjsMessage,
  TriPathMesh,
  type MeshControl,
} from '../net/triPathMesh';
import { GeohashRoamer } from '../net/geohashRoamer';
import { HighwaySwarmSim, SIM_CORRIDOR, type SimPacketEvent, type SimSnapshot } from '../sim/highwaySwarmSim';
import { YjsCorridorStore } from '../core/yjsCorridorStore';
import { SpatialAudioEngine } from '../hardware/spatialAudio';
import { BlackBoxRecorder } from '../hardware/blackBoxRecorder';
import { CameraDashcam, cameraClipExtension } from '../hardware/cameraDashcam';
import { ObdManager } from '../hardware/obdBluetooth';
import { getNativeBridge } from '../hardware/nativeBridge';
import { kmh } from '../lib/format';
import { LiveDriveController, type DriveHazardKind } from './liveDrive';
import { NavigationController } from '../nav/navigationController';
import type { GeocodeResult, NavigationHazardInput } from '../nav/types';
import {
  bearingDeg,
  encodeGeohash,
  haversineM,
} from '../core/geohash';
import {
  describePacketType,
  packetGeohash,
  splitFrame,
  verifyFrame,
  FRAME_BYTES,
} from '../core/packetCodec';
import type {
  BehaviorOptions,
  BlackBoxIncident,
  ConvoyPeer,
  HazardAlert,
  MeshPath,
  MeshStatus,
  ObdSnapshot,
  PacketLogEntry,
  PeerAnnouncement,
  RuntimeMessage,
  RuntimeSnapshot,
  SimVehicle,
  TelemetryFrame,
  V2VPacket,
} from '../core/types';

const APP_VERSION = '1.2.0';
const MAX_HAZARDS = 14;
const MAX_PACKETS = 30;
const MAX_MESSAGES = 8;
const PENDING_FRAME_GRACE_MS = 2_500;

const emptyVehicle = (): SimVehicle => ({
  id: 0,
  name: 'You',
  lane: 1,
  s: 290,
  speedMps: 24.8,
  accelMps2: 0,
  desiredSpeedMps: 25,
  lat: SIM_CORRIDOR.origin.lat,
  lon: SIM_CORRIDOR.origin.lon,
  headingDeg: SIM_CORRIDOR.headingDeg,
  brakePct: 0,
  glosaTargetMps: 25,
  emergency: false,
  color: '#00F59B',
});

const emptyObd = (): ObdSnapshot => ({
  connected: false,
  source: 'none',
  readOnlyVerified: true,
  latencyMs: 0,
  values: [],
  dtcs: [],
  lastError: null,
  deviceName: null,
});

function randomConvoyCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = 'GW-';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function parseHashConvoy(): string | null {
  if (typeof location === 'undefined') return null;
  const match = /convoy=([A-Za-z0-9-]+)/.exec(location.hash);
  return match ? decodeURIComponent(match[1]).slice(0, 32) : null;
}

interface PendingFrame {
  frame: Uint8Array;
  path: MeshPath;
  at: number;
}

interface PeerPosition {
  signerId: number;
  lat: number;
  lon: number;
  speedMps: number;
  at: number;
  label: string;
}

interface ConvoyBeacon {
  from: string;
  signerId: number;
  label: string;
  lat: number;
  lon: number;
  speedMps: number;
  at: number;
  verified: boolean;
}

function convoyBeaconPayload(beacon: {
  code: string;
  at: number;
  lat: number;
  lon: number;
  speedMps: number;
  label: string;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      code: beacon.code,
      at: beacon.at,
      lat: Number(beacon.lat.toFixed(7)),
      lon: Number(beacon.lon.toFixed(7)),
      speedMps: Number(beacon.speedMps.toFixed(3)),
      label: beacon.label,
    }),
  );
}

function yjsAuthPayload(room: string, at: number, update: Uint8Array): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ room, at, update: bytesToBase64(update) }),
  );
}

export class GreenWaveRuntime {
  private identity = new IdentityManager({ powBits: 13, label: 'You' });
  private trust = new KinematicTrustEngine();
  private audio = new SpatialAudioEngine();
  private recorder = new BlackBoxRecorder();
  private camera = new CameraDashcam();
  private obd = new ObdManager();
  private mesh: TriPathMesh;
  private store: YjsCorridorStore;
  private sim: HighwaySwarmSim;
  private latestSim: SimSnapshot;
  private roamer: GeohashRoamer | null = null;
  private driveController: LiveDriveController;
  private navigation: NavigationController;
  private readonly demoRoom: string;
  private driveAutoP2P = false;
  private listeners = new Set<() => void>();
  private snapshot: RuntimeSnapshot;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEmitAt = 0;
  private keys = new Map<number, PeerAnnouncement>();
  private localAnnouncements = new Map<number, PeerAnnouncement>();
  private keyLastSeen = new Map<number, number>();
  private keySource = new Map<number, string>();
  private announceBySource = new Map<string, number[]>();
  private lastAnnounceWarn = 0;
  private localSigners = new Map<number, number>();
  private pendingFrames: PendingFrame[] = [];
  private peerPositions = new Map<number, PeerPosition>();
  private convoyBeacons = new Map<string, ConvoyBeacon>();
  private hazards: HazardAlert[] = [];
  private packets: PacketLogEntry[] = [];
  private messages: RuntimeMessage[] = [];
  private incidents: BlackBoxIncident[] = [];
  private behavior: BehaviorOptions = {
    windshieldMirror: false,
    vulnerableRoadUser: false,
    audioEnabled: false,
    globalP2P: false,
    relayFallback: false,
  };
  private obdSnapshot: ObdSnapshot = emptyObd();
  private meshStatus: MeshStatus;
  private ready = false;
  private starting = false;
  private started = false;
  private bootError: string | null = null;
  private roomOverride: string | null;
  private convoyRoom: string;
  private lastRejection: string | null = null;
  private lastQuarantine: string | null = null;
  private lastLocked = false;
  private lastTelemetryPush = 0;
  private lastLightsStore = 0;
  private lastConvoyBeacon = 0;
  private lastAnnounceAt = 0;
  private lastHazardEmit = new Map<string, number>();
  private lastQuorumHint = new Map<string, number>();
  private lastAutoIncident = 0;
  private packetCounter = 0;
  private heartbeatCounter = 0;
  private messageCounter = 0;
  private incidentCounter = 0;
  private obdPollTimer: ReturnType<typeof setInterval> | null = null;
  private obdPollBusy = false;
  private obdPollCount = 0;
  private timers: ReturnType<typeof setInterval>[] = [];
  private restoredIncidents = false;
  private networkOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
  private dashcamWarningShown = false;
  private recorderCanvas: HTMLCanvasElement | null = null;
  private incidentTelemetry = new Map<string, TelemetryFrame[]>();
  private incidentClips = new Map<string, Blob>();
  private incidentCameraClips = new Map<string, Blob>();
  private debugAttached = false;

  constructor() {
    this.roomOverride =
      typeof location !== 'undefined'
        ? new URLSearchParams(location.search).get('room')
        : null;
    const room =
      this.roomOverride ??
      encodeGeohash(SIM_CORRIDOR.origin.lat, SIM_CORRIDOR.origin.lon, 6);
    this.demoRoom = room;
    this.convoyRoom = parseHashConvoy() ?? randomConvoyCode();
    this.loadIncidents();

    this.mesh = new TriPathMesh({
      room,
      selfId: `tab-${Math.random().toString(36).slice(2, 9)}`,
      onFrame: (bytes, path) => {
        void this.handleIncomingFrame(bytes, path);
      },
      onControl: (message, path) => {
        void this.handleControl(message, path);
      },
      onStatus: (status) => this.handleMeshStatus(status),
      onPeerPresence: (peerId, present) => {
        if (present) {
          this.sendAnnouncements(true);
          this.pushMessage(`Mesh peer joined: ${peerId.slice(0, 10)}`, 'good');
          this.sendYjsState();
        }
      },
    });
    this.meshStatus = this.mesh.getStatus();

    this.sim = new HighwaySwarmSim(
      this.identity,
      {
        onSnapshot: (snapshot) => this.handleSimSnapshot(snapshot),
        onPacket: (event) => this.handleSimPacket(event),
        onAnnouncement: (announcement, primary) => {
          this.localAnnouncements.set(announcement.signerId, announcement);
          void this.registerAnnouncement(announcement, false, true).then((valid) => {
            if (valid && !primary) this.sendAnnouncements(false);
          });
        },
        onSpoofAnnouncement: (announcement) => {
          void this.registerAnnouncement(announcement, true, false, 'sim-spoof').then((valid) => {
            if (valid) this.broadcastAnnouncement(announcement);
          });
        },
        onEvent: (message, tone) => this.pushMessage(message, tone),
      },
      this.trust,
    );
    this.latestSim = this.sim.snapshot;
    this.store = new YjsCorridorStore(room);
    this.store.observe(() => {
      /* Yjs observers only refresh the derived HUD; packet snapshots drive rendering. */
    });

    this.navigation = new NavigationController(() => this.emit());
    this.driveController = new LiveDriveController({
      identity: this.identity,
      mesh: this.mesh,
      recorder: this.recorder,
      bridge: getNativeBridge(),
      onUpdate: () => {
        const drive = this.driveController.current;
        if (drive.lat !== null && drive.lon !== null) {
          this.navigation.updatePosition(
            { lat: drive.lat, lon: drive.lon },
            drive.headingDeg,
            drive.speedMps,
          );
        }
        this.emit();
      },
      onMessage: (message, tone) => this.pushMessage(message, tone),
      onIncident: (kind, note, data) =>
        this.captureIncident(kind, note, data.gForce, {
          speedMps: data.speedMps,
          lat: data.lat,
          lon: data.lon,
        }),
      onHazard: (kind, lat, lon, severity) => this.addDriveHazard(kind, lat, lon, severity),
      onRoomChange: () => {
        this.sendAnnouncements(true);
        this.sendYjsState();
      },
      meshPeers: () => this.mesh.getStatus().peers,
    });

    if (!this.roomOverride) {
      this.roamer = new GeohashRoamer({
        getPosition: () => {
          const vehicle = this.latestSim.vehicles[0] ?? emptyVehicle();
          return {
            lat: vehicle.lat,
            lon: vehicle.lon,
            headingDeg: vehicle.headingDeg,
            speedMps: vehicle.speedMps,
          };
        },
        onEnterRoom: (nextRoom) => {
          this.mesh.switchRoom(nextRoom);
          this.pushMessage(`Geohash handover → ${nextRoom}`, 'info');
        },
        onPrewarmRoom: (nextRoom) => {
          this.mesh.prewarmRoom(nextRoom);
        },
        prewarmSeconds: 15,
      });
    }

    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): RuntimeSnapshot => this.snapshot;

  async start(): Promise<void> {
    if (this.started) return;
    if (this.starting) {
      for (let i = 0; i < 120 && !this.ready && !this.bootError; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return;
    }
    this.starting = true;
    this.pushMessage('Booting GreenWave · minting ECDSA + Hashcash…', 'info');
    try {
      await this.identity.init();
      const primaryAnnouncement = await this.identity.signedAnnouncement('You');
      this.localAnnouncements.set(primaryAnnouncement.signerId, primaryAnnouncement);
      await this.registerAnnouncement(primaryAnnouncement, false, true);
      this.identity.onChange(() => {
        void (async () => {
          try {
            const announcement = await this.identity.signedAnnouncement('You');
            this.localAnnouncements.set(announcement.signerId, announcement);
            await this.registerAnnouncement(announcement, false, true);
            this.broadcastAnnouncement(announcement);
            this.pushMessage('Ephemeral key rotated · new signer announced', 'info');
          } catch {
            /* rotation race */
          }
        })();
      });

      this.mesh.start();
      this.meshStatus = this.mesh.getStatus();
      this.mesh.prewarmRoom(`convoy-${this.convoyRoom}`);
      this.store.onLocalUpdate((update) => {
        void this.publishYjsUpdate(update);
      });
      await this.store.init();

      await this.sim.start();
      if (!this.sim.isReady) throw new Error('Swarm identity initialization failed');
      this.latestSim = this.sim.snapshot;
      this.ready = true;
      this.started = true;
      this.ensureRecorderCanvas();
      this.drawRecorderCanvas();

      this.timers.push(setInterval(() => this.sendAnnouncements(true), 10_000));
      this.timers.push(setInterval(() => this.storeLightsToYjs(), 1_500));
      this.timers.push(setInterval(() => this.cleanup(), 1_000));
      this.timers.push(
        setInterval(() => {
          if (this.driveController.current.active) this.drawRecorderCanvas();
          else this.pushTelemetry();
        }, 100),
      );
      this.timers.push(setInterval(() => void this.sendConvoyBeacon(), 2_000));
      this.timers.push(setInterval(() => this.tickRoamer(), 1_500));
      this.timers.push(setInterval(() => this.checkRecordingState(), 1_500));

      if (typeof window !== 'undefined') {
        window.addEventListener('online', () => {
          this.networkOnline = true;
          this.emit();
        });
        window.addEventListener('offline', () => {
          this.networkOnline = false;
          this.emit();
        });
      }
      this.pushTelemetry();
      this.sendAnnouncements(true);
      void this.sendConvoyBeacon(true);
      this.pushMessage(`${this.convoyRoom.startsWith('GW-') ? 'Convoy channel armed' : 'Convoy linked'} · ${this.mesh.currentRoom}`, 'good');
      this.attachDebug();
      this.emit();
    } catch (error) {
      this.bootError = error instanceof Error ? error.message : 'Runtime boot failed';
      this.pushMessage(this.bootError, 'critical');
      this.emit();
    } finally {
      this.starting = false;
    }
  }

  // ---------------------------------------------------------------- snapshot

  private buildSnapshot(): RuntimeSnapshot {
    const sim = this.latestSim;
    const identity = this.identity.current;
    const vehicle = sim.vehicles[0] ?? emptyVehicle();
    return {
      ready: this.ready,
      bootError: this.bootError,
      vehicle,
      vehicles: sim.vehicles,
      lights: sim.lights,
      glosa: sim.glosa,
      mesh: this.meshStatus,
      trust: this.trust.getStats(),
      hazards: [...this.hazards],
      packets: [...this.packets],
      crdt: {
        lights: this.store.getLights().length,
        hazards: this.store.getHazards().length,
        persisted: this.store.stats.persisted,
      },
      drive: this.driveController.current,
      nav: this.navigation.snapshot,
      identity: {
        signerIdHex: identity ? signerIdHex(identity.signerId) : '--------',
        secondsRemaining: this.identity.secondsRemaining(),
        powBits: this.identity.powBits,
        epoch: identity?.keyEpoch ?? 0,
        rotatedAt: identity?.createdAt ?? 0,
        pubkeyPrefix: identity ? identity.publicKeyBase64.slice(0, 10) : '----------',
      },
      behavior: { ...this.behavior },
      motion: sim.motion,
      obd: { ...this.obdSnapshot, values: [...this.obdSnapshot.values], dtcs: [...this.obdSnapshot.dtcs] },
      audio: this.audio.state,
      camera: { ...this.camera.state, evidenceCount: this.camera.evidenceCount },
      incidents: [...this.incidents],
      recording: this.recorder.state,
      convoyRoom: this.convoyRoom,
      convoyPeers: this.buildConvoyPeers(),
      messages: [...this.messages],
      networkOnline: this.networkOnline,
      lastRejection: this.lastRejection,
      lastQuarantine: this.lastQuarantine,
      simRunning: sim.simRunning,
    };
  }

  private emit(): void {
    const now = Date.now();
    if (now - this.lastEmitAt < 90) {
      if (!this.emitTimer) {
        this.emitTimer = setTimeout(() => {
          this.emitTimer = null;
          this.emit();
        }, Math.max(10, 90 - (now - this.lastEmitAt)));
      }
      return;
    }
    this.lastEmitAt = now;
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) listener();
  }

  private buildConvoyPeers(): ConvoyPeer[] {
    const own = this.latestSim.vehicles[0] ?? emptyVehicle();
    const now = Date.now();
    const peers: ConvoyPeer[] = [];
    const seen = new Set<string>();
    for (const beacon of this.convoyBeacons.values()) {
      if (
        beacon.at > now - 15_000 &&
        !this.localSigners.has(beacon.signerId)
      ) {
        if (seen.has(beacon.from)) continue;
        seen.add(beacon.from);
        peers.push({
          id: beacon.from,
          label: beacon.label,
          distanceM: Math.round(
            haversineM({ lat: own.lat, lon: own.lon }, { lat: beacon.lat, lon: beacon.lon }),
          ),
          bearingDeg: Math.round(
            bearingDeg({ lat: own.lat, lon: own.lon }, { lat: beacon.lat, lon: beacon.lon }),
          ),
          online: beacon.at > now - 9_000,
          joinedAt: beacon.at,
        });
      }
    }
    const ownSigner = this.identity.current?.signerId;
    const nearby = [...this.peerPositions.values()]
      .filter((peer) => {
        if (peer.at <= now - 8_000) return false;
        if (peer.signerId === ownSigner) return false;
        if (this.driveController.current.active && this.localSigners.has(peer.signerId)) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.at - a.at)
      .slice(0, 6);
    for (const peer of nearby) {
      const id = signerIdHex(peer.signerId);
      if (seen.has(id)) continue;
      seen.add(id);
      peers.push({
        id,
        label: peer.label,
        distanceM: Math.round(
          haversineM({ lat: own.lat, lon: own.lon }, { lat: peer.lat, lon: peer.lon }),
        ),
        bearingDeg: Math.round(
          bearingDeg({ lat: own.lat, lon: own.lon }, { lat: peer.lat, lon: peer.lon }),
        ),
        online: true,
        joinedAt: peer.at,
      });
    }
    return peers.sort((a, b) => a.distanceM - b.distanceM).slice(0, 8);
  }

  // ---------------------------------------------------------------- packets

  private handleSimPacket(event: SimPacketEvent): void {
    void this.mesh.broadcastFrame(event.frame);
    void this.handleIncomingFrame(event.frame, 'broadcast');
  }

  private async handleIncomingFrame(frame: Uint8Array, path: MeshPath): Promise<void> {
    const result = await verifyFrame(frame, (id) => this.keys.get(id));
    if (!result.ok) {
      if (result.packet && result.reason === 'unknown signer key') {
        if (this.pendingFrames.length < 80) {
          this.pendingFrames.push({ frame: frame.slice(), path, at: Date.now() });
        }
        return;
      }
      if (result.packet) {
        if (result.signatureValid) {
          // Authenticated but stale/future/epoch-mismatched: drop without blaming a key.
          this.trust.noteDroppedFrame(result.reason);
          this.lastQuarantine = `FRAME DROPPED · ${result.reason}`;
          this.pushPacketLog(result.packet, path, 'rejected', result.reason);
          this.pushMessage(this.lastQuarantine, 'warn');
        } else {
          // A forged frame can claim any signerId. Count the rejection globally and
          // never quarantine the claimed signer from unauthenticated data.
          this.trust.noteCryptoFailure(result.packet.signerId, result.reason);
          this.lastQuarantine = `SPOOF FRAME QUARANTINED · ${result.reason}`;
          this.pushPacketLog(result.packet, path, 'quarantined', result.reason);
          this.pushMessage(`Spoof frame quarantined · ${result.reason}`, 'critical');
          void this.audio.spoofBlocked();
        }
      } else {
        this.trust.noteDroppedFrame(result.reason);
        this.lastQuarantine = `MALFORMED FRAME DROPPED · ${result.reason}`;
        this.pushMessage(this.lastQuarantine, 'warn');
      }
      this.emit();
      return;
    }
    if (!result.packet) return;
    this.keyLastSeen.set(result.packet.signerId, Date.now());
    this.ingestVerified(result.packet, path);
  }

  private ingestVerified(packet: V2VPacket, path: MeshPath): void {
    const decision = this.trust.ingest(packet);
    const status: PacketLogEntry['status'] = decision.accepted
      ? 'accepted'
      : decision.quarantine
        ? 'quarantined'
        : 'rejected';
    this.pushPacketLog(packet, path, status, decision.reason);

    if (decision.quarantine && !decision.accepted) {
      this.lastQuarantine = `SIGNER QUARANTINED · ${decision.reason}`;
      this.pushMessage(this.lastQuarantine, 'critical');
      void this.audio.spoofBlocked();
    }
    if (decision.cupholderFalseAlarm) {
      this.lastRejection = `CUPHOLDER DROP REJECTED · ${decision.reason}`;
      this.pushMessage(this.lastRejection, 'good');
    }
    if (!decision.accepted) {
      this.emit();
      return;
    }

    const label = this.keys.get(packet.signerId)?.label ?? `peer-${signerIdHex(packet.signerId)}`;
    const staticReport =
      packet.type === 'pothole' || packet.type === 'hydroplane' || packet.type === 'hazard';
    if (!staticReport) {
      this.peerPositions.set(packet.signerId, {
        signerId: packet.signerId,
        lat: packet.lat,
        lon: packet.lon,
        speedMps: packet.speedMps,
        at: Date.now(),
        label,
      });
    }
    if (packet.type !== 'heartbeat') {
      this.considerHazard(packet, decision, path, label);
    }
    this.emit();
  }

  private considerHazard(
    packet: V2VPacket,
    decision: TrustDecision,
    path: MeshPath,
    label: string,
  ): void {
    const now = Date.now();
    const key = decision.hazardKey ?? `${packetGeohash(packet)}:${packet.type}`;
    if (!decision.confirmed) {
      if (decision.quorum > 0) {
        const lastHint = this.lastQuorumHint.get(key) ?? 0;
        if (now - lastHint > 3_000) {
          this.lastQuorumHint.set(key, now);
          this.pushMessage(
            `${describePacketType(packet.type)} report ${decision.quorum}/2 · awaiting peer quorum`,
            'info',
          );
        }
      }
      return;
    }
    const last = this.lastHazardEmit.get(key) ?? 0;
    if (now - last < 1_500) return;
    this.lastHazardEmit.set(key, now);

    const own = this.latestSim.vehicles[0] ?? emptyVehicle();
    const distance = Math.round(
      haversineM({ lat: own.lat, lon: own.lon }, { lat: packet.lat, lon: packet.lon }),
    );
    const bearing = bearingDeg({ lat: own.lat, lon: own.lon }, { lat: packet.lat, lon: packet.lon });
    const hazardType: HazardAlert['type'] =
      packet.type === 'brake'
        ? 'brake'
        : packet.type === 'pothole'
          ? 'pothole'
          : packet.type === 'hydroplane'
            ? 'hydroplane'
            : 'debris';
    const message =
      hazardType === 'brake'
        ? `PANIC BRAKE · ${label}`
        : hazardType === 'pothole'
          ? `POTHOLE CONFIRMED · ${decision.quorum}/2 peers`
          : hazardType === 'hydroplane'
            ? `HYDROPLANE · ${decision.quorum}/2 peers`
            : `ROAD HAZARD · ${label}`;
    const alert: HazardAlert = {
      id: `${key}:${now}`,
      type: hazardType,
      lat: packet.lat,
      lon: packet.lon,
      severity: packet.severity,
      signerIds: [packet.signerId],
      quorum: decision.quorum,
      confirmedAt: now,
      distanceM: distance,
      source: this.sim.getSignerIndex(packet.signerId) >= 0 ? 'self' : path,
      message,
    };
    this.hazards.unshift(alert);
    if (this.hazards.length > MAX_HAZARDS) this.hazards.length = MAX_HAZARDS;
    this.syncNavigationHazards();
    this.sim.applyCooperativeHazard(packet.signerId, packet.lat, packet.lon, packet.severity);
    void this.audio.hazardSonar(bearing, own.headingDeg, packet.severity, distance);
    this.pushMessage(message, hazardType === 'brake' ? 'critical' : 'warn');

    if (hazardType !== 'brake') {
      this.store.upsertHazard({
        id: key,
        type: hazardType === 'pothole' ? 'pothole' : hazardType === 'hydroplane' ? 'hydroplane' : 'debris',
        lat: packet.lat,
        lon: packet.lon,
        severity: packet.severity,
        updatedAt: now,
        expiresAt: now + 90_000,
        quorum: decision.quorum,
        signers: [packet.signerId],
        note: message,
      });
    }
    if (hazardType === 'brake' && packet.severity >= 85 && now - this.lastAutoIncident > 8_000) {
      this.lastAutoIncident = now;
      const eventG = Math.abs(packet.accelXMg) / 1000;
      setTimeout(() => {
        if (this.ready) this.captureIncident('hard-brake', `V2V panic brake from ${label}`, eventG);
      }, 700);
    }
  }

  private pushPacketLog(
    packet: V2VPacket,
    path: MeshPath,
    status: PacketLogEntry['status'],
    reason: string,
  ): void {
    this.packetCounter++;
    this.heartbeatCounter++;
    if (packet.type === 'heartbeat' && this.heartbeatCounter % 7 !== 0 && status === 'accepted') {
      return;
    }
    this.packets.unshift({
      id: `pkt-${this.packetCounter}`,
      at: Date.now(),
      type: packet.type,
      signerIdHex: signerIdHex(packet.signerId),
      path,
      bytes: FRAME_BYTES,
      status,
      reason,
      latencyMs: Math.max(0, Math.round(Date.now() - packet.timestampMs)),
    });
    if (this.packets.length > MAX_PACKETS) this.packets.length = MAX_PACKETS;
  }

  // ---------------------------------------------------------------- control

  private async handleControl(message: MeshControl, _path: MeshPath): Promise<void> {
    if (message.from === this.mesh.selfId) return;
    if (message.kind === 'announce') {
      const isNew = !this.keys.has(message.announcement.signerId);
      if (await this.registerAnnouncement(message.announcement, true, false, message.from)) {
        if (isNew) {
          this.sendAnnouncements(false);
          this.flushPendingFrames();
          this.sendYjsState();
          this.emit();
        }
      } else {
        this.pushMessage('Rejected peer announcement · proof-of-possession/PoW failed', 'warn');
      }
      return;
    }
    if (message.kind === 'yjs') {
      await this.receiveYjsUpdate(message);
      return;
    }
    if (message.kind === 'convoy') {
      await this.handleConvoyBeacon(message);
      return;
    }
  }

  private async handleConvoyBeacon(message: Extract<MeshControl, { kind: 'convoy' }>): Promise<void> {
    if (message.code !== this.convoyRoom) return;
    const now = Date.now();
    if (Math.abs(now - message.at) > 15_000) return;
    const announcement = this.keys.get(message.signerId);
    if (!announcement) return;
    try {
      const signature = base64ToBytes(message.signature);
      const valid = await verifyPayloadSignature(
        announcement.publicKey,
        convoyBeaconPayload(message),
        signature,
      );
      if (!valid) {
        this.trust.noteCryptoFailure(message.signerId, 'convoy beacon ECDSA verification failed');
        this.pushMessage('Convoy beacon rejected · bad ECDSA signature', 'warn');
        this.emit();
        return;
      }
      this.convoyBeacons.set(signerIdHex(message.signerId), {
        from: signerIdHex(message.signerId),
        signerId: message.signerId,
        label: message.label,
        lat: message.lat,
        lon: message.lon,
        speedMps: message.speedMps,
        at: message.at,
        verified: true,
      });
      this.emit();
    } catch {
      // Malformed signature material is ignored.
    }
  }

  private async registerAnnouncement(
    announcement: PeerAnnouncement,
    fromPeer: boolean,
    local = false,
    source = 'local',
  ): Promise<boolean> {
    const now = Date.now();
    if (!local) {
      // Per-source throttle. A junk flood from one tab cannot block other peers'
      // announcements; proofs are checked after this cheap gate.
      const stamps = (this.announceBySource.get(source) ?? []).filter((at) => now - at < 10_000);
      if (stamps.length >= 16) {
        this.announceBySource.set(source, stamps);
        if (now - this.lastAnnounceWarn > 10_000) {
          this.lastAnnounceWarn = now;
          this.pushMessage('Announcement rate limit · source throttled', 'warn');
        }
        return false;
      }
      stamps.push(now);
      this.announceBySource.set(source, stamps);
    }
    if (!(await verifyAnnouncement(announcement))) return false;
    this.pruneRegistry(now);
    const current = this.keys.get(announcement.signerId);
    if (current && current.publicKey !== announcement.publicKey) {
      // 32-bit signer IDs are truncated fingerprints; never let a different key
      // replace an established signer ID (collision/squatting protection).
      return false;
    }
    if (
      current &&
      current.publicKey === announcement.publicKey &&
      current.keyEpoch === announcement.keyEpoch
    ) {
      this.keyLastSeen.set(announcement.signerId, now);
      this.keySource.set(announcement.signerId, source);
      if (local) this.localSigners.set(announcement.signerId, now);
      return true;
    }
    if (
      current &&
      current.publicKey === announcement.publicKey &&
      announcement.keyEpoch < current.keyEpoch
    ) {
      // Replayed previous-epoch announcement must not downgrade a live key.
      return false;
    }
    if (current && this.localSigners.has(announcement.signerId) && !local) {
      return false;
    }
    if (local) {
      this.localSigners.set(announcement.signerId, now);
    } else {
      // Bound each source to a small key fleet so a single tab cannot own the registry.
      const sourceKeys = [...this.keys.keys()].filter(
        (signerId) => !this.localSigners.has(signerId) && this.keySource.get(signerId) === source,
      );
      if (sourceKeys.length >= 12 && !this.keys.has(announcement.signerId)) {
        const oldest = sourceKeys.sort(
          (a, b) => (this.keyLastSeen.get(a) ?? 0) - (this.keyLastSeen.get(b) ?? 0),
        )[0];
        if (oldest !== undefined) {
          this.keys.delete(oldest);
          this.keySource.delete(oldest);
          this.keyLastSeen.delete(oldest);
        }
      }
      if (this.keys.size >= 256 && !this.keys.has(announcement.signerId)) {
        this.evictOneRemoteKey(now);
      }
      if (this.keys.size >= 256 && !this.keys.has(announcement.signerId)) {
        if (now - this.lastAnnounceWarn > 10_000) {
          this.lastAnnounceWarn = now;
          this.pushMessage('Key registry saturated · admission deferred', 'warn');
        }
        return false;
      }
    }
    this.keys.set(announcement.signerId, announcement);
    this.keyLastSeen.set(announcement.signerId, now);
    this.keySource.set(announcement.signerId, source);
    if (fromPeer) this.flushPendingFrames();
    return true;
  }

  /** Expire keys the protocol will no longer accept, plus long-silent remote keys. */
  private pruneRegistry(now: number): void {
    const currentEpoch = Math.floor(now / 600_000);
    for (const [signerId, announcement] of this.keys) {
      if (this.localSigners.has(signerId)) continue;
      const lastSeen = this.keyLastSeen.get(signerId) ?? 0;
      const staleEpoch = announcement.keyEpoch < currentEpoch - 2;
      const silent = now - lastSeen > 15 * 60_000;
      if (staleEpoch || silent) {
        this.keys.delete(signerId);
        this.keySource.delete(signerId);
        this.keyLastSeen.delete(signerId);
      }
    }
    for (const [source, stamps] of this.announceBySource) {
      const fresh = stamps.filter((at) => now - at < 10_000);
      if (fresh.length === 0) this.announceBySource.delete(source);
      else this.announceBySource.set(source, fresh);
    }
    // Only current and previous local epoch keys are re-broadcast or protected.
    for (const [signerId, announcement] of this.localAnnouncements) {
      if (announcement.keyEpoch < currentEpoch - 1) {
        this.localAnnouncements.delete(signerId);
        this.localSigners.delete(signerId);
        this.keys.delete(signerId);
        this.keySource.delete(signerId);
        this.keyLastSeen.delete(signerId);
      }
    }
  }

  /**
   * Admission policy: prefer stale keys, then the most crowded source, then the
   * least-recently-active remote key. Local identities are never evicted.
   */
  private evictOneRemoteKey(now: number): void {
    const candidates = [...this.keys.keys()].filter(
      (signerId) => !this.localSigners.has(signerId),
    );
    if (candidates.length === 0) return;

    const stale = candidates
      .filter((signerId) => now - (this.keyLastSeen.get(signerId) ?? 0) > 120_000)
      .sort((a, b) => (this.keyLastSeen.get(a) ?? 0) - (this.keyLastSeen.get(b) ?? 0));
    let victim = stale[0];

    if (victim === undefined) {
      const counts = new Map<string, number>();
      for (const signerId of candidates) {
        const source = this.keySource.get(signerId) ?? 'unknown';
        counts.set(source, (counts.get(source) ?? 0) + 1);
      }
      const crowdedSource = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const crowded = candidates
        .filter((signerId) => (this.keySource.get(signerId) ?? 'unknown') === crowdedSource)
        .sort((a, b) => (this.keyLastSeen.get(a) ?? 0) - (this.keyLastSeen.get(b) ?? 0));
      victim = crowded[0] ?? candidates.sort(
        (a, b) => (this.keyLastSeen.get(a) ?? 0) - (this.keyLastSeen.get(b) ?? 0),
      )[0];
    }

    if (victim !== undefined) {
      this.keys.delete(victim);
      this.keySource.delete(victim);
      this.keyLastSeen.delete(victim);
    }
  }

  private flushPendingFrames(): void {
    if (this.pendingFrames.length === 0) return;
    const ready: PendingFrame[] = [];
    const waiting: PendingFrame[] = [];
    for (const pending of this.pendingFrames) {
      const decoded = splitFrame(pending.frame).decoded;
      if (!decoded.ok || !decoded.packet) {
        continue;
      }
      if (this.keys.has(decoded.packet.signerId)) ready.push(pending);
      else waiting.push(pending);
    }
    this.pendingFrames = waiting;
    for (const pending of ready) {
      void this.handleIncomingFrame(pending.frame, pending.path);
    }
  }

  private broadcastAnnouncement(announcement: PeerAnnouncement): void {
    this.mesh.sendControl({
      kind: 'announce',
      from: this.mesh.selfId,
      room: this.mesh.currentRoom,
      at: Date.now(),
      announcement,
      label: announcement.label,
    });
  }

  private sendAnnouncements(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastAnnounceAt < 2_000) return;
    this.lastAnnounceAt = now;
    this.pruneRegistry(now);
    if (this.driveController.current.active || this.driveController.current.starting) {
      const primaryId = this.identity.current?.signerId;
      const primary = primaryId !== undefined ? this.localAnnouncements.get(primaryId) : undefined;
      if (primary) this.broadcastAnnouncement(primary);
      return;
    }
    for (const announcement of this.localAnnouncements.values()) {
      this.broadcastAnnouncement(announcement);
    }
  }

  private sendYjsState(): void {
    try {
      void this.publishYjsUpdate(this.store.encodeState());
    } catch {
      /* store not ready */
    }
  }

  /** Yjs updates are authenticated at the control-channel boundary before merge. */
  private async publishYjsUpdate(update: Uint8Array): Promise<void> {
    const identity = this.identity.current;
    if (!identity || !this.ready) return;
    try {
      const room = this.mesh.currentRoom;
      const at = Date.now();
      const signature = await this.identity.sign(yjsAuthPayload(room, at, update));
      const current = this.identity.current;
      if (!current || current.signerId !== identity.signerId) return;
      this.mesh.sendControl({
        kind: 'yjs',
        from: this.mesh.selfId,
        room,
        at,
        update: bytesToBase64(update),
        signerId: identity.signerId,
        signature: bytesToBase64(signature),
      });
    } catch {
      // A rotation during signing drops one CRDT delta; the next update converges.
    }
  }

  private async receiveYjsUpdate(
    message: Extract<MeshControl, { kind: 'yjs' }>,
  ): Promise<void> {
    if (message.room !== this.mesh.currentRoom) return;
    if (Math.abs(Date.now() - message.at) > 15_000) return;
    const announcement = this.keys.get(message.signerId);
    const update = decodeYjsMessage(message);
    if (!announcement || !update) return;
    try {
      const valid = await verifyPayloadSignature(
        announcement.publicKey,
        yjsAuthPayload(message.room, message.at, update),
        base64ToBytes(message.signature),
      );
      if (!valid) {
        this.trust.noteCryptoFailure(message.signerId, 'Yjs update signature failed');
        this.pushMessage('CRDT update rejected · bad signature', 'warn');
        return;
      }
      this.store.applyRemoteUpdate(update);
      this.emit();
    } catch {
      // Malformed signature bytes are ignored.
    }
  }

  // ---------------------------------------------------------------- sim / UI

  private handleSimSnapshot(snapshot: SimSnapshot): void {
    this.latestSim = snapshot;
    this.drawRecorderCanvas();
    if (
      snapshot.glosa.locked &&
      !this.lastLocked &&
      this.audio.state.enabled
    ) {
      void this.audio.greenWaveLock();
    }
    this.lastLocked = snapshot.glosa.locked;
    const now = Date.now();
    if (now - this.lastTelemetryPush >= 90) {
      this.pushTelemetry(now);
    }
    if (now - this.lastLightsStore > 1_200) {
      this.lastLightsStore = now;
      this.storeLightsToYjs();
    }
    if (this.ready) this.emit();
  }

  private pushTelemetry(now = Date.now()): void {
    if (this.driveController.current.active) return;
    this.lastTelemetryPush = now;
    const sim = this.latestSim;
    const vehicle = sim.vehicles[0] ?? emptyVehicle();
    this.recorder.pushTelemetry({
      t: now,
      speedMps: vehicle.speedMps,
      gForce: sim.motion.gForce,
      longG: sim.motion.longitudinalG,
      latG: sim.motion.lateralG,
      brakePct: vehicle.brakePct,
      targetMps: sim.glosa.targetSpeedMps,
      lat: vehicle.lat,
      lon: vehicle.lon,
      headingDeg: vehicle.headingDeg,
      meshPeers: this.meshStatus.peers,
      hazardCount: this.hazards.length,
    });
  }

  private storeLightsToYjs(): void {
    if (!this.ready) return;
    if (this.driveController.current.active) return;
    const now = Date.now();
    for (const light of this.latestSim.lights) {
      this.store.upsertLight({
        id: light.id,
        name: light.name,
        lat: light.lat,
        lon: light.lon,
        greenMs: light.greenMs,
        redMs: light.redMs,
        phase: light.phase,
        updatedAt: now,
        confidence: light.confidence,
        contributors: 1,
      });
    }
  }

  private tickRoamer(): void {
    if (!this.roamer) return;
    if (this.driveController.current.active) return;
    this.roamer.tick(Date.now());
  }

  private cleanup(): void {
    const now = Date.now();
    const hazardCount = this.hazards.length;
    this.hazards = this.hazards.filter((hazard) => now - hazard.confirmedAt < 25_000);
    if (this.hazards.length !== hazardCount) this.syncNavigationHazards();
    else if (this.navigation.snapshot.route) this.syncNavigationHazards();
    for (const [signerId, position] of this.peerPositions) {
      if (now - position.at > 10_000) this.peerPositions.delete(signerId);
    }
    for (const [from, beacon] of this.convoyBeacons) {
      if (now - beacon.at > 20_000) this.convoyBeacons.delete(from);
    }
    for (const [key, at] of this.lastHazardEmit) {
      if (now - at > 30_000) this.lastHazardEmit.delete(key);
    }
    const expired = this.pendingFrames.filter((pending) => now - pending.at > PENDING_FRAME_GRACE_MS);
    this.pendingFrames = this.pendingFrames.filter(
      (pending) => now - pending.at <= PENDING_FRAME_GRACE_MS,
    );
    for (const pending of expired) {
      const decoded = splitFrame(pending.frame).decoded;
      if (decoded.ok && decoded.packet) {
        this.trust.noteDroppedFrame('announcement never arrived · unknown key');
        this.lastQuarantine = 'FRAME DROPPED · unknown signer key';
        this.pushPacketLog(
          decoded.packet,
          pending.path,
          'rejected',
          'unknown signer key',
        );
        this.pushMessage(this.lastQuarantine, 'warn');
      }
    }
    this.store.pruneExpired(now);
    if (this.ready) this.emit();
  }

  private async sendConvoyBeacon(force = false): Promise<void> {
    if (!this.ready) return;
    const now = Date.now();
    if (!force && now - this.lastConvoyBeacon < 1_800) return;
    this.lastConvoyBeacon = now;
    const identity = this.identity.current;
    if (!identity) return;
    const vehicle = this.latestSim.vehicles[0] ?? emptyVehicle();
    const drive = this.driveController.current;
    const beacon = {
      code: this.convoyRoom,
      at: now,
      lat: drive.active && drive.lat !== null ? drive.lat : vehicle.lat,
      lon: drive.active && drive.lon !== null ? drive.lon : vehicle.lon,
      speedMps: drive.active ? drive.speedMps : vehicle.speedMps,
      label: 'You',
    };
    const signature = await this.identity.sign(convoyBeaconPayload(beacon));
    const current = this.identity.current;
    if (!current || current.signerId !== identity.signerId) return;
    this.mesh.sendControl({
      kind: 'convoy',
      from: this.mesh.selfId,
      room: this.mesh.currentRoom,
      ...beacon,
      signerId: identity.signerId,
      signature: bytesToBase64(signature),
    });
  }

  private checkRecordingState(): void {
    if (!this.ready) return;
    this.emit();
  }

  private handleMeshStatus(status: MeshStatus): void {
    const previous = this.meshStatus;
    this.meshStatus = status;
    if (status.lastError && status.lastError !== previous.lastError) {
      this.pushMessage(status.lastError, 'warn');
    }
    this.emit();
  }

  private pushMessage(message: string, tone: RuntimeMessage['tone']): void {
    this.messageCounter++;
    this.messages.unshift({
      id: `msg-${this.messageCounter}`,
      at: Date.now(),
      message,
      tone,
    });
    if (this.messages.length > MAX_MESSAGES) this.messages.length = MAX_MESSAGES;
    if (this.ready) this.emit();
  }

  // ---------------------------------------------------------------- commands

  setBehavior(partial: Partial<BehaviorOptions>): void {
    this.behavior = { ...this.behavior, ...partial };
    this.emit();
  }

  async toggleAudio(): Promise<boolean> {
    const enabled = await this.audio.setEnabled(!this.behavior.audioEnabled);
    this.behavior = { ...this.behavior, audioEnabled: enabled };
    this.pushMessage(enabled ? 'HRTF hazard sonar armed' : 'Hazard sonar muted', enabled ? 'good' : 'info');
    this.emit();
    return enabled;
  }

  toggleMirror(): void {
    this.setBehavior({ windshieldMirror: !this.behavior.windshieldMirror });
  }

  toggleVulnerableRoadUser(): void {
    const enabled = !this.behavior.vulnerableRoadUser;
    this.sim.setVulnerableRoadUser(enabled);
    this.setBehavior({ vulnerableRoadUser: enabled });
    this.pushMessage(
      enabled ? '2-wheel shield active · earlier hazard horizon, lower advisory limit' : '2-wheel shield off',
      'info',
    );
  }

  async triggerRelayFallback(enabled = true): Promise<void> {
    this.setBehavior({ relayFallback: enabled });
    this.mesh.setRelayFallback(enabled);
    this.pushMessage(
      enabled
        ? 'CGNAT relay fallback engaged · joining WS room'
        : 'Relay fallback disengaged',
      'info',
    );
    this.emit();
  }

  async toggleGlobalP2P(enabled = !this.behavior.globalP2P): Promise<boolean> {
    if (enabled) {
      const ok = await this.mesh.enableWebRTC();
      this.setBehavior({ globalP2P: ok });
      this.pushMessage(
        ok ? 'Trystero/nostr WebRTC mesh live' : this.mesh.getStatus().lastError ?? 'WebRTC unavailable',
        ok ? 'good' : 'warn',
      );
      return ok;
    }
    await this.mesh.disableWebRTC();
    this.setBehavior({ globalP2P: false });
    this.pushMessage('Global WebRTC mesh stopped · local paths retained', 'info');
    return true;
  }

  triggerBlackIce(): void {
    if (!this.ready) return;
    this.sim.triggerBlackIce();
    this.emit();
  }

  triggerCupholderDrop(): void {
    if (!this.ready) return;
    this.sim.triggerCupholderDrop();
    this.emit();
  }

  triggerSpoof(): void {
    if (!this.ready) return;
    this.sim.triggerSpoof();
    this.emit();
  }

  triggerPotholeQuorum(): void {
    if (!this.ready) return;
    this.sim.triggerPotholeQuorum();
    this.emit();
  }

  generateConvoy(): string {
    this.convoyRoom = randomConvoyCode();
    this.mesh.prewarmRoom(`convoy-${this.convoyRoom}`);
    this.lastConvoyBeacon = 0;
    void this.sendConvoyBeacon(true);
    if (typeof location !== 'undefined') {
      try {
        history.replaceState(null, '', `#convoy=${encodeURIComponent(this.convoyRoom)}`);
      } catch {
        /* file origin */
      }
    }
    this.pushMessage(`Convoy ${this.convoyRoom} generated · QR ready`, 'good');
    this.emit();
    return this.convoyRoom;
  }

  attachHudCanvas(_canvas: HTMLCanvasElement): void {
    // The preview canvas is not the recorder source. A single dedicated offscreen
    // canvas keeps the circular WebM valid across view switches.
    this.ensureRecorderCanvas();
    this.drawRecorderCanvas();
    this.emit();
  }

  private ensureRecorderCanvas(): boolean {
    if (this.recorder.isActive) return true;
    if (!this.recorderCanvas) {
      this.recorderCanvas = document.createElement('canvas');
      this.recorderCanvas.width = 640;
      this.recorderCanvas.height = 360;
      this.recorder.attachCanvas(this.recorderCanvas);
      this.drawRecorderCanvas();
    }
    const started = this.recorder.startDashcam(this.recorderCanvas);
    if (!started && !this.dashcamWarningShown) {
      this.dashcamWarningShown = true;
      this.pushMessage(this.recorder.error ?? 'Dashcam recorder unavailable', 'warn');
    }
    return started;
  }

  private drawRecorderCanvas(): void {
    const canvas = this.recorderCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const vehicle = this.latestSim.vehicles[0] ?? emptyVehicle();
    const glosa = this.latestSim.glosa;
    const drive = this.driveController.current;
    const live = drive.active;
    const speed = live ? drive.speedMps : vehicle.speedMps;
    const width = canvas.width;
    const height = canvas.height;
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, '#07131a');
    gradient.addColorStop(1, '#04070b');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = 'rgba(0,245,155,.07)';
    for (let x = 0; x < width; x += 32) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    ctx.fillStyle = '#00F59B';
    ctx.font = '700 12px "Cascadia Code", monospace';
    ctx.fillText(live ? 'GREENWAVE // LIVE DRIVE BLACKBOX' : 'GREENWAVE // LOOP BLACKBOX', 18, 28);
    ctx.fillStyle = 'rgba(255,255,255,.45)';
    ctx.font = '500 9px "Cascadia Code", monospace';
    ctx.fillText(new Date().toISOString().replace('T', ' ').slice(0, 19), 18, 45);
    ctx.fillStyle = this.recorder.isActive ? '#FF2A55' : 'rgba(255,255,255,.3)';
    ctx.beginPath();
    ctx.arc(width - 70, 24, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.55)';
    ctx.font = '600 9px "Cascadia Code", monospace';
    ctx.fillText(this.recorder.isActive ? 'REC' : 'IDLE', width - 58, 28);
    ctx.fillStyle = 'rgba(255,255,255,.95)';
    ctx.font = '600 92px "Cascadia Code", monospace';
    ctx.fillText(String(kmh(speed)), 20, height - 50);
    ctx.fillStyle = 'rgba(255,255,255,.35)';
    ctx.font = '600 13px "Cascadia Code", monospace';
    ctx.fillText('KM/H', 24, height - 25);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255,255,255,.4)';
    ctx.font = '600 9px "Cascadia Code", monospace';
    ctx.fillText(live ? 'LIVE SENSORS' : 'GLOSA TARGET', width - 22, height - 92);
    ctx.fillStyle = live ? '#00D2FF' : '#00F59B';
    ctx.font = '600 36px "Cascadia Code", monospace';
    ctx.fillText(live ? `${drive.accuracyM?.toFixed(0) ?? '—'}m GPS` : String(kmh(glosa.targetSpeedMps)), width - 22, height - 52);
    ctx.fillStyle = live ? 'rgba(0,210,255,.65)' : 'rgba(0,245,155,.6)';
    ctx.font = '600 10px "Cascadia Code", monospace';
    ctx.fillText(
      live ? `NO SPaT · ${drive.geohash.toUpperCase()} · ${drive.motion.gForce.toFixed(2)} G` : `${glosa.message} · ${glosa.greensAhead} GREENS`,
      width - 22,
      height - 30,
    );
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(255,255,255,.55)';
    ctx.font = '600 10px "Cascadia Code", monospace';
    ctx.fillText(`MESH ${this.meshStatus.peers} PEERS · ${this.meshStatus.path.toUpperCase()} · ECDSA P-256`, 20, height - 6);
  }

  armDashcam(_canvas?: HTMLCanvasElement): boolean {
    const started = this.ensureRecorderCanvas();
    this.drawRecorderCanvas();
    this.pushMessage(
      started ? '60s circular dashcam loop armed' : this.recorder.error ?? 'Dashcam unavailable',
      started ? 'good' : 'warn',
    );
    this.emit();
    return started;
  }

  async startDrive(enableGlobalMesh = true): Promise<boolean> {
    if (this.driveController.current.active) return true;
    if (!this.ready) return false;
    this.navigation.resetSpeedLimit();
    this.sim.pause();
    const started = await this.driveController.start();
    if (!started) {
      this.mesh.switchRoom(this.demoRoom);
      this.sim.resume();
      this.pushMessage(
        this.driveController.current.error ?? 'Live Drive could not start · check location permission',
        'critical',
      );
    } else {
      this.hazards = [];
      this.lastHazardEmit.clear();
      this.syncNavigationHazards();
      const live = this.driveController.current;
      if (live.lat !== null && live.lon !== null) {
        this.navigation.updatePosition(
          { lat: live.lat, lon: live.lon },
          live.headingDeg,
          live.speedMps,
        );
      }
      if (this.navigation.snapshot.route && this.navigation.snapshot.phase === 'preview') {
        this.navigation.startNavigation();
      }
      this.sendAnnouncements(true);
      void this.sendConvoyBeacon(true);
      if (enableGlobalMesh && this.networkOnline && !this.behavior.globalP2P) {
        this.driveAutoP2P = true;
        void this.enableDriveP2P();
      }
      this.pushMessage('LIVE DRIVE · GPS + IMU mesh active · no SPaT feed', 'good');
    }
    this.emit();
    return started;
  }

  private async enableDriveP2P(): Promise<void> {
    const ok = await this.mesh.enableWebRTC();
    this.behavior = { ...this.behavior, globalP2P: ok };
    if (ok) {
      this.pushMessage('Internet mesh live · same-geohash peers can join', 'good');
    } else {
      this.driveAutoP2P = false;
      this.pushMessage(
        this.mesh.getStatus().lastError ?? 'Internet signaling unavailable · local mesh only',
        'warn',
      );
    }
    this.emit();
  }

  stopDrive(): void {
    const wasActive = this.driveController.current.active;
    const parked = this.driveController.current;
    this.driveController.stop();
    this.navigation.stopNavigation();
    if (wasActive && parked.lat !== null && parked.lon !== null) {
      this.navigation.setParked({ lat: parked.lat, lon: parked.lon });
    }
    if (this.driveAutoP2P) {
      void this.mesh.disableWebRTC();
      this.behavior = { ...this.behavior, globalP2P: false };
      this.driveAutoP2P = false;
    }
    this.mesh.switchRoom(this.demoRoom);
    this.sim.resume();
    this.sendAnnouncements(true);
    void this.sendConvoyBeacon(true);
    if (wasActive) this.pushMessage('Parked · demo corridor restored', 'info');
    this.emit();
  }

  reportDriveHazard(kind: 'pothole' | 'hydroplane' | 'debris'): boolean {
    if (!this.driveController.current.active) return false;
    if (kind === 'pothole') return this.driveController.reportPothole();
    if (kind === 'hydroplane') return this.driveController.reportHydroplane();
    return this.driveController.reportDebris();
  }

  // -------------------------------------------------------------- navigation

  async searchNav(query: string): Promise<void> {
    await this.navigation.search(query);
  }

  clearNavSearch(): void {
    this.navigation.clearSearch();
  }

  async chooseNavDestination(result: GeocodeResult): Promise<boolean> {
    return this.navigation.chooseDestination(result);
  }

  async locateForRoute(): Promise<boolean> {
    return (await this.navigation.locate()) !== null;
  }

  startNavigation(): boolean {
    const drive = this.driveController.current;
    if (drive.lat !== null && drive.lon !== null) {
      this.navigation.updatePosition(
        { lat: drive.lat, lon: drive.lon },
        drive.headingDeg,
        drive.speedMps,
      );
    }
    const started = this.navigation.startNavigation();
    this.emit();
    return started;
  }

  stopNavigation(): void {
    this.navigation.stopNavigation();
    this.emit();
  }

  clearNavigation(): void {
    this.navigation.clearDestination();
    this.emit();
  }

  selectNavRoute(index: number): void {
    this.navigation.selectRoute(index);
    this.emit();
  }

  toggleNavVoice(): void {
    this.navigation.toggleVoice();
    this.emit();
  }

  toggleNavNorthUp(): void {
    this.navigation.toggleMapNorthUp();
    this.emit();
  }

  async routeToParked(): Promise<boolean> {
    return this.navigation.routeToParked();
  }

  forgetParkedCar(): void {
    this.navigation.clearParked();
  }

  /** Merge short-lived live alerts with the 5-minute CRDT corridor cache for routing. */
  private syncNavigationHazards(): void {
    const merged = new Map<string, NavigationHazardInput>();
    for (const hazard of this.hazards) {
      merged.set(hazard.id, {
        id: hazard.id,
        type: hazard.type,
        lat: hazard.lat,
        lon: hazard.lon,
        severity: hazard.severity,
        message: hazard.message,
      });
    }
    for (const hazard of this.store.getHazards()) {
      const id = `crdt:${hazard.id}`;
      merged.set(id, {
        id,
        type: hazard.type,
        lat: hazard.lat,
        lon: hazard.lon,
        severity: hazard.severity,
        message: hazard.note,
      });
    }
    this.navigation.setHazards([...merged.values()]);
  }

  private addDriveHazard(
    kind: DriveHazardKind,
    lat: number,
    lon: number,
    severity: number,
  ): void {    const type: HazardAlert['type'] =
      kind === 'pothole'
        ? 'pothole'
        : kind === 'hydroplane'
          ? 'hydroplane'
          : kind === 'brake'
            ? 'brake'
            : 'debris';
    const label =
      kind === 'pothole'
        ? 'YOUR POTHOLE · SHARED'
        : kind === 'hydroplane'
          ? 'YOUR HYDROPLANE · SHARED'
          : kind === 'brake'
            ? 'YOUR PANIC BRAKE · SHARED'
            : 'YOUR HAZARD · SHARED';
    const signer = this.identity.current?.signerId;
    const now = Date.now();
    this.hazards.unshift({
      id: `drive:${kind}:${now}`,
      type,
      lat,
      lon,
      severity,
      signerIds: signer !== undefined ? [signer] : [],
      quorum: 1,
      confirmedAt: now,
      distanceM: 0,
      source: 'self',
      message: label,
    });
    if (this.hazards.length > MAX_HAZARDS) this.hazards.length = MAX_HAZARDS;
    if (type !== 'brake') {
      this.store.upsertHazard({
        id: `drive-${kind}-${now}`,
        type: type === 'pothole' ? 'pothole' : type === 'hydroplane' ? 'hydroplane' : 'debris',
        lat,
        lon,
        severity,
        updatedAt: now,
        expiresAt: now + 300_000,
        quorum: 1,
        signers: signer !== undefined ? [signer] : [],
        note: label,
      });
    }
    this.pushMessage(label, kind === 'brake' ? 'critical' : 'warn');
    this.syncNavigationHazards();
    this.emit();
  }

  stopDashcam(): void {
    this.recorder.stopDashcam();
    this.pushMessage('Dashcam loop stopped · telemetry buffer retained', 'info');
    this.emit();
  }

  // ------------------------------------------------------------------ camera

  isCameraSupported(): boolean {
    return this.camera.isSupported();
  }

  attachCameraPreview(video: HTMLVideoElement | null): void {
    this.camera.attachPreview(video);
  }

  async startCamera(): Promise<boolean> {
    const started = await this.camera.start({ facingMode: 'environment' });
    if (!started) {
      this.pushMessage(this.camera.state.error ?? 'Camera unavailable', 'warn');
      this.emit();
      return false;
    }
    this.pushMessage('Camera dashcam armed · 60 s local buffer · evidence stays on device', 'good');
    this.emit();
    return true;
  }

  stopCamera(): void {
    const wasActive = this.camera.state.active;
    this.camera.stop();
    if (wasActive) this.pushMessage('Camera stopped · tracks released', 'info');
    this.emit();
  }

  async switchCameraFacing(): Promise<boolean> {
    const changed = await this.camera.switchFacingMode();
    this.pushMessage(
      changed
        ? `Camera → ${this.camera.state.facingMode === 'environment' ? 'rear' : 'front'}`
        : this.camera.state.error ?? 'Camera switch failed',
      changed ? 'info' : 'warn',
    );
    this.emit();
    return changed;
  }

  /** Download the retained ~60 s camera window as a local WebM file. */
  downloadCameraClip(): boolean {
    const clip = this.camera.snapshot();
    if (!clip) {
      this.pushMessage('No camera buffer yet · arm the camera first', 'warn');
      this.emit();
      return false;
    }
    const url = URL.createObjectURL(clip);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `greenwave-camera-${Date.now()}.${cameraClipExtension(this.camera.state.mimeType)}`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 2_000);
    this.pushMessage(`Camera clip exported · ${(clip.size / 1024).toFixed(0)} KB`, 'good');
    this.emit();
    return true;
  }

  /** Freeze a camera clip without stopping the rolling buffer. */
  captureCameraEvidence(): boolean {
    const clip = this.camera.takeIncidentClip();
    if (!clip) {
      this.pushMessage('No camera buffer to freeze · arm the camera first', 'warn');
      this.emit();
      return false;
    }
    this.pushMessage('Camera evidence clip frozen locally', 'good');
    this.emit();
    return true;
  }

  captureIncident(
    kind: BlackBoxIncident['kind'],
    note: string,
    gForceOverride?: number,
    location?: { speedMps: number; lat: number; lon: number; at?: number },
  ): BlackBoxIncident {
    const vehicle = this.latestSim.vehicles[0] ?? emptyVehicle();
    this.incidentCounter++;
    const at = location?.at ?? Date.now();
    const telemetry = this.recorder.getTelemetryWindow().slice();
    const clip = this.recorder.getClipBlob();
    const cameraClip = this.camera.state.active ? this.camera.takeIncidentClip() : null;
    const incident: BlackBoxIncident = {
      id: `INC-${at.toString(36).toUpperCase()}-${this.incidentCounter}`,
      at,
      kind,
      gForce: Math.max(
        0.05,
        gForceOverride ??
          (this.driveController.current.active
            ? this.driveController.current.motion.gForce
            : this.latestSim.motion.gForce),
      ),
      speedMps: location?.speedMps ?? vehicle.speedMps,
      lat: location?.lat ?? vehicle.lat,
      lon: location?.lon ?? vehicle.lon,
      note,
      telemetrySamples: telemetry.length,
      clipAvailable: clip !== null || cameraClip !== null,
    };
    this.incidents.unshift(incident);
    if (this.incidents.length > 20) this.incidents.length = 20;
    this.incidentTelemetry.set(incident.id, telemetry);
    if (this.incidentTelemetry.size > 20) {
      const oldest = this.incidentTelemetry.keys().next().value;
      if (oldest !== undefined) this.incidentTelemetry.delete(oldest);
    }
    if (clip) {
      this.incidentClips.set(incident.id, clip);
      while (this.incidentClips.size > 3) {
        const oldest = this.incidentClips.keys().next().value;
        if (oldest === undefined) break;
        this.incidentClips.delete(oldest);
      }
      void this.recorder.archiveToOpfs(`${incident.id}.webm`, clip);
    }
    if (cameraClip) {
      this.incidentCameraClips.set(incident.id, cameraClip);
      while (this.incidentCameraClips.size > 3) {
        const oldest = this.incidentCameraClips.keys().next().value;
        if (oldest === undefined) break;
        this.incidentCameraClips.delete(oldest);
      }
      void this.recorder.archiveToOpfs(`${incident.id}-camera.webm`, cameraClip);
    }
    this.persistIncidents();
    this.pushMessage(`Incident vaulted · ${incident.id}`, 'warn');
    this.emit();
    return incident;
  }

  captureManualIncident(): BlackBoxIncident {
    const drive = this.driveController.current;
    if (drive.active && drive.lat !== null && drive.lon !== null) {
      return this.captureIncident('manual', 'Driver-triggered evidence capture · Live Drive', drive.motion.gForce, {
        speedMps: drive.speedMps,
        lat: drive.lat,
        lon: drive.lon,
      });
    }
    return this.captureIncident('manual', 'Driver-triggered evidence capture');
  }

  async exportIncidentZip(incidentId: string, includeClip = true): Promise<Blob> {
    const incident = this.incidents.find((item) => item.id === incidentId);
    if (!incident) throw new Error('Incident not found');
    const signer = this.identity.current;
    return this.recorder.exportIncidentZip(
      incident,
      {
        signerIdHex: signer ? signerIdHex(signer.signerId) : 'unknown',
        vehicleName: 'GreenWave cockpit',
        includeClip,
      },
      {
        telemetry: this.incidentTelemetry.get(incidentId) ?? [],
        clip: includeClip ? this.incidentClips.get(incidentId) ?? null : null,
        cameraClip: includeClip ? this.incidentCameraClips.get(incidentId) ?? null : null,
      },
    );
  }

  async renderVerticalClip(incidentId: string, onProgress?: (fraction: number) => void): Promise<Blob> {
    const incident = this.incidents.find((item) => item.id === incidentId);
    if (!incident) throw new Error('Incident not found');
    return this.recorder.renderVerticalClip({
      incident,
      speedMps: incident.speedMps,
      targetMps: this.latestSim.glosa.targetSpeedMps,
      gForce: incident.gForce,
      onProgress,
    });
  }

  async connectObdEmulator(): Promise<ObdSnapshot> {
    this.pushMessage('Starting synthetic ELM327 transport · strict read-only', 'info');
    this.obdSnapshot = await this.obd.connectEmulator();
    if (this.obdSnapshot.connected) {
      this.obdSnapshot = await this.obd.readSnapshot({ readDtcs: true });
      this.startObdPolling();
    }
    this.emit();
    return this.obdSnapshot;
  }

  async connectObdBluetooth(): Promise<ObdSnapshot> {
    this.pushMessage('Requesting WebBluetooth ELM327 · read-only command whitelist', 'info');
    this.obdSnapshot = await this.obd.connectBluetooth();
    if (this.obdSnapshot.connected) {
      this.obdSnapshot = await this.obd.readSnapshot({ readDtcs: true });
      this.startObdPolling();
    }
    this.emit();
    return this.obdSnapshot;
  }

  async refreshObd(readDtcs = false): Promise<ObdSnapshot> {
    if (!this.obd.isConnected) return this.obd.snapshot;
    this.obdSnapshot = await this.obd.readSnapshot({ readDtcs });
    this.emit();
    return this.obdSnapshot;
  }

  async readObdDtcs(): Promise<ObdSnapshot> {
    if (!this.obd.isConnected) return this.obd.snapshot;
    this.obdSnapshot = await this.obd.readSnapshot({ readDtcs: true });
    this.emit();
    return this.obdSnapshot;
  }

  disconnectObd(): void {
    if (this.obdPollTimer) clearInterval(this.obdPollTimer);
    this.obdPollTimer = null;
    this.obd.disconnect();
    this.obdSnapshot = emptyObd();
    this.pushMessage('OBD session closed', 'info');
    this.emit();
  }

  private startObdPolling(): void {
    if (this.obdPollTimer) clearInterval(this.obdPollTimer);
    this.obdPollTimer = setInterval(() => {
      void this.pollObd();
    }, 2_000);
  }

  private async pollObd(): Promise<void> {
    if (this.obdPollBusy || !this.obd.isConnected) return;
    this.obdPollBusy = true;
    this.obdPollCount++;
    try {
      this.obdSnapshot = await this.obd.readSnapshot({ readDtcs: this.obdPollCount % 5 === 0 });
      this.emit();
    } finally {
      this.obdPollBusy = false;
    }
  }

  get nativeBridge() {
    return getNativeBridge();
  }

  private loadIncidents(): void {
    if (this.restoredIncidents || typeof localStorage === 'undefined') return;
    this.restoredIncidents = true;
    try {
      const raw = localStorage.getItem('greenwave:incidents');
      if (!raw) return;
      const parsed = JSON.parse(raw) as BlackBoxIncident[];
      if (Array.isArray(parsed)) {
        // Metadata survives reloads, but RAM evidence does not. Never claim that a
        // restored clip/sample window is still available when it is not.
        this.incidents = parsed
          .filter((item) => item && typeof item.id === 'string' && typeof item.at === 'number')
          .slice(0, 20)
          .map((item) => ({
            ...item,
            clipAvailable: false,
            telemetrySamples: 0,
          }));
      }
    } catch {
      this.incidents = [];
    }
  }

  private persistIncidents(): void {
    try {
      localStorage.setItem('greenwave:incidents', JSON.stringify(this.incidents.slice(0, 20)));
    } catch {
      /* private mode */
    }
  }

  private attachDebug(): void {
    if (this.debugAttached || typeof window === 'undefined') return;
    this.debugAttached = true;
    (window as Window & { __greenwaveDebug?: unknown }).__greenwaveDebug = {
      version: APP_VERSION,
      getSnapshot: () => this.snapshot,
      sim: this.sim,
      mesh: this.mesh,
      glosa: this.sim.glosa,
      trust: this.trust,
      store: this.store,
      navigation: this.navigation,
      frameBytes: FRAME_BYTES,
      verifyStats: () => this.trust.getStats(),
      keys: () => this.keys.size,
      pending: () => this.pendingFrames.length,
      triggerBlackIce: () => this.triggerBlackIce(),
      triggerCupholderDrop: () => this.triggerCupholderDrop(),
      triggerSpoof: () => this.triggerSpoof(),
      triggerPotholeQuorum: () => this.triggerPotholeQuorum(),
      startDrive: () => this.startDrive(),
      stopDrive: () => this.stopDrive(),
      reportDriveHazard: (kind: 'pothole' | 'hydroplane' | 'debris') =>
        this.reportDriveHazard(kind),
      admission: {
        makeAnnouncement: async (label = 'debug-admission') => {
          const manager = new IdentityManager({ powBits: 13, label });
          await manager.init();
          const announcement = await manager.signedAnnouncement(label);
          manager.dispose();
          return announcement;
        },
        admit: (announcement: PeerAnnouncement, source: string) =>
          this.registerAnnouncement(announcement, true, false, source),
        keyCount: () => this.keys.size,
      },
      // Read-only math probes keep the E2E suite honest.
      encodeGeohash,
      haversineM,
      packetType: (packet: V2VPacket) => packet.type,
      b64: base64ToBytes,
    };
  }

  /** Test/cleanup hook; not used by the UI. */
  dispose(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.emitTimer = null;
    if (this.obdPollTimer) clearInterval(this.obdPollTimer);
    this.obdPollTimer = null;
    this.driveController.dispose();
    this.navigation.dispose();
    this.sim.stop();
    this.mesh.stop();
    this.store.close();
    this.audio.dispose();
    this.recorder.stopDashcam();
    this.camera.stop();
    this.identity.dispose();
    this.listeners.clear();
  }
}

let runtime: GreenWaveRuntime | null = null;

export function getRuntime(): GreenWaveRuntime {
  runtime ??= new GreenWaveRuntime();
  return runtime;
}
