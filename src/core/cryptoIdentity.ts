/**
 * Ephemeral ECDSA P-256 identity with per-epoch Hashcash proof-of-work.
 * Keys rotate every 10 minutes; packets are authenticated with raw r‖s signatures.
 */
import { countLeadingZeroBits, sha256 } from './sha256';
import type { PeerAnnouncement } from './types';

export const SIGNER_KEY_BYTES = 65;
export const SIGNATURE_BYTES = 64;
export const DEFAULT_ROTATE_MS = 10 * 60 * 1000;
export const DEFAULT_POW_BITS = 13;

export interface EphemeralIdentity {
  signerId: number;
  signerIdHex: string;
  publicKeyRaw: Uint8Array;
  publicKeyBase64: string;
  privateKey: CryptoKey;
  keyEpoch: number;
  powNonce: number;
  powBits: number;
  createdAt: number;
  expiresAt: number;
}

const importCache = new Map<string, CryptoKey>();
const powCache = new Map<string, boolean>();
const announcementCache = new Map<string, { valid: boolean; at: number }>();
let identityCounter = 0;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** First four bytes of SHA-256(raw public key), big-endian. */
export function signerIdFromRawKey(raw: Uint8Array): number {
  const digest = sha256(raw);
  return ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
}

export function signerIdHex(id: number): string {
  return id.toString(16).padStart(8, '0');
}

function powMessage(signerId: number, epoch: number, nonce: number): Uint8Array {
  const buf = new Uint8Array(18);
  buf.set([0x47, 0x57, 0x2d, 0x50, 0x4f, 0x57], 0); // "GW-POW"
  const view = new DataView(buf.buffer);
  view.setUint32(6, signerId >>> 0, true);
  view.setUint32(10, epoch >>> 0, true);
  view.setUint32(14, nonce >>> 0, true);
  return buf;
}

/** Verify a 32-bit Hashcash nonce has >= bits leading zero bits under SHA-256. */
export function verifyHashcash(
  signerId: number,
  epoch: number,
  nonce: number,
  bits: number,
): boolean {
  if (bits < 1 || bits > 30) return false;
  const key = `${signerId}:${epoch}:${nonce}:${bits}`;
  const cached = powCache.get(key);
  if (cached !== undefined) return cached;
  const valid = countLeadingZeroBits(sha256(powMessage(signerId, epoch, nonce))) >= bits;
  if (powCache.size > 2048) powCache.clear();
  powCache.set(key, valid);
  return valid;
}

/**
 * Mint a 32-bit nonce meeting the leading-zero-bit target. Yields between batches so
 * the 60 fps HUD remains responsive during key rotation.
 */
export async function mintHashcash(
  signerId: number,
  epoch: number,
  bits = DEFAULT_POW_BITS,
): Promise<number> {
  for (let nonce = 1; nonce <= 0xffff_ffff; nonce++) {
    if (verifyHashcashWithBits(signerId, epoch, nonce, bits)) return nonce;
    if ((nonce & 0x1fff) === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('Hashcash nonce space exhausted');
}

function verifyHashcashWithBits(
  signerId: number,
  epoch: number,
  nonce: number,
  bits: number,
): boolean {
  return countLeadingZeroBits(sha256(powMessage(signerId, epoch, nonce))) >= bits;
}

async function importPublicKey(publicKeyBase64: string): Promise<CryptoKey> {
  const cached = importCache.get(publicKeyBase64);
  if (cached) return cached;
  const raw = base64ToBytes(publicKeyBase64);
  if (raw.length !== SIGNER_KEY_BYTES) throw new Error('Invalid public key length');
  const key = await crypto.subtle.importKey(
    'raw',
    asBufferSource(raw),
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
  if (importCache.size > 256) importCache.clear();
  importCache.set(publicKeyBase64, key);
  return key;
}

/** Copy into a plain ArrayBuffer so WebCrypto's BufferSource typing is satisfied. */
function asBufferSource(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** Verify an ECDSA P-256/SHA-256 r‖s signature over the payload bytes. */
export async function verifyPayloadSignature(
  publicKeyBase64: string,
  payload: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (signature.length !== SIGNATURE_BYTES) return false;
  try {
    const key = await importPublicKey(publicKeyBase64);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      asBufferSource(signature),
      asBufferSource(payload),
    );
  } catch {
    return false;
  }
}

/** Canonical proof-of-possession payload for an ephemeral key announcement. */
export function announcementPayload(
  announcement: Omit<PeerAnnouncement, 'signature'> | PeerAnnouncement,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      signerId: announcement.signerId,
      publicKey: announcement.publicKey,
      keyEpoch: announcement.keyEpoch,
      powNonce: announcement.powNonce,
      powBits: announcement.powBits,
      label: announcement.label ?? '',
    }),
  );
}

/** Validate a peer announcement: key digest, epoch, Hashcash and proof-of-possession. */
export async function verifyAnnouncement(announcement: PeerAnnouncement): Promise<boolean> {
  const cacheKey = `${announcement.signerId}:${announcement.keyEpoch}:${announcement.powNonce}:${announcement.powBits}:${announcement.signature}`;
  const cached = announcementCache.get(cacheKey);
  const now = Date.now();
  const currentEpoch = Math.floor(now / DEFAULT_ROTATE_MS);
  const epochFresh =
    announcement.keyEpoch >= currentEpoch - 2 && announcement.keyEpoch <= currentEpoch;
  // Cache success only while the key epoch is protocol-fresh; failures retry after
  // 10 s so a clock-skewed future epoch can become valid.
  if (cached?.valid && epochFresh) return true;
  if (cached && !cached.valid && now - cached.at < 10_000) return false;
  let valid = false;
  try {
    const raw = base64ToBytes(announcement.publicKey);
    if (raw.length !== SIGNER_KEY_BYTES) throw new Error('bad key length');
    if (signerIdFromRawKey(raw) !== announcement.signerId) throw new Error('key digest');
    if (
      !Number.isInteger(announcement.powBits) ||
      announcement.powBits < DEFAULT_POW_BITS ||
      announcement.powBits > 30
    ) {
      throw new Error('pow floor');
    }
    if (!Number.isInteger(announcement.powNonce) || announcement.powNonce <= 0) {
      throw new Error('pow nonce');
    }
    if (!announcement.signature) throw new Error('missing proof');
    const epochFromNow = Math.floor(Date.now() / DEFAULT_ROTATE_MS);
    // Never allow a future epoch or a stale epoch to replace a live key.
    if (announcement.keyEpoch > epochFromNow) throw new Error('future epoch');
    if (epochFromNow - announcement.keyEpoch > 2) throw new Error('stale epoch');
    if (
      !verifyHashcash(
        announcement.signerId,
        announcement.keyEpoch,
        announcement.powNonce,
        announcement.powBits,
      )
    ) {
      throw new Error('bad proof-of-work');
    }
    valid = await verifyPayloadSignature(
      announcement.publicKey,
      announcementPayload(announcement),
      base64ToBytes(announcement.signature),
    );
  } catch {
    valid = false;
  }
  if (announcementCache.size > 1024) announcementCache.clear();
  announcementCache.set(cacheKey, { valid, at: now });
  return valid;
}

/** Manages one device's rotating ephemeral key, PoW and announcement. */
export class IdentityManager {
  private identity: EphemeralIdentity | null = null;
  private previous: EphemeralIdentity | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private rotating: Promise<EphemeralIdentity> | null = null;
  private listeners = new Set<(identity: EphemeralIdentity) => void>();
  private disposed = false;

  constructor(
    private readonly options: {
      rotateMs?: number;
      powBits?: number;
      label?: string;
    } = {},
  ) {}

  get rotateMs(): number {
    return this.options.rotateMs ?? DEFAULT_ROTATE_MS;
  }

  get powBits(): number {
    return this.options.powBits ?? DEFAULT_POW_BITS;
  }

  get current(): EphemeralIdentity | null {
    return this.identity;
  }

  get previousIdentity(): EphemeralIdentity | null {
    return this.previous;
  }

  async init(): Promise<EphemeralIdentity> {
    if (this.identity) return this.identity;
    return this.rotate();
  }

  async rotate(): Promise<EphemeralIdentity> {
    if (this.rotating) return this.rotating;
    this.rotating = this.mint().finally(() => {
      this.rotating = null;
    });
    return this.rotating;
  }

  private async mint(): Promise<EphemeralIdentity> {
    const now = Date.now();
    const epoch = Math.floor(now / this.rotateMs);
    const keyPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const signerId = signerIdFromRawKey(raw);
    const powNonce = await mintHashcash(signerId, epoch, this.powBits);
    const identity: EphemeralIdentity = {
      signerId,
      signerIdHex: signerIdHex(signerId),
      publicKeyRaw: raw,
      publicKeyBase64: bytesToBase64(raw),
      privateKey: keyPair.privateKey,
      keyEpoch: epoch,
      powNonce,
      powBits: this.powBits,
      createdAt: now,
      expiresAt: (epoch + 1) * this.rotateMs,
    };
    this.previous = this.identity;
    this.identity = identity;
    identityCounter++;
    if (!this.disposed) {
      this.schedule();
      for (const listener of this.listeners) listener(identity);
    }
    return identity;
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (!this.identity) return;
    const delay = Math.max(2_000, this.identity.expiresAt - Date.now() + 250);
    this.timer = setTimeout(() => {
      void this.rotate();
    }, delay);
  }

  async sign(payload: Uint8Array): Promise<Uint8Array> {
    const identity = this.identity ?? (await this.init());
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      identity.privateKey,
      asBufferSource(payload),
    );
    return new Uint8Array(signature);
  }

  /** Create a proof-of-possession signed announcement for the current key. */
  async signedAnnouncement(label = this.options.label): Promise<PeerAnnouncement> {
    const identity = this.identity ?? (await this.init());
    const base = {
      signerId: identity.signerId,
      publicKey: identity.publicKeyBase64,
      keyEpoch: identity.keyEpoch,
      powNonce: identity.powNonce,
      powBits: identity.powBits,
      label,
    };
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      identity.privateKey,
      asBufferSource(announcementPayload(base)),
    );
    return { ...base, signature: bytesToBase64(new Uint8Array(signature)) };
  }

  secondsRemaining(now = Date.now()): number {
    if (!this.identity) return 0;
    return Math.max(0, Math.round((this.identity.expiresAt - now) / 1000));
  }

  onChange(listener: (identity: EphemeralIdentity) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.listeners.clear();
    this.identity = null;
    this.previous = null;
  }

  /** Diagnostic: counter helps distinguish multiple managers in E2E. */
  get instanceCount(): number {
    return identityCounter;
  }
}
