import { useEffect, useSyncExternalStore } from 'react';
import { getRuntime } from './GreenWaveRuntime';
import type { RuntimeSnapshot } from '../core/types';

/** Bridge the imperative runtime to React without copying it into component state. */
export function useGreenWave(): RuntimeSnapshot {
  const runtime = getRuntime();
  const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot);
  useEffect(() => {
    void runtime.start();
  }, [runtime]);
  return snapshot;
}
