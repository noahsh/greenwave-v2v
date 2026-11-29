/** Display formatting and browser download helpers. */
export const kmh = (mps: number): number => Math.round(mps * 3.6);
export const kmh1 = (mps: number): string => (mps * 3.6).toFixed(1);
export const g = (value: number): string => `${value >= 0 ? '' : '−'}${Math.abs(value).toFixed(2)}g`;
export const pct = (value: number): string => `${Math.round(value)}%`;
export const clamp = (value: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, value));
export const shortHex = (hex: string): string => (hex.length > 10 ? `${hex.slice(0, 8)}…` : hex);
export const bytes = (n: number): string => `${n} B`;
export const timeAgo = (at: number): string => {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 2) return 'now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ago`;
};
export const countdown = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
export const secondsLabel = (ms: number): string => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;

export const phaseLabel = (phase: string): string => {
  switch (phase) {
    case 'green':
      return 'GREEN';
    case 'amber':
      return 'AMBER';
    case 'red':
      return 'RED';
    default:
      return 'UNKNOWN';
  }
};

export function phaseColor(phase: string): string {
  switch (phase) {
    case 'green':
      return 'var(--emerald)';
    case 'amber':
      return 'var(--amber)';
    case 'red':
      return 'var(--crimson)';
    default:
      return 'var(--muted)';
  }
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4_000);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const input = document.createElement('textarea');
      input.value = text;
      input.style.position = 'fixed';
      input.style.opacity = '0';
      document.body.appendChild(input);
      input.select();
      const ok = document.execCommand('copy');
      input.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export const signedLabels: Record<number, string> = {};

export function classNames(...values: (string | false | null | undefined)[]): string {
  return values.filter(Boolean).join(' ');
}
