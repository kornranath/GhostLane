// What the tracking overlay may claim at a given moment. Pure.

import type { Box, TrackPoint } from '../engine/tracker';

/** Longest pause between tracked points (real seconds) that still counts as following the runner. */
export const MAX_SEEN_GAP_S = 0.15;

/** Box at time t: the tracked one, or one between two close neighbours. Null when the runner was not seen. */
export function boxAt(points: readonly TrackPoint[], t: number, maxGapS: number): Box | null {
  let a: TrackPoint | null = null;
  let b: TrackPoint | null = null;
  for (const p of points) {
    if (p.t <= t + 1e-6) a = p;
    if (p.t >= t - 1e-6) {
      b = p;
      break;
    }
  }
  if (!a || !b || b.t - a.t > maxGapS) return null;
  const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  const mix = (u: number, v: number) => u + (v - u) * k;
  return { x: mix(a.box.x, b.box.x), y: mix(a.box.y, b.box.y), w: mix(a.box.w, b.box.w), h: mix(a.box.h, b.box.h) };
}

export interface TrackGap {
  from: number;
  to: number;
  /** Real seconds. */
  seconds: number;
}

/** Stretches between two frames (the marks) where the runner was not seen. `seen` is sorted by time. */
export function trackGaps(seen: readonly { frame: number; t: number }[], from: number, to: number, frameTime: (n: number) => number, slowMo: number): TrackGap[] {
  const stops = [{ frame: from, t: frameTime(from) }, ...seen.filter((p) => p.frame > from && p.frame < to), { frame: to, t: frameTime(to) }];
  const out: TrackGap[] = [];
  for (let i = 1; i < stops.length; i++) {
    const s = (stops[i].t - stops[i - 1].t) / slowMo;
    if (s > MAX_SEEN_GAP_S) out.push({ from: stops[i - 1].frame, to: stops[i].frame, seconds: s });
  }
  return out;
}
