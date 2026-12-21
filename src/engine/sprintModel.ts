// Sprint kinematic models (brief §5). Pure TS, sport-agnostic maths (mono-exponential velocity rise).

import type { CurvePoint, SprintModelParams, StartType } from '../types';
import { bisect, levenbergMarquardt } from './numeric';

export const DEFAULT_TAU_S = 1.2;
/** Fatigue term only used when the data spans at least this long. */
export const FATIGUE_MIN_DURATION_S = 6;
/** Implied top speeds above this are flagged as unrealistic (men's 100 m WR peak ≈ 12.3 m/s). */
export const REALISTIC_VMAX_MPS = 12.5;
export const MIN_REALISTIC_VMAX_MPS = 3;

const isFlying = (st: StartType) => st === 'flying';

/** Velocity at real time t (t = 0 at the start). */
export function modelV(p: SprintModelParams, startType: StartType, t: number): number {
  if (isFlying(startType)) {
    const vE = p.vEntry ?? p.vmax;
    if (t <= 0) return vE;
    if (p.tau <= 0) return p.vmax - p.c * t;
    return vE + (p.vmax - vE) * (1 - Math.exp(-t / p.tau)) - p.c * t;
  }
  if (t <= 0) return 0;
  return p.vmax * (1 - Math.exp(-t / p.tau)) - p.c * t;
}

/** Distance covered at real time t. Before t = 0: 0 for block/standing, negative (approaching) for flying. */
export function modelD(p: SprintModelParams, startType: StartType, t: number): number {
  if (isFlying(startType)) {
    const vE = p.vEntry ?? p.vmax;
    if (t <= 0) return vE * t;
    if (p.tau <= 0) return p.vmax * t - (p.c * t * t) / 2;
    return vE * t + (p.vmax - vE) * (t + p.tau * Math.exp(-t / p.tau) - p.tau) - (p.c * t * t) / 2;
  }
  if (t <= 0) return 0;
  return p.vmax * (t + p.tau * Math.exp(-t / p.tau) - p.tau) - (p.c * t * t) / 2;
}

/** Time at which the model reaches distance D (bisection, sub-microsecond). */
export function modelTimeAtDistance(p: SprintModelParams, startType: StartType, D: number): number {
  if (D <= 0) return isFlying(startType) ? D / (p.vEntry ?? p.vmax) : 0;
  let hi = 1;
  while (modelD(p, startType, hi) < D && hi < 1e4) hi *= 2;
  return bisect((t) => modelD(p, startType, t) - D, 0, hi, 1e-9);
}

/** Peak velocity of the model within [0, T] and when it happens. */
export function modelPeak(p: SprintModelParams, startType: StartType, T: number): { v: number; t: number } {
  let best = { v: -Infinity, t: 0 };
  const n = 2000;
  for (let i = 0; i <= n; i++) {
    const t = (T * i) / n;
    const v = modelV(p, startType, t);
    if (v > best.v) best = { v, t };
  }
  return best;
}

/** Sample the model as a 100 Hz camera-agnostic curve from 0 to T (inclusive end point). */
export function curveFromModel(p: SprintModelParams, startType: StartType, T: number, hz = 100): CurvePoint[] {
  const out: CurvePoint[] = [];
  const n = Math.floor(T * hz + 1e-9);
  for (let i = 0; i <= n; i++) {
    const t = i / hz;
    out.push({ t, d: modelD(p, startType, t), v: modelV(p, startType, t) });
  }
  if (out[out.length - 1].t < T - 1e-9) out.push({ t: T, d: modelD(p, startType, T), v: modelV(p, startType, T) });
  return out;
}

// ---------------- Fitting ----------------

export interface FitOptions {
  /** 'auto' (default): fit c ≥ 0 only when the data spans ≥ 6 s. */
  fatigue?: 'auto' | boolean;
  /** Fix τ (e.g. from history) instead of fitting it. */
  fixedTau?: number;
  /** Weights per point (default 1). Use large weights for anchors. */
  weights?: number[];
}

export interface FitResult {
  params: SprintModelParams;
  rmsM: number;
  usedFatigue: boolean;
}

/** Non-linear least squares fit of d(t) to measured points. */
export function fitSprintModel(points: readonly { t: number; d: number }[], startType: StartType, opts: FitOptions = {}): FitResult {
  if (points.length < 2) throw new Error('fitSprintModel: need at least 2 points');
  const tMax = Math.max(...points.map((p) => p.t));
  const dMax = Math.max(...points.map((p) => p.d));
  const w = opts.weights ?? points.map(() => 1);
  const useFatigue = opts.fatigue === true || (opts.fatigue !== false && tMax >= FATIGUE_MIN_DURATION_S);

  if (isFlying(startType)) {
    // params: vEntry, vmax, tau
    const v0 = dMax / Math.max(tMax, 1e-6);
    const res = levenbergMarquardt(
      ([vE, vm, tau]) => points.map((p, i) => w[i] * (modelD({ vmax: vm, tau, c: 0, vEntry: vE }, 'flying', p.t) - p.d)),
      [v0, v0 * 1.02, opts.fixedTau ?? 1],
      { lower: [0, 0, 0.05], upper: [20, 20, 20], fixed: [false, false, opts.fixedTau !== undefined] },
    );
    const [vEntry, vmax, tau] = res.params;
    return { params: { vmax, tau, c: 0, vEntry }, rmsM: rms(points, (t) => modelD({ vmax, tau, c: 0, vEntry }, 'flying', t)), usedFatigue: false };
  }

  // Block / standing: initial vmax from the late slope.
  const late = points.filter((p) => p.t >= tMax * 0.6);
  let vInit = dMax / tMax * 1.25;
  if (late.length >= 2) {
    const a = late[0];
    const b = late[late.length - 1];
    if (b.t > a.t) vInit = Math.max((b.d - a.d) / (b.t - a.t), 1);
  }
  const p0 = [vInit, opts.fixedTau ?? DEFAULT_TAU_S, 0];
  const res = levenbergMarquardt(
    ([vm, tau, c]) => points.map((p, i) => w[i] * (modelD({ vmax: vm, tau, c }, startType, p.t) - p.d)),
    p0,
    {
      lower: [0.1, 0.05, 0],
      upper: [25, 10, 2],
      fixed: [false, opts.fixedTau !== undefined, !useFatigue],
    },
  );
  const [vmax, tau, c] = res.params;
  const params = { vmax, tau, c: useFatigue ? c : 0 };
  return { params, rmsM: rms(points, (t) => modelD(params, startType, t)), usedFatigue: useFatigue && c > 0 };
}

function rms(points: readonly { t: number; d: number }[], fn: (t: number) => number): number {
  let s = 0;
  for (const p of points) s += (fn(p.t) - p.d) ** 2;
  return Math.sqrt(s / points.length);
}

// ---------------- Target-time solver ----------------

export interface TargetSolution {
  params: SprintModelParams;
  impliedTopSpeed: number;
  unrealistic: boolean;
  warning?: string;
}

/**
 * Model with the athlete's τ and c that covers D in exactly T: solve vmax by bisection (to < 1 mm).
 * For flying events the model is constant velocity D / T (entry speed = top speed).
 */
export function solveTargetModel(D: number, T: number, startType: StartType, tau = DEFAULT_TAU_S, c = 0): TargetSolution {
  if (!(D > 0 && T > 0)) throw new Error('solveTargetModel: D and T must be positive');
  let params: SprintModelParams;
  if (isFlying(startType)) {
    const v = D / T;
    params = { vmax: v, tau: 0, c: 0, vEntry: v };
  } else {
    const f = (vm: number) => modelD({ vmax: vm, tau, c }, startType, T) - D;
    let hi = 50;
    while (f(hi) < 0 && hi < 1e5) hi *= 2;
    const vmax = bisect(f, 0, hi, 1e-12);
    params = { vmax, tau, c };
  }
  const peak = modelPeak(params, startType, T).v;
  const unrealistic = peak > REALISTIC_VMAX_MPS || peak < MIN_REALISTIC_VMAX_MPS;
  return {
    params,
    impliedTopSpeed: peak,
    unrealistic,
    warning: unrealistic
      ? peak > REALISTIC_VMAX_MPS
        ? `Implied top speed ${peak.toFixed(1)} m/s is faster than any recorded human sprint.`
        : `Implied top speed ${peak.toFixed(1)} m/s is unusually slow for a sprint.`
      : undefined,
  };
}

/** PR-based target ghost: dTarget(t) = dPR(t · T_PR / T_target). Hits D at exactly T_target. */
export function timeScaleCurve(curve: readonly CurvePoint[], tPR: number, tTarget: number): CurvePoint[] {
  const k = tTarget / tPR;
  return curve.map((p) => ({ t: p.t * k, d: p.d, v: p.v / k }));
}

/** Median τ from previous fitted runs, or the default. */
export function tauFromHistory(taus: readonly number[]): number {
  const valid = taus.filter((t) => Number.isFinite(t) && t > 0.1 && t < 5).sort((a, b) => a - b);
  if (valid.length === 0) return DEFAULT_TAU_S;
  const m = valid.length >> 1;
  return valid.length % 2 ? valid[m] : (valid[m - 1] + valid[m]) / 2;
}
