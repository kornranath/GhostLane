// Adaptive frame sampling for tracking (brief §4.2): ~15–20 Hz of real time across the run, every frame
// (up to 60 Hz of real time) within ±0.25 s of the start, finish and each anchor.

import { frameIndexAtTime } from './timing';

export interface SamplingPlan {
  /** All frames to analyse, ascending. */
  frames: number[];
  /** Base-rate frames (used as pan keyframes). */
  keyframes: number[];
}

export interface SamplingOptions {
  baseHz?: number;
  denseHz?: number;
  denseWindowS?: number;
  /** Extra real seconds tracked before the first and after the last event (default 1 s: smoothing needs
   *  data past the finish). */
  marginS?: number;
}

/**
 * @param pts video-time PTS table
 * @param slowMo slow-motion factor (real time = video time / slowMo)
 * @param events frames of the start, finish and anchors (dense sampling around each)
 */
/** What a stored frame shows: the frame whose picture it is, and when that was captured. */
export interface ShownClock {
  /** The frame first showing this picture (the frame itself unless it is a repeat). */
  pictureOf(frame: number): number;
  /** When the picture was taken, on the file's time scale. */
  time(frame: number): number;
}

/**
 * Clock of footage with repeated frames. Whatever is drawn on such a clip has to pause with the picture and carry on with
 * it: moved on by the file's own times it jerks against the runner at every repeat (five times a second for 25 fps
 * stored at 30). Without a regular pattern of repeats the file's times are kept.
 */
export function shownClock(frames: readonly number[], pts: readonly number[], repeated: ReadonlySet<number>): ShownClock {
  const at = (f: number) => pts[Math.max(0, Math.min(pts.length - 1, f))];
  if (repeated.size < 2) return { pictureOf: (f) => f, time: at };
  const cap = captureTimes(frames, pts, repeated);
  const order = frames.filter((f) => !repeated.has(f));
  // Only where the pattern was found (fitted times differ from the file's): a still camera repeats pictures too.
  const regular = new Set<number>();
  order.forEach((_, i) => {
    for (let k = Math.max(0, i - 2); k <= Math.min(order.length - 1, i + 2); k++) if (Math.abs(cap.get(order[k])! - pts[order[k]]) > 1e-6) return void regular.add(order[i]);
  });
  const pictureOf = (f: number) => (repeated.has(f) && regular.has(f - 1) ? f - 1 : f);
  return { pictureOf, time: (f) => (regular.has(pictureOf(f)) ? cap.get(pictureOf(f))! : at(f)) };
}

/**
 * When each frame was really captured, for footage with repeated frames (25 fps broadcast stored at 30 fps
 * repeats every sixth). The file's timestamps then advance unevenly compared with the action: by up to a frame,
 * 0.4 m for a sprinter. The distinct frames were captured evenly, so their times are fitted locally as a
 * straight line. A real pause (longer than a frame or two) does not fit a line and keeps its timestamps.
 */
export function captureTimes(frames: readonly number[], pts: readonly number[], repeated: ReadonlySet<number>): Map<number, number> {
  const out = new Map<number, number>();
  const u = frames.filter((f) => !repeated.has(f));
  const HALF = 12;
  u.forEach((f, i) => {
    out.set(f, pts[f]);
    const lo = Math.max(0, i - HALF);
    const hi = Math.min(u.length - 1, i + HALF);
    const n = hi - lo + 1;
    const span = frames.filter((q) => q > u[lo] && q < u[hi] && repeated.has(q)).length;
    if (n < 8 || span < 2) return;
    let mi = 0;
    let mt = 0;
    for (let k = lo; k <= hi; k++) {
      mi += k / n;
      mt += pts[u[k]] / n;
    }
    let sii = 0;
    let sit = 0;
    for (let k = lo; k <= hi; k++) {
      sii += (k - mi) ** 2;
      sit += (k - mi) * (pts[u[k]] - mt);
    }
    const slope = sit / sii;
    const gap = (pts[u[hi]] - pts[u[lo]]) / Math.max(1, u[hi] - u[lo]); // one stored frame
    for (let k = lo; k <= hi; k++) if (Math.abs(mt + slope * (k - mi) - pts[u[k]]) > 1.05 * gap) return;
    out.set(f, mt + slope * (i - mi));
  });
  return out;
}

export function planSampling(pts: readonly number[], slowMo: number, events: readonly number[], opts: SamplingOptions = {}): SamplingPlan {
  if (pts.length === 0 || events.length === 0) return { frames: [], keyframes: [] };
  const baseHz = opts.baseHz ?? 18;
  const denseHz = opts.denseHz ?? 60;
  const win = opts.denseWindowS ?? 0.25;
  const margin = opts.marginS ?? 1.0;
  const realAt = (f: number) => pts[f] / slowMo;
  const first = Math.min(...events);
  const last = Math.max(...events);
  const t0 = realAt(first) - margin;
  const t1 = realAt(last) + margin;
  const lo = frameIndexAtTime(pts, Math.max(pts[0], t0 * slowMo));
  const hi = frameIndexAtTime(pts, Math.min(pts[pts.length - 1], t1 * slowMo));

  const keyframes: number[] = [];
  let next = realAt(lo);
  for (let f = lo; f <= hi; f++) {
    if (realAt(f) + 1e-9 >= next) {
      keyframes.push(f);
      // Advance the schedule, not the frame time, so the average rate is baseHz even when it is not a
      // divisor of the frame rate (18 Hz from 60 fps alternates 3- and 4-frame steps).
      next += 1 / baseHz;
      if (next < realAt(f)) next = realAt(f) + 1 / baseHz;
    }
  }
  const set = new Set(keyframes);
  for (const e of events) {
    const te = realAt(e);
    let nextDense = -Infinity;
    for (let f = lo; f <= hi; f++) {
      const t = realAt(f);
      if (t < te - win || t > te + win) continue;
      if (t + 1e-9 >= nextDense) {
        set.add(f);
        nextDense = t + 1 / denseHz;
      }
    }
  }
  return { frames: [...set].sort((a, b) => a - b), keyframes };
}
