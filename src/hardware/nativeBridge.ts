/**
 * Native shell contract (Android overlay pill / BLE advertise / CarPlay widget)
 * with honest web fallbacks. Capabilities are reported precisely; the web build
 * never pretends to own a native peripheral radio.
 */
import { bytesToBase64 } from '../core/cryptoIdentity';

export interface PillProjection {
  speedKmh: number;
  targetKmh: number;
  signal: 'green' | 'amber' | 'red' | 'unknown';
  greens: number;
  message: string;
}

export interface NativeCapabilities {
  native: boolean;
  platform: string;
  overlay: boolean;
  bleAdvertise: boolean;
  carPlay: boolean;
  wakeLock: boolean;
  documentPip: boolean;
}

export interface NativeResult {
  ok: boolean;
  mode: 'native' | 'web-pip' | 'web-floating' | 'wake-lock' | 'unsupported';
  reason?: string;
}

type FloatingLauncher = (projection: PillProjection) => Promise<boolean>;

interface CapacitorPlugin {
  setOverlayPill?: (options: Record<string, unknown>) => Promise<unknown>;
  startBleAdvertise?: (options: Record<string, unknown>) => Promise<unknown>;
  stopBleAdvertise?: () => Promise<unknown>;
  setCarPlayWidget?: (options: Record<string, unknown>) => Promise<unknown>;
  keepAwake?: (options: Record<string, unknown>) => Promise<unknown>;
}

export class NativeBridge {
  private floatingLauncher: FloatingLauncher | null = null;
  private wakeLock: WakeLockSentinel | null = null;

  setFloatingLauncher(launcher: FloatingLauncher | null): void {
    this.floatingLauncher = launcher;
  }

  get capabilities(): NativeCapabilities {
    const capacitor = window.Capacitor;
    const native = capacitor?.isNativePlatform?.() ?? false;
    return {
      native,
      platform: capacitor?.getPlatform?.() ?? 'web',
      overlay: native || typeof window.documentPictureInPicture !== 'undefined',
      bleAdvertise: native,
      carPlay: native,
      wakeLock: 'wakeLock' in navigator,
      documentPip: typeof window.documentPictureInPicture !== 'undefined',
    };
  }

  private plugin(): CapacitorPlugin | null {
    return (window.Capacitor?.Plugins?.GreenWave as CapacitorPlugin | undefined) ?? null;
  }

  private async invoke(
    method: keyof CapacitorPlugin,
    options: Record<string, unknown>,
  ): Promise<boolean> {
    const plugin = this.plugin();
    const fn = plugin?.[method] as
      | ((args: Record<string, unknown>) => Promise<unknown>)
      | undefined;
    if (!fn) return false;
    try {
      await fn(options);
      return true;
    } catch {
      return false;
    }
  }

  /** Show the floating speed/GLOSA pill, natively if available, else web PiP/floating dock. */
  async showOverlay(projection: PillProjection): Promise<NativeResult> {
    if (this.capabilities.native) {
      const ok = await this.invoke('setOverlayPill', { ...projection });
      if (ok) return { ok: true, mode: 'native' };
    }
    if (this.floatingLauncher) {
      const ok = await this.floatingLauncher(projection);
      if (ok) {
        return {
          ok: true,
          mode: this.capabilities.documentPip ? 'web-pip' : 'web-floating',
        };
      }
    }
    return {
      ok: false,
      mode: 'unsupported',
      reason: 'This browser has no Document PiP and no floating dock launcher is attached.',
    };
  }

  /** Native BLE advertising; browsers cannot advertise peripherals. */
  async startBleAdvertise(payload: Uint8Array): Promise<NativeResult> {
    if (!this.capabilities.native) {
      return {
        ok: false,
        mode: 'unsupported',
        reason: 'Web Bluetooth is central-only. BLE advertising requires the Capacitor native shell.',
      };
    }
    const ok = await this.invoke('startBleAdvertise', {
      serviceUuid: '0000fd6f-0000-1000-8000-00805f9b34fb',
      payloadBase64: bytesToBase64(payload.slice(0, 20)),
    });
    return ok
      ? { ok: true, mode: 'native' }
      : { ok: false, mode: 'unsupported', reason: 'Native GreenWave BLE plugin did not accept the payload.' };
  }

  async setCarPlayWidget(projection: PillProjection): Promise<NativeResult> {
    const ok = await this.invoke('setCarPlayWidget', { ...projection });
    return ok
      ? { ok: true, mode: 'native' }
      : {
          ok: false,
          mode: 'unsupported',
          reason: 'CarPlay dashboard widgets require the native iOS shell and entitlement.',
        };
  }

  /** Keep the screen awake (native plugin or Screen Wake Lock API). */
  async keepAwake(enabled: boolean): Promise<NativeResult> {
    if (this.capabilities.native) {
      const ok = await this.invoke('keepAwake', { enabled });
      if (ok) return { ok: true, mode: 'native' };
    }
    if (!enabled) {
      await this.wakeLock?.release().catch(() => undefined);
      this.wakeLock = null;
      return { ok: true, mode: 'wake-lock' };
    }
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
      return { ok: true, mode: 'wake-lock' };
    } catch (error) {
      return {
        ok: false,
        mode: 'unsupported',
        reason: error instanceof Error ? error.message : 'Wake lock denied',
      };
    }
  }
}

let singleton: NativeBridge | null = null;

export function getNativeBridge(): NativeBridge {
  singleton ??= new NativeBridge();
  return singleton;
}
