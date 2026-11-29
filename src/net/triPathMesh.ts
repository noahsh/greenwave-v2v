/**
 * Tri-path mesh adapter. Every path carries the exact same signed 128-byte frames:
 *  A) BroadcastChannel for same-origin tabs (zero infrastructure)
 *  B) Trystero/nostr WebRTC for internet peers (enabled on demand)
 *  C) RFC6455 geohash relay for symmetric CGNAT fallback
 *  D) Native BLE ingress via acceptExternalFrame (capability-gated)
 * The mesh never interprets trust; it only moves opaque frames and control messages.
 */
import type { MeshPath, MeshStatus, PacketType } from '../core/types';
import { base64ToBytes, bytesToBase64 } from '../core/cryptoIdentity';
import type { PeerAnnouncement } from '../core/types';

export type MeshControl =
  | { kind: 'hello'; from: string; room: string; at: number; label?: string }
  | {
      kind: 'announce';
      from: string;
      room: string;
      at: number;
      announcement: PeerAnnouncement;
      label?: string;
    }
  | { kind: 'ping'; from: string; room: string; at: number; id: string; t0: number }
  | { kind: 'pong'; from: string; room: string; at: number; id: string; t0: number }
  | {
      kind: 'yjs';
      from: string;
      room: string;
      at: number;
      update: string;
      signerId: number;
      signature: string;
    }
  | {
      kind: 'convoy';
      from: string;
      room: string;
      at: number;
      code: string;
      lat: number;
      lon: number;
      speedMps: number;
      label: string;
      signerId: number;
      signature: string;
    }
  | { kind: 'bye'; from: string; room: string; at: number };

interface MeshConfig {
  room: string;
  selfId: string;
  appId?: string;
  relayUrl?: string;
  onFrame: (bytes: Uint8Array, path: MeshPath, fromPeer: string) => void;
  onControl: (message: MeshControl, path: MeshPath, fromPeer: string) => void;
  onStatus: (status: MeshStatus) => void;
  onPeerPresence?: (peerId: string, present: boolean, path: MeshPath) => void;
}

interface PeerRecord {
  id: string;
  lastSeen: number;
  path: MeshPath;
}

type TrysteroRoom = {
  makeAction: <T>(namespace: string) => [
    (data: T) => Promise<unknown[]>,
    (callback: (data: T, peerId: string) => void) => void,
  ];
  onPeerJoin: (fn: (peerId: string) => void) => void;
  onPeerLeave: (fn: (peerId: string) => void) => void;
  getPeers: () => Record<string, unknown>;
  leave: () => Promise<void>;
};

const now = (): number => Date.now();
const BC_PREFIX = 'greenwave:v2v:frame:';

function fnv1a(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export class TriPathMesh {
  readonly selfId: string;
  readonly appId: string;
  private room: string;
  private config: MeshConfig;
  private primaryChannel: BroadcastChannel | null = null;
  private prewarmChannels = new Map<string, BroadcastChannel>();
  private graceRooms = new Map<string, ReturnType<typeof setTimeout>>();
  private graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private peers = new Map<string, PeerRecord>();
  private latencies: number[] = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  private relayUrl: string;
  private relayWs: WebSocket | null = null;
  private relayWanted = false;
  private relayReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private relayBackoff = 1_000;
  private lastError: string | null = null;

  private trystero: TrysteroRoom | null = null;
  private trysteroSendFrame: ((data: ArrayBuffer) => Promise<unknown[]>) | null = null;
  private trysteroSendControl: ((data: string) => Promise<unknown[]>) | null = null;
  private trysteroState: MeshStatus['webrtcState'] = 'off';
  private trysteroPeers = new Set<string>();
  private webrtcWanted = false;

  private framesIn = 0;
  private framesOut = 0;
  private sentHashes = new Map<number, number>();
  private receivedHashes = new Map<number, number>();
  private statusSink: (status: MeshStatus) => void;

  constructor(config: MeshConfig) {
    this.config = config;
    this.selfId = config.selfId;
    this.appId = config.appId ?? 'greenwave-v2v-v1';
    this.room = config.room;
    this.relayUrl =
      config.relayUrl ??
      import.meta.env.VITE_RELAY_URL ??
      (typeof location !== 'undefined'
        ? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:8787`
        : 'ws://localhost:8787');
    this.statusSink = config.onStatus;
  }

  get currentRoom(): string {
    return this.room;
  }

  start(): void {
    if (this.disposed) return;
    this.openPrimaryChannel();
    this.heartbeatTimer = setInterval(() => {
      this.sendControl({
        kind: 'hello',
        from: this.selfId,
        room: this.room,
        at: now(),
        label: 'mesh',
      });
      this.sendPing();
      this.prunePeers();
      this.emitStatus();
    }, 3_000);
    this.pruneTimer = setInterval(() => this.prunePeers(), 5_000);
    this.sendControl({
      kind: 'hello',
      from: this.selfId,
      room: this.room,
      at: now(),
      label: 'mesh',
    });
    this.emitStatus();
  }

  private channelName(room: string): string {
    return `${BC_PREFIX}${this.appId}:${room}`;
  }

  private roomTag(room: string): number {
    return fnv1a(new TextEncoder().encode(room));
  }

  private isAcceptedRoom(room: string): boolean {
    return room === this.room || this.prewarmChannels.has(room) || this.graceRooms.has(room);
  }

  private roomForTag(tag: number): string | null {
    for (const room of [this.room, ...this.graceRooms.keys(), ...this.prewarmChannels.keys()]) {
      if (this.roomTag(room) === tag) return room;
    }
    return null;
  }

  private wrapRelayFrame(bytes: Uint8Array): Uint8Array {
    const wrapped = new Uint8Array(4 + bytes.length);
    new DataView(wrapped.buffer).setUint32(0, this.roomTag(this.room), true);
    wrapped.set(bytes, 4);
    return wrapped;
  }

  private handleRelayBinary(buffer: ArrayBuffer): void {
    if (buffer.byteLength <= 4) return;
    const tag = new DataView(buffer).getUint32(0, true);
    const room = this.roomForTag(tag);
    if (!room) return;
    this.deliverFrame(new Uint8Array(buffer, 4), 'relay', 'relay-peer', room);
  }

  private openPrimaryChannel(): void {
    try {
      this.primaryChannel?.close();
      const channel = new BroadcastChannel(this.channelName(this.room));
      channel.onmessage = (event: MessageEvent) => this.handleBroadcast(event.data, this.room);
      this.primaryChannel = channel;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'BroadcastChannel unavailable';
    }
  }

  private handleBroadcast(data: unknown, room: string): void {
    if (data instanceof ArrayBuffer) {
      this.deliverFrame(new Uint8Array(data), 'broadcast', 'bc-peer', room);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.deliverFrame(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), 'broadcast', 'bc-peer', room);
      return;
    }
    if (typeof data === 'string') {
      this.handleControlText(data, 'broadcast', 'bc-peer');
    }
  }

  private handleControlText(text: string, path: MeshPath, peerId: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const message = parsed as MeshControl;
    if (!('kind' in message) || typeof message.from !== 'string') return;
    if (message.from === this.selfId) return;
    // Relay control must stay in the active/grace room. BroadcastChannel pre-warm
    // channels intentionally carry cross-room announcements and convoy beacons.
    if (
      path === 'relay' &&
      typeof message.room === 'string' &&
      !this.isAcceptedRoom(message.room)
    ) {
      return;
    }
    this.touchPeer(message.from, path);
    if (message.kind === 'ping') {
      this.sendControl({
        kind: 'pong',
        from: this.selfId,
        room: this.room,
        at: now(),
        id: message.id,
        t0: message.t0,
      });
    } else if (message.kind === 'pong') {
      const rtt = Math.max(0, now() - message.t0);
      this.latencies.push(rtt);
      if (this.latencies.length > 10) this.latencies.shift();
      this.emitStatus();
    } else if (message.kind === 'bye') {
      this.peers.delete(message.from);
      this.config.onPeerPresence?.(message.from, false, path);
      this.emitStatus();
    }
    this.config.onControl(message, path, peerId);
  }

  private sendPing(): void {
    this.sendControl({
      kind: 'ping',
      from: this.selfId,
      room: this.room,
      at: now(),
      id: `${this.selfId}-${Math.random().toString(36).slice(2, 8)}`,
      t0: now(),
    });
  }

  private touchPeer(id: string, path: MeshPath): void {
    if (id === this.selfId) return;
    const existed = this.peers.has(id);
    this.peers.set(id, { id, lastSeen: now(), path });
    if (!existed) this.config.onPeerPresence?.(id, true, path);
  }

  private prunePeers(): void {
    const cutoff = now() - 9_000;
    let changed = false;
    for (const [id, peer] of this.peers) {
      if (this.trysteroPeers.has(id)) continue;
      if (peer.lastSeen < cutoff) {
        this.peers.delete(id);
        this.config.onPeerPresence?.(id, false, peer.path);
        changed = true;
      }
    }
    if (changed) this.emitStatus();
  }

  /** Pre-open BroadcastChannel for an ahead geohash cell (15 s handover warm-up). */
  prewarmRoom(room: string): void {
    if (room === this.room || this.prewarmChannels.has(room) || this.disposed) return;
    if (this.prewarmChannels.size >= 4) {
      const oldest = this.prewarmChannels.keys().next().value;
      if (oldest !== undefined && oldest !== room) {
        this.prewarmChannels.get(oldest)?.close();
        this.prewarmChannels.delete(oldest);
        const timer = this.graceTimers.get(oldest);
        if (timer) {
          clearTimeout(timer);
          this.graceTimers.delete(oldest);
        }
      }
    }
    try {
      const channel = new BroadcastChannel(this.channelName(room));
      channel.onmessage = (event: MessageEvent) => this.handleBroadcast(event.data, room);
      this.prewarmChannels.set(room, channel);
      const timer = setTimeout(() => {
        this.sendControl(
          { kind: 'hello', from: this.selfId, room, at: now(), label: 'prewarm' },
          'all',
        );
      }, 20);
      this.graceTimers.set(room, timer);
    } catch {
      this.lastError = 'BroadcastChannel prewarm unavailable';
    }
  }

  /** Enter the new geohash room, keeping old relay frames briefly within a grace set. */
  switchRoom(room: string): void {
    if (room === this.room || this.disposed) return;
    const old = this.primaryChannel;
    const oldRoom = this.room;
    this.room = room;
    const prewarmed = this.prewarmChannels.get(room);
    if (prewarmed) {
      prewarmed.onmessage = (event: MessageEvent) => this.handleBroadcast(event.data, room);
      this.primaryChannel = prewarmed;
      this.prewarmChannels.delete(room);
    } else {
      this.openPrimaryChannel();
    }
    if (old && old !== this.primaryChannel) {
      setTimeout(() => {
        try {
          old.close();
        } catch {
          /* already closed */
        }
      }, 2_500);
    }
    if (oldRoom !== room) {
      const existing = this.graceRooms.get(oldRoom);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        this.graceRooms.delete(oldRoom);
      }, 2_500);
      this.graceRooms.set(oldRoom, timer);
    }
    this.sendRelayJoin();
    this.peers.clear();
    this.sendControl(
      { kind: 'hello', from: this.selfId, room, at: now(), label: 'room-handover' },
      'all',
    );
    if (this.webrtcWanted) void this.restartWebRTC();
    this.emitStatus();
  }

  private rememberSent(hash: number): void {
    const stamp = now();
    this.sentHashes.set(hash, stamp);
    for (const [key, at] of this.sentHashes) {
      if (stamp - at > 3_000) this.sentHashes.delete(key);
    }
    if (this.sentHashes.size > 512) {
      const oldest = this.sentHashes.keys().next().value;
      if (oldest !== undefined) this.sentHashes.delete(oldest);
    }
  }

  private isDuplicate(bytes: Uint8Array): boolean {
    const hash = fnv1a(bytes);
    if (this.sentHashes.has(hash)) return true;
    const stamp = now();
    for (const [key, at] of this.receivedHashes) {
      if (stamp - at > 2_000) this.receivedHashes.delete(key);
    }
    if (this.receivedHashes.has(hash)) return true;
    this.receivedHashes.set(hash, stamp);
    if (this.receivedHashes.size > 1024) {
      const oldest = this.receivedHashes.keys().next().value;
      if (oldest !== undefined) this.receivedHashes.delete(oldest);
    }
    return false;
  }

  private deliverFrame(bytes: Uint8Array, path: MeshPath, peerId: string, room: string): void {
    // Accept current, pre-warmed and recently handed-over rooms; reject stale rooms.
    if (room !== this.room && !this.prewarmChannels.has(room) && !this.graceRooms.has(room)) {
      return;
    }
    if (bytes.length < 32 || this.isDuplicate(bytes)) return;
    this.framesIn++;
    this.config.onFrame(bytes, path, peerId);
  }

  /** Accept a frame from a native BLE peripheral bridge. */
  acceptExternalFrame(bytes: Uint8Array): void {
    this.deliverFrame(bytes, 'ble', 'ble-peer', this.room);
  }

  async broadcastFrame(bytes: Uint8Array): Promise<void> {
    const hash = fnv1a(bytes);
    this.rememberSent(hash);
    this.framesOut++;
    this.primaryChannel?.postMessage(bytes.slice().buffer);
    if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN) {
      try {
        this.relayWs.send(this.wrapRelayFrame(bytes));
      } catch {
        this.lastError = 'relay send failed';
      }
    }
    if (this.trysteroSendFrame) {
      try {
        await this.trysteroSendFrame(bytes.slice().buffer);
      } catch {
        // Mesh degrades to the remaining paths; no retry storm.
      }
    }
  }

  sendControl(control: MeshControl, scope: 'current' | 'all' = 'all'): void {
    const json = JSON.stringify(control);
    const channels =
      scope === 'all'
        ? [this.primaryChannel, ...this.prewarmChannels.values()]
        : [this.primaryChannel];
    for (const channel of channels) {
      try {
        channel?.postMessage(json);
      } catch {
        /* channel closed */
      }
    }
    if (this.relayWs && this.relayWs.readyState === WebSocket.OPEN) {
      try {
        this.relayWs.send(json);
      } catch {
        /* relay lost */
      }
    }
    if (this.trysteroSendControl) {
      try {
        void this.trysteroSendControl(json);
      } catch {
        /* no peers */
      }
    }
  }

  // ------------------------------------------------------------------ relay

  setRelayFallback(enabled: boolean): void {
    this.relayWanted = enabled;
    if (enabled) {
      this.connectRelay();
    } else {
      this.closeRelay();
    }
    this.emitStatus();
  }

  private connectRelay(): void {
    if (this.disposed || !this.relayWanted) return;
    if (this.relayWs && (this.relayWs.readyState === WebSocket.OPEN || this.relayWs.readyState === WebSocket.CONNECTING)) {
      return;
    }    this.lastError = null;
    try {
      const socket = new WebSocket(this.relayUrl);
      socket.binaryType = 'arraybuffer';
      this.relayWs = socket;
      socket.onopen = () => {
        this.relayBackoff = 1_000;
        this.sendRelayJoin();
        this.sendControl(
          { kind: 'hello', from: this.selfId, room: this.room, at: now(), label: 'relay' },
          'all',
        );
        this.emitStatus();
      };
      socket.onmessage = (event: MessageEvent) => {
        const data = event.data;
        if (typeof data === 'string') {
          if (data.startsWith('{')) this.handleControlText(data, 'relay', 'relay-peer');
          return;
        }
        if (data instanceof ArrayBuffer) {
          this.handleRelayBinary(data);
        } else if (data instanceof Blob) {
          void data.arrayBuffer().then((buffer) => this.handleRelayBinary(buffer));
        }
      };
      socket.onerror = () => {
        this.lastError = `relay unreachable at ${this.relayUrl}`;
        this.emitStatus();
      };
      socket.onclose = () => {
        if (this.relayWs === socket) this.relayWs = null;
        this.emitStatus();
        if (this.relayWanted && !this.disposed) {
          this.relayReconnectTimer = setTimeout(() => this.connectRelay(), this.relayBackoff);
          this.relayBackoff = Math.min(15_000, this.relayBackoff * 2);
        }
      };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'relay unavailable';
      this.emitStatus();
    }
  }

  private closeRelay(): void {
    this.relayWanted = false;
    if (this.relayReconnectTimer) clearTimeout(this.relayReconnectTimer);
    this.relayReconnectTimer = null;
    this.relayBackoff = 1_000;
    const socket = this.relayWs;
    this.relayWs = null;
    try {
      socket?.close();
    } catch {
      /* already closed */
    }
    this.emitStatus();
  }

  private sendRelayJoin(): void {
    if (!this.relayWs || this.relayWs.readyState !== WebSocket.OPEN) return;
    try {
      this.relayWs.send(
        JSON.stringify({ op: 'join', room: this.room, peer: this.selfId, app: this.appId }),
      );
    } catch {
      /* relay lost; reconnect loop handles it */
    }
  }

  // ----------------------------------------------------------------- WebRTC

  async enableWebRTC(): Promise<boolean> {
    this.webrtcWanted = true;
    if (this.trystero) return true;
    this.trysteroState = 'connecting';
    this.emitStatus();
    try {
      const { joinRoom } = await import('trystero/nostr');
      const room = joinRoom(
        {
          appId: this.appId,
          relayUrls: [
            'wss://relay.damus.io',
            'wss://nos.lol',
            'wss://relay.primal.net',
          ],
        },
        `${this.room}`,
      ) as unknown as TrysteroRoom;
      this.trystero = room;
      const [sendFrame, receiveFrame] = room.makeAction<ArrayBuffer>('frame');
      this.trysteroSendFrame = sendFrame;
      const [sendControl, receiveControl] = room.makeAction<string>('control');
      this.trysteroSendControl = sendControl;
      receiveFrame((data, peerId) => {
        const bytes =
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data as ArrayBufferLike);
        this.touchPeer(peerId, 'webrtc');
        this.deliverFrame(bytes, 'webrtc', peerId, this.room);
      });
      receiveControl((data, peerId) => {
        this.handleControlText(data, 'webrtc', peerId);
      });
      room.onPeerJoin((peerId) => {
        this.trysteroPeers.add(peerId);
        this.touchPeer(peerId, 'webrtc');
        this.sendControl(
          { kind: 'hello', from: this.selfId, room: this.room, at: now(), label: 'webrtc' },
          'all',
        );
        this.emitStatus();
      });
      room.onPeerLeave((peerId) => {
        this.trysteroPeers.delete(peerId);
        this.peers.delete(peerId);
        this.config.onPeerPresence?.(peerId, false, 'webrtc');
        this.emitStatus();
      });
      this.trysteroState = 'live';
      this.emitStatus();
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'WebRTC signaling unavailable';
      this.trysteroState = 'unavailable';
      this.emitStatus();
      return false;
    }
  }

  async disableWebRTC(): Promise<void> {
    this.webrtcWanted = false;
    const room = this.trystero;
    this.trystero = null;
    this.trysteroSendFrame = null;
    this.trysteroSendControl = null;
    this.trysteroPeers.clear();
    this.trysteroState = 'off';
    if (room) {
      try {
        await room.leave();
      } catch {
        /* already left */
      }
    }
    this.emitStatus();
  }

  private async restartWebRTC(): Promise<void> {
    await this.disableWebRTC();
    await this.enableWebRTC();
  }

  getStatus(): MeshStatus {
    const relayActive = this.relayWs?.readyState === WebSocket.OPEN;
    const primaryPath: MeshPath = relayActive
      ? 'relay'
      : this.trysteroState === 'live'
        ? 'webrtc'
        : 'broadcast';
    return {
      path: primaryPath,
      primaryPath,
      peers: this.peers.size,
      latencyMs: median(this.latencies),
      room: this.room,
      relayActive,
      webrtcState: this.trysteroState,
      broadcastState: this.primaryChannel ? 'listening' : 'off',
      framesIn: this.framesIn,
      framesOut: this.framesOut,
      lastError: this.lastError,
    };
  }

  emitStatus(): void {
    this.statusSink(this.getStatus());
  }

  stop(): void {
    this.disposed = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.relayReconnectTimer) clearTimeout(this.relayReconnectTimer);
    for (const timer of this.graceTimers.values()) clearTimeout(timer);
    this.graceTimers.clear();
    for (const timer of this.graceRooms.values()) clearTimeout(timer);
    this.graceRooms.clear();
    try {
      this.sendControl(
        { kind: 'bye', from: this.selfId, room: this.room, at: now() },
        'all',
      );
    } catch {
      /* best effort */
    }
    this.primaryChannel?.close();
    this.primaryChannel = null;
    for (const channel of this.prewarmChannels.values()) channel.close();
    this.prewarmChannels.clear();
    this.closeRelay();
    void this.disableWebRTC();
    this.peers.clear();
  }
}

/** Build a stable per-tab id for BroadcastChannel presence. */
export function createMeshClientId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `gw-${bytesToBase64(bytes).replace(/[+/=]/g, '').slice(0, 10)}`;
}

/** Decode a Yjs update transported in a control message. */
export function decodeYjsMessage(message: MeshControl): Uint8Array | null {
  if (message.kind !== 'yjs') return null;
  try {
    return base64ToBytes(message.update);
  } catch {
    return null;
  }
}

export const MESH_PACKET_TYPES: PacketType[] = [
  'heartbeat',
  'brake',
  'hazard',
  'pothole',
  'hydroplane',
  'convoy',
  'glosa',
  'spat',
  'ack',
];
