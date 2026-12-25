// What the overlay may claim at a given moment. Pure.

import { smoothstep } from './groundGhost';

/** Longest pause between tracked points (real seconds) that still counts as following the runner. */
export const MAX_SEEN_GAP_S = 0.15;

/**
 * How visible the ghost is at video time t, when it can only be placed between from and to (where the camera's motion
 * is known): it fades in and out there instead of popping up. Fully visible between the marks (start, finish), and
 * right up to an end of the clip.
 */
export function rangeOpacity(t: number, range: { from: number; to: number }, marks: { start: number; finish: number }, clip: { from: number; to: number }, fadeS: number): number {
  if (t < range.from - 1e-6 || t > range.to + 1e-6) return 0;
  const lead = Math.min(fadeS, marks.start - range.from);
  const tail = Math.min(fadeS, range.to - marks.finish);
  const up = range.from <= clip.from + 1e-6 || lead < 1e-6 ? 1 : smoothstep(0, lead, t - range.from);
  const down = range.to >= clip.to - 1e-6 || tail < 1e-6 ? 1 : smoothstep(0, tail, range.to - t);
  return up * down;
}

/** The tracked points around time t, each where its spot on the track is in the picture shown at t. */
export function trailAt(samples: readonly { t: number; x: number; y: number; manual: boolean }[], t: number, spanS: number, carry: (p: { x: number; y: number; t: number }) => { x: number; y: number }): { x: number; y: number; manual: boolean; opacity: number }[] {
  return samples.filter((m) => Math.abs(m.t - t) < spanS).map((m) => ({ ...carry(m), manual: m.manual, opacity: 1 - smoothstep(0.5 * spanS, spanS, Math.abs(m.t - t)) }));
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
