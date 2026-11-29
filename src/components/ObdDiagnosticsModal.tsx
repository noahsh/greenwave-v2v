import { useEffect, useState } from 'react';
import {
  BatteryCharging,
  Bluetooth,
  CheckCircle2,
  Cpu,
  Gauge,
  Lock,
  RefreshCw,
  ShieldCheck,
  Thermometer,
  X,
} from 'lucide-react';
import type { RuntimeSnapshot } from '../core/types';
import { getRuntime } from '../runtime/GreenWaveRuntime';
import { Badge, Dot } from './ui';

const DISPLAY_PIDS = [
  { pid: '0C', label: 'ENGINE RPM', unit: 'rpm', icon: Gauge, max: 7000 },
  { pid: '0D', label: 'VEHICLE SPEED', unit: 'km/h', icon: Gauge, max: 220 },
  { pid: '05', label: 'COOLANT', unit: '°C', icon: Thermometer, max: 130 },
  { pid: '42', label: 'BATTERY', unit: 'V', icon: BatteryCharging, max: 16 },
  { pid: '06', label: 'SHORT TRIM', unit: '%', icon: Cpu, max: 25 },
  { pid: '07', label: 'LONG TRIM', unit: '%', icon: Cpu, max: 25 },
];

export function ObdDiagnosticsModal({
  snapshot,
  onClose,
}: {
  snapshot: RuntimeSnapshot;
  onClose: () => void;
}) {
  const runtime = getRuntime();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const bluetoothSupported = typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
  const obd = snapshot.obd;
  const find = (pid: string) => obd.values.find((value) => value.pid === pid);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const run = async (key: string, action: () => Promise<unknown>, success: string): Promise<void> => {
    setBusy(key);
    setNotice(null);
    try {
      await action();
      setNotice(success);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'OBD operation failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="OBD-II diagnostics" data-testid="obd-modal">
        <div className="modal-head">
          <div>
            <div className="row gap-8" style={{ marginBottom: 6 }}>
              <span className="verified-badge" data-testid="obd-verified-badge">
                <ShieldCheck /> READ-ONLY ENFORCED
              </span>
              <Badge tone={obd.connected ? 'emerald' : 'default'}>
                <Dot tone={obd.connected ? 'live' : 'off'} /> {obd.connected ? 'LINK ACTIVE' : 'NO LINK'}
              </Badge>
            </div>
            <h2 className="modal-title">ELM327 // Strict OBD-II Diagnostics</h2>
            <p className="modal-sub">
              Mode 01 live PIDs and Mode 03 stored DTCs only. Every command is checked against a read-only allow-list before it touches
              the adapter. Mode 04 clear-DTC and all writes are hard-blocked.
            </p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close OBD diagnostics" data-testid="obd-close">
            <X />
          </button>
        </div>

        <div className="obd-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void run('emulator', () => runtime.connectObdEmulator(), 'Synthetic ELM327 link established · parsing real hex responses')}
            disabled={busy !== null}
            data-testid="obd-connect-emulator"
          >
            <Cpu size={13} /> {busy === 'emulator' ? 'BINDING…' : 'START SYNTHETIC ELM327'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void run('bluetooth', () => runtime.connectObdBluetooth(), 'WebBluetooth adapter linked')}
            disabled={busy !== null || !bluetoothSupported}
            data-testid="obd-connect-bluetooth"
            title={bluetoothSupported ? 'Choose an ELM327 adapter' : 'Web Bluetooth unavailable'}
          >
            <Bluetooth size={13} /> {bluetoothSupported ? 'CONNECT REAL ELM327' : 'BLUETOOTH UNSUPPORTED'}
          </button>
          <button
            type="button"
            className="btn btn-cyan"
            onClick={() => void run('dtc', () => runtime.readObdDtcs(), 'Mode 03 DTC scan complete')}
            disabled={busy !== null || !obd.connected}
            data-testid="obd-read-dtcs"
          >
            <ShieldCheck size={13} /> SCAN DTCs
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => void run('refresh', () => runtime.refreshObd(), 'PID snapshot refreshed')}
            disabled={busy !== null || !obd.connected}
          >
            <RefreshCw size={13} /> REFRESH PIDs
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              runtime.disconnectObd();
              setNotice('OBD adapter disconnected');
            }}
            disabled={!obd.connected}
          >
            DISCONNECT
          </button>
        </div>

        {notice ? (
          <div className="rejection-banner" style={{ marginBottom: 12 }} data-testid="obd-notice">
            <CheckCircle2 size={12} /> {notice}
          </div>
        ) : null}
        {obd.lastError ? (
          <div className="rejection-banner critical" style={{ marginBottom: 12 }}>
            {obd.lastError}
          </div>
        ) : null}

        <div className="obd-grid">
          {DISPLAY_PIDS.map((item) => {
            const value = find(item.pid);
            const numeric = Number(value?.value ?? 0);
            const width = Math.max(0, Math.min(100, (Math.abs(numeric) / item.max) * 100));
            const Icon = item.icon;
            return (
              <div className="obd-gauge" key={item.pid}>
                <div className="obd-gauge-top">
                  <span className="row gap-4">
                    <Icon size={10} /> {item.label}
                  </span>
                  <span>{item.pid}</span>
                </div>
                <div className="obd-gauge-value">
                  <strong data-testid={`obd-pid-${item.pid}`}>{value ? value.value : '—'}</strong>
                  <span>{item.unit}</span>
                </div>
                <div className="meter" style={{ marginTop: 8 }}>
                  <i style={{ width: `${value ? width : 0}%` }} />
                </div>
              </div>
            );
          })}
        </div>

        <div className="spacer-16" />
        <div className="row between" style={{ marginBottom: 6 }}>
          <div className="section-title">Live PID Stream</div>
          <span className="mono muted" style={{ fontSize: 7.5 }}>
            {obd.connected ? `${obd.deviceName} · ${obd.latencyMs}ms` : 'DISCONNECTED'} · SOURCE {obd.source.toUpperCase()}
          </span>
        </div>
        <table className="obd-table" data-testid="obd-pid-table">
          <thead>
            <tr>
              <th>PID</th>
              <th>PARAMETER</th>
              <th>VALUE</th>
              <th>UNIT</th>
              <th>UPDATED</th>
            </tr>
          </thead>
          <tbody>
            {obd.values.length === 0 ? (
              <tr>
                <td colSpan={5} className="muted">
                  No PID frames yet. Connect the synthetic ELM327 to exercise the exact Mode 01 parser path.
                </td>
              </tr>
            ) : (
              obd.values.map((value) => (
                <tr key={value.pid}>
                  <td>{value.pid}</td>
                  <td>{value.name}</td>
                  <td>
                    <strong>{value.value}</strong>
                  </td>
                  <td>{value.unit}</td>
                  <td>{new Date(value.at).toLocaleTimeString()}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        <div className="spacer-16" />
        <div className="panel-title" style={{ fontSize: 10 }}>
          <Lock size={12} /> STORED DIAGNOSTIC TROUBLE CODES
        </div>
        <div className="row gap-8" style={{ marginTop: 8, flexWrap: 'wrap' }} data-testid="obd-dtc-list">
          {obd.dtcs.length === 0 ? (
            <Badge tone={obd.connected ? 'emerald' : 'default'}>{obd.connected ? 'NO STORED DTCs' : 'SCAN REQUIRES LINK'}</Badge>
          ) : (
            obd.dtcs.map((code) => (
              <Badge key={code} tone="amber">
                {code}
              </Badge>
            ))
          )}
        </div>

        <div className="notice">
          <strong style={{ color: 'var(--text-soft)' }}>Command firewall:</strong> allow-listed AT initialization, Mode 01 PIDs, Mode 03 DTC reads, Mode 09 info.
          Blocked before transmission: <span className="mono">04</span> (clear DTCs), <span className="mono">2F</span>, <span className="mono">31</span>, all writes.
          No cloud upload. No synthetic values are accepted as cryptographic evidence.
        </div>
      </div>
    </div>
  );
}
