/**
 * ELM327 WebBluetooth engine, strict READ-ONLY. Commands are allow-listed before
 * transmission. Supports Mode 01 live PIDs, Mode 03 stored DTCs and Mode 09 info.
 * Includes a synthetic ELM327 transport with real hex responses for offline testing.
 */
import type { ObdSnapshot, ObdValue } from '../core/types';

const OBD_SERVICES = [
  '0000fff0-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '000018f0-0000-1000-8000-00805f9b34fb',
];

const READ_ONLY_COMMAND = /^(?:AT(?:Z|E0|L0|S[01]|H1|SP0|DPN|IGN|PIDS|RV)|01[0-9A-F]{2}|03|09[0-9A-F]{2})$/;

/** Throw unless a command is read-only and explicitly allow-listed. */
export function assertReadOnlyCommand(command: string): void {
  const normalized = command.trim().toUpperCase();
  if (!READ_ONLY_COMMAND.test(normalized)) {
    throw new Error(`Blocked non-read-only OBD command: ${normalized}`);
  }
}

export interface ObdTransport {
  readonly kind: 'bluetooth' | 'emulator';
  readonly deviceName: string;
  connect(): Promise<void>;
  disconnect(): void;
  sendCommand(command: string, timeoutMs?: number): Promise<string>;
}

interface PidSpec {
  pid: string;
  name: string;
  unit: string;
  bytes: number;
  decode: (data: number[]) => number;
}

const PID_SPECS: PidSpec[] = [
  { pid: '0C', name: 'Engine RPM', unit: 'rpm', bytes: 2, decode: (d) => (d[0] * 256 + d[1]) / 4 },
  { pid: '0D', name: 'Vehicle Speed', unit: 'km/h', bytes: 1, decode: (d) => d[0] },
  { pid: '05', name: 'Coolant Temp', unit: '°C', bytes: 1, decode: (d) => d[0] - 40 },
  { pid: '42', name: 'Battery Voltage', unit: 'V', bytes: 2, decode: (d) => (d[0] * 256 + d[1]) / 1000 },
  { pid: '06', name: 'Short Fuel Trim B1', unit: '%', bytes: 1, decode: (d) => ((d[0] - 128) * 100) / 128 },
  { pid: '07', name: 'Long Fuel Trim B1', unit: '%', bytes: 1, decode: (d) => ((d[0] - 128) * 100) / 128 },
  { pid: '0F', name: 'Intake Temp', unit: '°C', bytes: 1, decode: (d) => d[0] - 40 },
  { pid: '11', name: 'Throttle Position', unit: '%', bytes: 1, decode: (d) => (d[0] * 100) / 255 },
  { pid: '1F', name: 'Run Time', unit: 's', bytes: 2, decode: (d) => d[0] * 256 + d[1] },
];

function hexTokens(tokens: string[]): number[] {
  let stream = '';
  for (const token of tokens) {
    const clean = token.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
    if (!clean) continue;
    stream += clean.length % 2 === 1 ? `0${clean}` : clean;
  }
  const out: number[] = [];
  for (let i = 0; i + 1 < stream.length; i += 2) out.push(parseInt(stream.slice(i, i + 2), 16));
  return out;
}

interface ElmPayload {
  ecu: string;
  data: number[];
}

/**
 * Extract ISO-TP payloads from ELM327 text. Handles 11-bit CAN headers (`7E8`),
 * single frames, multi-frame first/consecutive frames, and headerless responses.
 */
export function extractElmPayloads(raw: string): ElmPayload[] {
  const cleaned = raw.toUpperCase().replace(/SEARCHING\.\.\.|NO DATA|BUS INIT/g, '');
  const lines = cleaned.split(/[\r\n>]+/).map((line) => line.trim()).filter(Boolean);
  const payloads: ElmPayload[] = [];
  const assemblies = new Map<string, { expected: number; data: number[] }>();

  for (const line of lines) {
    const tokens = line.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    let ecu = 'ECU';
    let bytes: number[];
    if (/^[0-9A-F]{3,8}$/.test(tokens[0]) && tokens.length > 1) {
      ecu = tokens[0];
      bytes = hexTokens(tokens.slice(1));
    } else {
      bytes = hexTokens(tokens);
    }
    if (bytes.length === 0) continue;
    const first = bytes[0];
    const high = first >> 4;

    if (high === 0 && first > 0) {
      // ISO-TP single frame: length in low nibble, payload follows PCI.
      const length = first & 0x0f;
      payloads.push({ ecu, data: bytes.slice(1, 1 + length) });
      assemblies.delete(ecu);
      continue;
    }
    if (high === 1 && bytes.length >= 2) {
      // ISO-TP first frame: 12-bit length, payload begins after two PCI bytes.
      const total = ((first & 0x0f) << 8) | bytes[1];
      const data = bytes.slice(2, Math.min(bytes.length, 2 + total));
      assemblies.set(ecu, { expected: total, data });
      if (data.length >= total) {
        payloads.push({ ecu, data: data.slice(0, total) });
        assemblies.delete(ecu);
      }
      continue;
    }
    if (high === 2) {
      // ISO-TP consecutive frame.
      const assembly = assemblies.get(ecu);
      if (assembly) {
        const remaining = assembly.expected - assembly.data.length;
        assembly.data.push(...bytes.slice(1, 1 + remaining));
        if (assembly.data.length >= assembly.expected) {
          payloads.push({ ecu, data: assembly.data.slice(0, assembly.expected) });
          assemblies.delete(ecu);
        }
      }
      continue;
    }
    // Headerless classic response (41/43/49...) or unknown framing: treat as payload.
    payloads.push({ ecu, data: bytes });
  }
  return payloads;
}

/** Extract data bytes for a Mode 01 response, tolerating ELM headers and ISO-TP frames. */
export function parsePidResponse(raw: string, pid: string): number[] {
  const targetPid = parseInt(pid, 16);
  for (const payload of extractElmPayloads(raw)) {
    for (let i = 0; i + 1 < payload.data.length; i++) {
      if (payload.data[i] === 0x41 && payload.data[i + 1] === targetPid) {
        return payload.data.slice(i + 2);
      }
    }
  }
  return [];
}

/** Decode Mode 03 DTC payloads (43 xx xx ...) into P/C/B/U codes. */
export function parseDtcResponse(raw: string): string[] {
  const out: string[] = [];
  for (const payload of extractElmPayloads(raw)) {
    const start = payload.data.indexOf(0x43);
    if (start < 0) continue;
    for (let i = start + 1; i + 1 < payload.data.length; i += 2) {
      const first = payload.data[i];
      const second = payload.data[i + 1];
      if (first === 0 && second === 0) continue;
      const system = ['P', 'C', 'B', 'U'][first >> 6] ?? 'P';
      const code = (((first & 0x3f) << 8) | second).toString(16).toUpperCase().padStart(4, '0');
      out.push(`${system}${code}`);
    }
  }
  return [...new Set(out)];
}

class BluetoothElm327Transport implements ObdTransport {
  readonly kind = 'bluetooth' as const;
  private adapterName = 'ELM327';
  private device: BluetoothDevice | null = null;

  get deviceName(): string {
    return this.adapterName;
  }
  private writeCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private notifyCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private buffer = '';
  private pending: {
    resolve: (value: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private decoder = new TextDecoder();

  async connect(): Promise<void> {
    if (!navigator.bluetooth) throw new Error('Web Bluetooth is unavailable on this browser');
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: OBD_SERVICES,
    });
    this.device = device;
    this.adapterName = device.name ?? 'OBD-II adapter';
    device.addEventListener('gattserverdisconnected', () => {
      this.failPending('ELM327 disconnected');
    });
    if (!device.gatt) throw new Error('Device has no GATT server');
    const server = await device.gatt.connect();
    let write: BluetoothRemoteGATTCharacteristic | null = null;
    let notify: BluetoothRemoteGATTCharacteristic | null = null;

    for (const uuid of OBD_SERVICES) {
      try {
        const service = await server.getPrimaryService(uuid);
        const characteristics = await service.getCharacteristics();
        write = characteristics.find((c) => c.properties.write || c.properties.writeWithoutResponse) ?? null;
        notify = characteristics.find((c) => c.properties.notify || c.properties.indicate) ?? null;
        if (write) {
          notify ??= write;
          break;
        }
      } catch {
        // Try the next known ELM327 service UUID.
      }
    }
    if (!write || !notify) {
      const services = await server.getPrimaryServices();
      for (const service of services) {
        const characteristics = await service.getCharacteristics();
        for (const characteristic of characteristics) {
          if (!write && (characteristic.properties.write || characteristic.properties.writeWithoutResponse)) {
            write = characteristic;
          }
          if (!notify && (characteristic.properties.notify || characteristic.properties.indicate)) {
            notify = characteristic;
          }
        }
        if (write && notify) break;
      }
    }
    if (!write) throw new Error('No writable ELM327 GATT characteristic found');
    notify ??= write;
    this.writeCharacteristic = write;
    this.notifyCharacteristic = notify;
    notify.addEventListener('characteristicvaluechanged', this.onValue);
    await notify.startNotifications();
  }

  private onValue = (event: Event): void => {
    const target = event.target as BluetoothRemoteGATTCharacteristic;
    const value = target.value;
    if (!value) return;
    this.buffer += this.decoder.decode(value, { stream: true });
    if (this.buffer.includes('>')) {
      const text = this.buffer;
      this.buffer = '';
      const pending = this.pending;
      this.pending = null;
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve(text);
      }
    }
  };

  private failPending(reason: string): void {
    if (!this.pending) return;
    const pending = this.pending;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }

  async sendCommand(command: string, timeoutMs = 1_600): Promise<string> {
    assertReadOnlyCommand(command);
    if (!this.writeCharacteristic) throw new Error('ELM327 not connected');
    if (this.pending) throw new Error('ELM327 command already in flight');
    const payload = new TextEncoder().encode(`${command.trim().toUpperCase()}\r`);
    const timeout = command.trim().toUpperCase() === 'ATZ' ? 3_500 : timeoutMs;
    const response = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error(`ELM327 timeout: ${command}`));
      }, timeout);
      this.pending = { resolve, reject, timer };
    });
    const write = this.writeCharacteristic;
    if (write.writeValueWithoutResponse) {
      await write.writeValueWithoutResponse(payload.buffer as ArrayBuffer);
    } else {
      await write.writeValue(payload.buffer as ArrayBuffer);
    }
    return response;
  }

  disconnect(): void {
    this.failPending('ELM327 disconnected');
    try {
      this.notifyCharacteristic?.removeEventListener('characteristicvaluechanged', this.onValue);
    } catch {
      /* no listener */
    }
    try {
      this.device?.gatt?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.device = null;
    this.writeCharacteristic = null;
    this.notifyCharacteristic = null;
    this.buffer = '';
  }
}

/** Offline ELM327 emulator that emits genuine hex/ELM text for the parser path. */
export class SyntheticElm327Transport implements ObdTransport {
  readonly kind = 'emulator' as const;
  readonly deviceName = 'GreenWave ELM327 Emulator';
  private start = Date.now();
  private connected = false;

  async connect(): Promise<void> {
    this.start = Date.now();
    this.connected = true;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  disconnect(): void {
    this.connected = false;
  }

  async sendCommand(command: string, timeoutMs?: number): Promise<string> {
    assertReadOnlyCommand(command);
    if (!this.connected) throw new Error('Emulator not connected');
    await new Promise((resolve) => setTimeout(resolve, timeoutMs === 3_500 ? 90 : 18));
    const now = Date.now();
    const t = ((now - this.start) / 1000) % 3600;
    const cmd = command.trim().toUpperCase();
    if (cmd.startsWith('AT')) return 'OK\r>';
    if (cmd === '03') return '7E8 06 43 01 33 00 00 00 00\r>';
    if (cmd === '0902') return '7E8 10 14 49 02 01 47 57 31 56 32 56\r7E8 21 30 30 30 30 30 30 30 30\r>';
    if (cmd.startsWith('01')) {
      const pid = cmd.slice(2);
      switch (pid) {
        case '0C': {
          const rpm = Math.round(760 + Math.sin(t * 1.7) * 80);
          const raw = Math.round(rpm * 4);
          return `7E8 04 41 0C ${hex((raw >> 8) & 0xff)} ${hex(raw & 0xff)}\r>`;
        }
        case '0D': {
          const speed = Math.round(52 + Math.sin(t * 0.4) * 8);
          return `7E8 03 41 0D ${hex(speed)}\r>`;
        }
        case '05':
          return `7E8 03 41 05 ${hex(88 + 40)}\r>`;
        case '42': {
          const raw = Math.round((14.1 + Math.sin(t * 0.9) * 0.15) * 1000);
          return `7E8 04 41 42 ${hex((raw >> 8) & 0xff)} ${hex(raw & 0xff)}\r>`;
        }
        case '06':
          return `7E8 03 41 06 ${hex(128 + Math.round(Math.sin(t) * 2))}\r>`;
        case '07':
          return `7E8 03 41 07 ${hex(128 + Math.round(Math.cos(t * 0.3) * 4))}\r>`;
        case '0F':
          return `7E8 03 41 0F ${hex(32 + 40)}\r>`;
        case '11':
          return `7E8 03 41 11 ${hex(38 + Math.round(Math.sin(t * 0.8) * 12))}\r>`;
        case '1F': {
          const seconds = Math.floor(t);
          return `7E8 04 41 1F ${hex((seconds >> 8) & 0xff)} ${hex(seconds & 0xff)}\r>`;
        }
        default:
          return 'NO DATA\r>';
      }
    }
    return '?\r>';
  }
}

function hex(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value))).toString(16).toUpperCase().padStart(2, '0');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** High-level OBD manager. All commands pass through the read-only guard. */
export class ObdManager {
  private transport: ObdTransport | null = null;
  private values = new Map<string, ObdValue>();
  private dtcs: string[] = [];
  private lastError: string | null = null;
  private latencyMs = 0;
  private initialized = false;

  get snapshot(): ObdSnapshot {
    return {
      connected: this.transport !== null && this.initialized,
      source: this.transport?.kind ?? 'none',
      readOnlyVerified: true,
      latencyMs: this.latencyMs,
      values: [...this.values.values()].sort((a, b) => a.pid.localeCompare(b.pid)),
      dtcs: [...this.dtcs],
      lastError: this.lastError,
      deviceName: this.transport?.deviceName ?? null,
    };
  }

  get isConnected(): boolean {
    return this.transport !== null && this.initialized;
  }

  async connectBluetooth(): Promise<ObdSnapshot> {
    this.disconnect();
    const transport = new BluetoothElm327Transport();
    try {
      await transport.connect();
      await this.initialize(transport);
      return this.snapshot;
    } catch (error) {
      transport.disconnect();
      this.lastError = error instanceof Error ? error.message : 'Bluetooth OBD connection failed';
      this.transport = null;
      this.initialized = false;
      return this.snapshot;
    }
  }

  async connectEmulator(): Promise<ObdSnapshot> {
    this.disconnect();
    const transport = new SyntheticElm327Transport();
    try {
      await transport.connect();
      await this.initialize(transport);
      return this.snapshot;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'Emulator connection failed';
      transport.disconnect();
      return this.snapshot;
    }
  }

  private async initialize(transport: ObdTransport): Promise<void> {
    const commands: [string, number][] = [
      ['ATZ', 3_500],
      ['ATE0', 1_500],
      ['ATL0', 1_200],
      ['ATS1', 1_200],
      ['ATH1', 1_200],
      ['ATSP0', 1_200],
    ];
    for (const [command, timeout] of commands) {
      assertReadOnlyCommand(command);
      await transport.sendCommand(command, timeout);
      await sleep(30);
    }
    this.transport = transport;
    this.initialized = true;
    this.lastError = null;
  }

  async readSnapshot(options: { readDtcs?: boolean } = {}): Promise<ObdSnapshot> {
    const transport = this.transport;
    if (!transport || !this.initialized) {
      return this.snapshot;
    }
    const started = performance.now();
    for (const spec of PID_SPECS) {
      try {
        const raw = await transport.sendCommand(`01${spec.pid}`);
        const bytes = parsePidResponse(raw, spec.pid);
        if (bytes.length < spec.bytes) continue;
        const value = spec.decode(bytes);
        this.values.set(spec.pid, {
          pid: spec.pid,
          name: spec.name,
          value: Math.round(value * 10) / 10,
          unit: spec.unit,
          at: Date.now(),
        });
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : 'PID read failed';
      }
    }
    if (options.readDtcs) {
      try {
        const raw = await transport.sendCommand('03');
        this.dtcs = parseDtcResponse(raw);
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : 'DTC read failed';
      }
    }
    this.latencyMs = Math.round(performance.now() - started);
    return this.snapshot;
  }

  readonly supportedPids = PID_SPECS.map((spec) => ({
    pid: spec.pid,
    name: spec.name,
    unit: spec.unit,
  }));

  disconnect(): void {
    try {
      this.transport?.disconnect();
    } catch {
      /* already gone */
    }
    this.transport = null;
    this.initialized = false;
    this.values.clear();
    this.dtcs = [];
    this.latencyMs = 0;
  }
}
