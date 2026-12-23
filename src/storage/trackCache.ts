// Is a cached tracking record usable by this version of the app? Pure, so it can be tested without IndexedDB.
// The cache is only a convenience: anything unexpected is dropped and the coach tracks again.

import { TRACKING_VERSION, type TrackingData } from '../engine/trackingPipeline';

/** Do the tracked points sit on this clip's frames? False when the frame table has changed since. */
export function trackFitsClip(data: TrackingData, frameCount: number, frameTime: (n: number) => number): boolean {
  return data.points.every((p) => p.frame < frameCount && Math.abs(p.t - frameTime(p.frame)) < 0.012);
}

export function isCurrentTrack(data: unknown): data is TrackingData {
  if (!data || typeof data !== 'object') return false;
  const d = data as Partial<Record<keyof TrackingData, unknown>>;
  return (
    d.version === TRACKING_VERSION &&
    typeof d.seed === 'object' &&
    d.seed !== null &&
    (['points', 'framesAnalysed', 'repeated', 'pans', 'poses'] as const).every((k) => Array.isArray(d[k]))
  );
}
