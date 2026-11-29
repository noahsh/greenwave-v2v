/**
 * Yjs CRDT corridor store with IndexedDB persistence. Traffic-light timing and
 * quorum-confirmed hazards converge across tabs/peers without a server.
 */
import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';

export interface CorridorLight {
  id: string;
  name: string;
  lat: number;
  lon: number;
  greenMs: number;
  redMs: number;
  phase: 'green' | 'amber' | 'red';
  updatedAt: number;
  confidence: number;
  contributors: number;
}

export interface CorridorHazard {
  id: string;
  type: 'pothole' | 'hydroplane' | 'debris' | 'brake';
  lat: number;
  lon: number;
  severity: number;
  updatedAt: number;
  expiresAt: number;
  quorum: number;
  signers: number[];
  note: string;
}

export class YjsCorridorStore {
  readonly doc: Y.Doc;
  private lights: Y.Map<string>;
  private hazards: Y.Map<string>;
  private persistence: IndexeddbPersistence | null = null;
  private updateHandlers = new Set<(update: Uint8Array) => void>();
  private listeners = new Set<() => void>();
  private remoteOrigin = Symbol('greenwave-mesh');
  private disposed = false;

  constructor(
    readonly room: string,
    private readonly persist = true,
  ) {
    this.doc = new Y.Doc({ guid: `greenwave-corridor-${room}` });
    this.lights = this.doc.getMap<string>('lights');
    this.hazards = this.doc.getMap<string>('hazards');
    this.lights.observe(() => this.emit());
    this.hazards.observe(() => this.emit());
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === this.remoteOrigin) return;
      for (const handler of this.updateHandlers) handler(update);
    });
  }

  async init(): Promise<void> {
    if (!this.persist || typeof indexedDB === 'undefined') return;
    try {
      this.persistence = new IndexeddbPersistence(`greenwave-corridor-${this.room}`, this.doc);
      await Promise.race([
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 900);
          this.persistence?.once('synced', () => {
            clearTimeout(timer);
            resolve();
          });
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 1_200)),
      ]);
    } catch {
      this.persistence = null;
    }
  }

  private emit(): void {
    if (this.disposed) return;
    for (const listener of this.listeners) listener();
  }

  upsertLight(light: CorridorLight): void {
    this.lights.set(light.id, JSON.stringify(light));
  }

  upsertHazard(hazard: CorridorHazard): void {
    this.hazards.set(hazard.id, JSON.stringify(hazard));
  }

  getLights(): CorridorLight[] {
    const out: CorridorLight[] = [];
    for (const raw of this.lights.values()) {
      try {
        const parsed = JSON.parse(raw) as CorridorLight;
        if (parsed && typeof parsed.id === 'string') out.push(parsed);
      } catch {
        // Corrupt CRDT entries are ignored; a peer will replace them.
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getHazards(now = Date.now()): CorridorHazard[] {
    const out: CorridorHazard[] = [];
    for (const raw of this.hazards.values()) {
      try {
        const parsed = JSON.parse(raw) as CorridorHazard;
        if (parsed && parsed.expiresAt > now) out.push(parsed);
      } catch {
        // Ignore malformed entries.
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0;
    for (const [key, raw] of this.hazards) {
      try {
        const parsed = JSON.parse(raw) as CorridorHazard;
        if (parsed.expiresAt <= now) {
          this.hazards.delete(key);
          removed++;
        }
      } catch {
        this.hazards.delete(key);
        removed++;
      }
    }
    return removed;
  }

  observe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stream local Yjs updates for transport; remote updates must use applyRemoteUpdate. */
  onLocalUpdate(handler: (update: Uint8Array) => void): () => void {
    this.updateHandlers.add(handler);
    return () => this.updateHandlers.delete(handler);
  }

  applyRemoteUpdate(update: Uint8Array): void {
    try {
      Y.applyUpdate(this.doc, update, this.remoteOrigin);
    } catch {
      // A malformed CRDT update cannot corrupt the local document.
    }
  }

  /** Full-state update for late-joining peers. */
  encodeState(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  get stats(): { lights: number; hazards: number; persisted: boolean } {
    return {
      lights: this.lights.size,
      hazards: this.hazards.size,
      persisted: this.persistence !== null,
    };
  }

  close(): void {
    this.disposed = true;
    this.listeners.clear();
    this.updateHandlers.clear();
    this.persistence?.destroy();
    this.persistence = null;
    this.doc.destroy();
  }
}
