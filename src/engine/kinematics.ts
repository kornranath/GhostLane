// Kinematics: interpolation, monotone clean-up, resampling, smoothing, velocity, splits, stats.
// Pure TS. Sport-agnostic: works for any 1D along-track position series.

import type { CurvePoint } from '../types';
import { bracket, solveLinear } from './numeric';

export const PLAUSIBLE_MAX_V_MPS = 13;
export const PLAUSIBLE_MAX_ABS_A_MPS2 = 10;
/** Out of the blocks the best push harder than that for a few tenths: real, not a mistake. */
export const PLAUSIBLE_START_A_MPS2 = 15;
const PUSH_S = 0.5;

/** Monotone cubic (PCHIP, Fritsch–Carlson) interpolant through (xs, ys). xs strictly ascending. */
export function pchip(xs: readonly number[], ys: readonly number[]): (x: number) => number {
  const n = xs.length;
  if (n === 0) return () => NaN;
  if (n === 1) return () => ys[0];
  const h: number[] = [];
  const delta: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(xs[i + 1] - xs[i]);
    delta.push((ys[i + 1] - ys[i]) / h[i]);
  }
  const m = new Array<number>(n).fill(0);
  if (n === 2) {
    m[0] = m[1] = delta[0];
  } else {
    for (let i = 1; i < n - 1; i++) {
      if (delta[i - 1] * delta[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i]);
      }
    }
    m[0] = endSlope(h[0], h[1], delta[0], delta[1]);
    m[n - 1] = endSlope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3]);
  }
  return (x: number) => {
    if (x <= xs[0]) return ys[0]; // clamp, no extrapolation
    if (x >= xs[n - 1]) return ys[n - 1];
    const i = bracket(xs, x);
    const t = (x - xs[i]) / h[i];
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * ys[i] +
      (t3 - 2 * t2 + t) * h[i] * m[i] +
      (-2 * t3 + 3 * t2) * ys[i + 1] +
      (t3 - t2) * h[i] * m[i + 1]
    );
  };
}

function endSlope(h0: number, h1: number, d0: number, d1: number): number {
  let d = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
  if (Math.sign(d) !== Math.sign(d0)) d = 0;
  else if (Math.sign(d0) !== Math.sign(d1) && Math.abs(d) > Math.abs(3 * d0)) d = 3 * d0;
  return d;
}

/** Least-squares non-decreasing fit (pool-adjacent-violators). */
export function enforceMonotone(ys: readonly number[], weights?: readonly number[]): number[] {
  const blocks: { sum: number; w: number; n: number }[] = [];
  ys.forEach((y, i) => {
    const w = weights?.[i] ?? 1;
    blocks.push({ sum: y * w, w, n: 1 });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1];
      const a = blocks[blocks.length - 2];
      if (a.sum / a.w <= b.sum / b.w) break;
      blocks.splice(blocks.length - 2, 2, { sum: a.sum + b.sum, w: a.w + b.w, n: a.n + b.n });
    }
  });
  const out: number[] = [];
  for (const b of blocks) for (let k = 0; k < b.n; k++) out.push(b.sum / b.w);
  return out;
}

/** Resample (t, d) to a uniform grid with PCHIP. Grid starts at t0 and includes t1. */
export function resampleUniform(ts: readonly number[], ds: readonly number[], hz = 100, t0 = ts[0], t1 = ts[ts.length - 1]): { t: number[]; d: number[] } {
  const f = pchip(ts, ds);
  const t: number[] = [];
  const d: number[] = [];
  const n = Math.floor((t1 - t0) * hz + 1e-9);
  for (let i = 0; i <= n; i++) {
    const ti = t0 + i / hz;
    t.push(ti);
    d.push(f(ti));
  }
  if (t[t.length - 1] < t1 - 1e-9) {
    t.push(t1);
    d.push(f(t1));
  }
  return { t, d };
}

/**
 * Savitzky–Golay filter on uniformly sampled data. Returns the smoothed value (deriv = 0) or the
 * derivative of order `deriv` (divided by dt^deriv). Edges use the nearest full window (no padding).
 */
export function savitzkyGolay(ys: readonly number[], window: number, order: number, deriv = 0, dt = 1): number[] {
  const n = ys.length;
  if (window % 2 === 0) window += 1;
  window = Math.min(window, n % 2 ? n : n - 1);
  order = Math.min(order, window - 1);
  if (n === 0) return [];
  if (window < 3 || n < 3) {
    if (deriv === 0) return [...ys];
    return ys.map((_, i) => (i === 0 ? ys[1] - ys[0] : ys[i] - ys[i - 1]) / dt);
  }
  const half = (window - 1) >> 1;
  const factorial = (k: number): number => (k <= 1 ? 1 : k * factorial(k - 1));
  // Coefficient cache for each offset of the evaluation point inside the window.
  const cache = new Map<number, number[]>();
  const coeffsFor = (pos: number): number[] => {
    const hit = cache.get(pos);
    if (hit) return hit;
    // Fit polynomial a_0..a_order to points at z = j - pos (j = 0..window-1); evaluate deriv at z = 0.
    // Coefficient vector c with value = Σ c_j y_j:  c = e_deriv^T (AᵀA)⁻¹ Aᵀ · deriv!
    const A: number[][] = [];
    for (let j = 0; j < window; j++) {
      const z = j - pos;
      A.push(Array.from({ length: order + 1 }, (_, k) => z ** k));
    }
    const AtA = Array.from({ length: order + 1 }, (_, a) =>
      Array.from({ length: order + 1 }, (_, b) => A.reduce((s, row) => s + row[a] * row[b], 0)),
    );
    const e = Array.from({ length: order + 1 }, (_, k) => (k === deriv ? 1 : 0));
    const q = solveLinear(AtA, e) ?? e;
    const c = A.map((row) => row.reduce((s, v, k) => s + v * q[k], 0) * factorial(deriv));
    cache.set(pos, c);
    return c;
  };
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let start = i - half;
    if (start < 0) start = 0;
    if (start + window > n) start = n - window;
    const c = coeffsFor(i - start);
    let s = 0;
    for (let j = 0; j < window; j++) s += c[j] * ys[start + j];
    out[i] = s / dt ** deriv;
  }
  return out;
}

export interface CurveBuildOptions {
  hz?: number;
  /** Savitzky–Golay window in seconds (default 0.25 s). */
  smoothWindowS?: number;
  order?: number;
}

/**
 * Full clean-up pipeline (§4.5): enforce d non-decreasing, resample to uniform 100 Hz with PCHIP,
 * Savitzky–Golay smooth, derive velocity from the smoothed curve.
 */
export function buildCurve(ts: readonly number[], ds: readonly number[], opts: CurveBuildOptions = {}): CurvePoint[] {
  const hz = opts.hz ?? 100;
  const mono = enforceMonotone(ds);
  // PCHIP needs strictly increasing t; drop duplicate timestamps.
  const tt: number[] = [];
  const dd: number[] = [];
  ts.forEach((t, i) => {
    if (tt.length === 0 || t > tt[tt.length - 1] + 1e-9) {
      tt.push(t);
      dd.push(mono[i]);
    }
  });
  const { t, d } = resampleUniform(tt, dd, hz);
  const win = Math.max(5, Math.round((opts.smoothWindowS ?? 0.25) * hz) | 1);
  const order = opts.order ?? 3;
  const dt = 1 / hz;
  const dSm = enforceMonotone(savitzkyGolay(d, win, order, 0, dt));
  const v = savitzkyGolay(d, win, order, 1, dt).map((x) => Math.max(0, x));
  return t.map((ti, i) => ({ t: ti, d: dSm[i], v: v[i] }));
}

// ---------------- Splits and statistics ----------------

/** Every 10 m up to 100 m, every 50 m beyond, plus anchors and the finish. Sorted, unique. */
export function splitDistances(totalM: number, anchorDistances: readonly number[] = []): number[] {
  const set = new Set<number>();
  for (let d = 10; d <= Math.min(100, totalM) + 1e-9; d += 10) set.add(round3(d));
  for (let d = 150; d <= totalM + 1e-9; d += 50) set.add(round3(d));
  for (const a of anchorDistances) if (a > 0 && a <= totalM + 1e-9) set.add(round3(a));
  set.add(round3(totalM));
  return [...set].sort((a, b) => a - b);
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** Time at which a non-decreasing curve first reaches distance D (linear between samples). */
export function timeAtDistance(curve: readonly CurvePoint[], D: number): number | null {
  if (curve.length === 0) return null;
  if (D <= curve[0].d) return curve[0].t;
  const last = curve[curve.length - 1];
  // Tolerate float round-off at the end point (a curve built to reach D may end at D − 1e-9).
  if (D > last.d && D - last.d < 1e-6) return last.t;
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1];
    const b = curve[i];
    if (b.d >= D) {
      if (b.d === a.d) return b.t;
      return a.t + ((D - a.d) / (b.d - a.d)) * (b.t - a.t);
    }
  }
  return null;
}

export function distanceAtTime(curve: readonly CurvePoint[], t: number): number {
  return sampleCurve(curve, t).d;
}

/** Linear sample of a curve at time t (clamped). */
export function sampleCurve(curve: readonly CurvePoint[], t: number): CurvePoint {
  const n = curve.length;
  if (n === 0) return { t, d: 0, v: 0 };
  if (t <= curve[0].t) return { ...curve[0], t };
  if (t >= curve[n - 1].t) return { ...curve[n - 1], t };
  // Uniform grid fast path.
  const dt = curve[1].t - curve[0].t;
  let i = Math.floor((t - curve[0].t) / dt);
  if (!(i >= 0 && i < n - 1 && curve[i].t <= t && curve[i + 1].t >= t)) {
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (curve[mid].t <= t) lo = mid;
      else hi = mid;
    }
    i = lo;
  }
  const a = curve[i];
  const b = curve[i + 1];
  const u = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
  return { t, d: a.d + u * (b.d - a.d), v: a.v + u * (b.v - a.v) };
}

export interface Split {
  distanceM: number;
  timeS: number;
  /** Segment time since the previous split. */
  segmentS: number;
  /** Average speed over the segment. */
  segmentSpeedMps: number;
  /** True when this split is a direct line crossing (anchor / start / finish), false when estimated. */
  direct: boolean;
}

export function computeSplits(curve: readonly CurvePoint[], distances: readonly number[], directDistances: readonly number[] = []): Split[] {
  const out: Split[] = [];
  let prevT = 0;
  let prevD = 0;
  for (const D of distances) {
    const t = timeAtDistance(curve, D);
    if (t === null) continue;
    const seg = t - prevT;
    out.push({
      distanceM: D,
      timeS: t,
      segmentS: seg,
      segmentSpeedMps: seg > 0 ? (D - prevD) / seg : 0,
      direct: directDistances.some((a) => Math.abs(a - D) < 1e-6),
    });
    prevT = t;
    prevD = D;
  }
  return out;
}

export interface RunStats {
  totalTimeS: number;
  distanceM: number;
  avgSpeedMps: number;
  peakSpeedMps: number;
  peakAtS: number;
  peakAtM: number;
}

export function runStats(curve: readonly CurvePoint[], distanceM: number, totalTimeS?: number): RunStats {
  const T = totalTimeS ?? timeAtDistance(curve, distanceM) ?? curve[curve.length - 1].t;
  let peak = curve[0];
  for (const p of curve) if (p.t <= T + 1e-9 && p.v > peak.v) peak = p;
  return {
    totalTimeS: T,
    distanceM,
    avgSpeedMps: distanceM / T,
    peakSpeedMps: peak.v,
    peakAtS: peak.t,
    peakAtM: peak.d,
  };
}

export interface PlausibilityFlag {
  kind: 'speed' | 'acceleration';
  t: number;
  value: number;
}

export function plausibilityFlags(curve: readonly CurvePoint[]): PlausibilityFlag[] {
  const flags: PlausibilityFlag[] = [];
  for (let i = 0; i < curve.length; i++) {
    const p = curve[i];
    if (p.v > PLAUSIBLE_MAX_V_MPS) flags.push({ kind: 'speed', t: p.t, value: p.v });
    if (i > 0) {
      const a = (p.v - curve[i - 1].v) / (p.t - curve[i - 1].t);
      const pushing = a > 0 && curve[0].v < 1 && p.t - curve[0].t <= PUSH_S;
      if (Math.abs(a) > (pushing ? PLAUSIBLE_START_A_MPS2 : PLAUSIBLE_MAX_ABS_A_MPS2)) flags.push({ kind: 'acceleration', t: p.t, value: a });
    }
  }
  return flags;
}

export const mpsToKmh = (v: number) => v * 3.6;
