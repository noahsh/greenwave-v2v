/**
 * 128-byte V2V frame codec: 64-byte payload + 64-byte raw ECDSA P-256 signature.
 * All multibyte payload fields are little-endian DataView accesses; signatures are opaque r‖s.
 */
import { bits30ToGeohash, encodeGeohash, geohashToBits30 } from './geohash';
import {
  DEFAULT_POW_BITS,
  signerIdFromRawKey,
  base64ToBytes,
  verifyAnnouncement,
  verifyPayloadSignature,
  type EphemeralIdentity,
} from './cryptoIdentity';
import type { PacketType, PeerAnnouncement, V2VPacket } from './types';
import { PACKET_CODE_TYPE, PACKET_TYPE_CODE } from './types';

export const PAYLOAD_BYTES = 64;
export const SIGNATURE_BYTES = 64;
export const FRAME_BYTES = PAYLOAD_BYTES + SIGNATURE_BYTES;
export const PACKET_MAGIC = 0x4757;
export const PACKET_VERSION = 1;
export const PAST_WINDOW_MS = 8_000;
export const FUTURE_WINDOW_MS = 2_000;
export const TIMESTAMP_WINDOW_MS = PAST_WINDOW_MS;

export const FLAG_EMERGENCY = 1 << 0;
export const FLAG_RELAYED = 1 << 1;
export const FLAG_BLE = 1 << 2;
export const FLAG_SIMULATED = 1 << 3;

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32/IEEE over a byte window. */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0xffff_ffff;
  for (let i = start; i < end; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffff_ffff) >>> 0;
}

const clampInt = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Math.round(value)));

/** Build a packet with safe defaults; callers override only what they observe. */
export function makePacket(partial: Partial<V2VPacket>): V2VPacket {
  return {
    version: PACKET_VERSION,
    type: 'heartbeat',
    flags: 0,
    severity: 0,
    seq: 0,
    timestampMs: Date.now(),
    lat: 0,
    lon: 0,
    speedMps: 0,
    headingDeg: 0,
    accelXMg: 0,
    accelYMg: 0,
    accelZMg: 0,
    yawRateDps: 0,
    brakePct: 0,
    confidencePct: 100,
    quorum: 0,
    geohash30: 0,
    targetSpeedMps: 0,
    ttlMs: 5_000,
    powNonce: 0,
    keyEpoch: 0,
    signerId: 0,
    ...partial,
  };
}

/** Write the 64-byte payload (including CRC at byte 60) into a target buffer. */
export function encodePayloadInto(packet: V2VPacket, target: Uint8Array, offset = 0): number {
  if (valueOutOfRange(packet)) throw new Error('Packet value outside binary range');
  const view = new DataView(target.buffer, target.byteOffset + offset, PAYLOAD_BYTES);
  const geohash30 =
    packet.geohash30 !== 0
      ? packet.geohash30
      : geohashToBits30(encodeGeohash(packet.lat, packet.lon, 6));
  view.setUint16(0, PACKET_MAGIC, true);
  view.setUint8(2, PACKET_VERSION);
  view.setUint8(3, PACKET_TYPE_CODE[packet.type] ?? 1);
  view.setUint8(4, packet.flags & 0xff);
  view.setUint8(5, clampInt(packet.severity, 0, 100));
  view.setUint16(6, packet.seq & 0xffff, true);
  view.setFloat64(8, packet.timestampMs, true);
  view.setInt32(16, Math.round(packet.lat * 1e7), true);
  view.setInt32(20, Math.round(packet.lon * 1e7), true);
  view.setUint16(24, clampInt(packet.speedMps * 100, 0, 65535), true);
  view.setUint16(26, clampInt(packet.headingDeg * 100, 0, 35999), true);
  view.setInt16(28, clampInt(packet.accelXMg, -32768, 32767), true);
  view.setInt16(30, clampInt(packet.accelYMg, -32768, 32767), true);
  view.setInt16(32, clampInt(packet.accelZMg, -32768, 32767), true);
  view.setInt16(34, clampInt(packet.yawRateDps * 100, -32768, 32767), true);
  view.setUint8(36, clampInt(packet.brakePct, 0, 100));
  view.setUint8(37, clampInt(packet.confidencePct, 0, 100));
  view.setUint8(38, clampInt(packet.quorum, 0, 255));
  view.setUint8(39, 0);
  view.setUint32(40, geohash30 >>> 0, true);
  view.setUint16(44, clampInt(packet.targetSpeedMps * 100, 0, 65535), true);
  view.setUint16(46, clampInt(packet.ttlMs, 0, 65535), true);
  view.setUint32(48, packet.powNonce >>> 0, true);
  view.setUint32(52, packet.keyEpoch >>> 0, true);
  view.setUint32(56, packet.signerId >>> 0, true);
  view.setUint32(
    60,
    crc32(target.subarray(offset, offset + PAYLOAD_BYTES), 0, 60),
    true,
  );
  return offset + PAYLOAD_BYTES;
}

function valueOutOfRange(packet: V2VPacket): boolean {
  return !Number.isFinite(packet.lat + packet.lon + packet.timestampMs + packet.speedMps);
}

/** Encode payload into a fresh 64-byte array. */
export function encodePayload(packet: V2VPacket): Uint8Array {
  const out = new Uint8Array(PAYLOAD_BYTES);
  encodePayloadInto(packet, out);
  return out;
}

export interface DecodeResult {
  ok: boolean;
  packet?: V2VPacket;
  reason: string;
}

/** Decode and CRC-validate a payload window. Never throws on hostile bytes. */
export function decodePayload(bytes: Uint8Array, offset = 0): DecodeResult {
  if (bytes.length < offset + PAYLOAD_BYTES) return { ok: false, reason: 'short payload' };
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, PAYLOAD_BYTES);
  if (view.getUint16(0, true) !== PACKET_MAGIC) return { ok: false, reason: 'bad magic' };
  if (view.getUint8(2) !== PACKET_VERSION) return { ok: false, reason: 'unsupported version' };
  const storedCrc = view.getUint32(60, true);
  if (crc32(bytes, offset, offset + 60) !== storedCrc) return { ok: false, reason: 'crc mismatch' };
  const code = view.getUint8(3);
  const type = PACKET_CODE_TYPE[code];
  if (!type) return { ok: false, reason: 'unknown packet type' };
  const packet: V2VPacket = {
    version: view.getUint8(2),
    type,
    flags: view.getUint8(4),
    severity: view.getUint8(5),
    seq: view.getUint16(6, true),
    timestampMs: view.getFloat64(8, true),
    lat: view.getInt32(16, true) / 1e7,
    lon: view.getInt32(20, true) / 1e7,
    speedMps: view.getUint16(24, true) / 100,
    headingDeg: view.getUint16(26, true) / 100,
    accelXMg: view.getInt16(28, true),
    accelYMg: view.getInt16(30, true),
    accelZMg: view.getInt16(32, true),
    yawRateDps: view.getInt16(34, true) / 100,
    brakePct: view.getUint8(36),
    confidencePct: view.getUint8(37),
    quorum: view.getUint8(38),
    geohash30: view.getUint32(40, true),
    targetSpeedMps: view.getUint16(44, true) / 100,
    ttlMs: view.getUint16(46, true),
    powNonce: view.getUint32(48, true),
    keyEpoch: view.getUint32(52, true),
    signerId: view.getUint32(56, true),
  };
  return { ok: true, packet, reason: 'ok' };
}

/** Decode a full 128-byte frame without verifying cryptography. */
export function splitFrame(frame: Uint8Array): {
  payload: Uint8Array;
  signature: Uint8Array;
  decoded: DecodeResult;
} {
  const buf = frame.length === FRAME_BYTES ? frame : frame.subarray(0, FRAME_BYTES);
  const payload = buf.subarray(0, PAYLOAD_BYTES);
  const signature = buf.subarray(PAYLOAD_BYTES, FRAME_BYTES);
  return { payload, signature, decoded: decodePayload(payload) };
}

export interface SignedFrame {
  frame: Uint8Array;
  packet: V2VPacket;
}

/**
 * Fill signer fields, encode the payload, sign it and assemble the 128-byte frame.
 * `seq` should be advanced by the caller for replay protection.
 */
export async function signPacket(
  packet: V2VPacket,
  identityManager: { current: EphemeralIdentity | null; init(): Promise<EphemeralIdentity>; sign(bytes: Uint8Array): Promise<Uint8Array> },
): Promise<SignedFrame> {
  const identity = identityManager.current ?? (await identityManager.init());
  const signedPacket: V2VPacket = {
    ...packet,
    signerId: identity.signerId,
    keyEpoch: identity.keyEpoch,
    powNonce: identity.powNonce,
    timestampMs: packet.timestampMs || Date.now(),
    geohash30:
      packet.geohash30 || geohashToBits30(encodeGeohash(packet.lat, packet.lon, 6)),
  };
  const frame = new Uint8Array(FRAME_BYTES);
  encodePayloadInto(signedPacket, frame, 0);
  frame.set(await identityManager.sign(frame.subarray(0, PAYLOAD_BYTES)), PAYLOAD_BYTES);
  return { frame, packet: signedPacket };
}

export interface FrameVerification {
  ok: boolean;
  packet: V2VPacket | null;
  reason: string;
  signatureValid: boolean;
  announcementValid: boolean;
  stale: boolean;
}

/**
 * Verify structure, peer key announcement, Hashcash, ECDSA signature, then freshness.
 * Freshness is intentionally checked only after authentication: an unauthenticated
 * frame can claim any signerId and must never be able to mutate that signer's trust.
 * Replay detection is owned by KinematicTrustEngine.
 */
export async function verifyFrame(
  frame: Uint8Array,
  resolveAnnouncement: (signerId: number) => PeerAnnouncement | undefined,
  now = Date.now(),
): Promise<FrameVerification> {
  const base: FrameVerification = {
    ok: false,
    packet: null,
    reason: '',
    signatureValid: false,
    announcementValid: false,
    stale: false,
  };
  if (frame.length !== FRAME_BYTES) return { ...base, reason: 'frame size != 128' };
  const { payload, signature, decoded } = splitFrame(frame);
  if (!decoded.ok || !decoded.packet) return { ...base, reason: decoded.reason };
  const packet = decoded.packet;
  const announcement = resolveAnnouncement(packet.signerId);
  if (!announcement) return { ...base, packet, reason: 'unknown signer key' };
  if (announcement.signerId !== packet.signerId) {
    return { ...base, packet, reason: 'signer/key mismatch' };
  }
  if (announcement.keyEpoch !== packet.keyEpoch) {
    return { ...base, packet, reason: 'epoch/key mismatch' };
  }
  if (!(await verifyAnnouncement(announcement))) {
    return { ...base, packet, reason: 'invalid peer announcement / proof-of-work' };
  }
  const raw = base64ToBytes(announcement.publicKey);
  if (signerIdFromRawKey(raw) !== announcement.signerId) {
    return { ...base, packet, reason: 'public key digest mismatch' };
  }
  const signatureValid = await verifyPayloadSignature(announcement.publicKey, payload, signature);
  if (!signatureValid) {
    return { ...base, packet, reason: 'ECDSA verification failed' };
  }
  const age = now - packet.timestampMs;
  if (!Number.isFinite(age) || age > PAST_WINDOW_MS || age < -FUTURE_WINDOW_MS) {
    return {
      ...base,
      packet,
      reason: age > 0 ? `stale frame (${Math.round(age)} ms)` : `future-dated frame (${Math.round(-age)} ms)`,
      signatureValid: true,
      announcementValid: true,
      stale: true,
    };
  }
  return {
    ok: true,
    packet,
    reason: 'verified',
    signatureValid: true,
    announcementValid: true,
    stale: false,
  };
}

/** Describe the packed geohash-6 cell of a packet. */
export function packetGeohash(packet: V2VPacket): string {
  return bits30ToGeohash(packet.geohash30);
}

/** Human-friendly label for UI and logs. */
export function describePacketType(type: PacketType): string {
  switch (type) {
    case 'brake':
      return 'PANIC BRAKE';
    case 'hydroplane':
      return 'HYDROPLANE';
    case 'pothole':
      return 'POTHOLE';
    case 'hazard':
      return 'HAZARD';
    case 'convoy':
      return 'CONVOY';
    case 'glosa':
      return 'GLOSA';
    case 'spat':
      return 'SPaT';
    case 'ack':
      return 'ACK';
    default:
      return 'HEARTBEAT';
  }
}

export const DEFAULT_PACKET_POW_BITS = DEFAULT_POW_BITS;
