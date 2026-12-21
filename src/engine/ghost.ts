// Ghost sampling and gaps (brief §6). Pure TS. A ghost is any camera-agnostic curve (t, d, v).

import type { CurvePoint, StartType } from '../types';
import { sampleCurve, timeAtDistance } from './kinematics';

/** After its finish the ghost keeps running, slowing with this time constant, and fades out. */
export const GHOST_COAST_TAU_S = 2.5;
export const GHOST_FADE_START_S = 1.2;
export const GHOST_FADE_END_S = 2.0;

export interface Ghost {
  id: string;
  label: string;
  color: string;
  curve: CurvePoint[];
  distanceM: number;
  finishTimeS: number;
  startType: StartType;
  /** Height of the athlete the ghost belongs to (for scaling the figure). */
  heightM: number;
  /** Lateral offset in metres (adjacent lane = 1.22). */
  laneOffsetM?: number;
}

export interface GhostState {
  t: number;
  d: number;
  v: number;
  /** 0..1 */
  opacity: number;
  phase: 'set' | 'approach' | 'running' | 'coasting' | 'gone';
}

function entrySpeed(g: Ghost): number {
  return g.curve.length ? g.curve[0].v : 0;
}

/** Ghost position at runner time t (the ghost's t = 0 is the runner's t = 0). */
export function ghostStateAt(g: Ghost, t: number): GhostState {
  const T = g.finishTimeS;
  if (t < 0) {
    if (g.startType === 'flying') {
      const v = entrySpeed(g);
      return { t, d: v * t, v, opacity: 1, phase: 'approach' };
    }
    return { t, d: 0, v: 0, opacity: 1, phase: 'set' };
  }
  if (t <= T) {
    const p = sampleCurve(g.curve, t);
    return { t, d: p.d, v: p.v, opacity: 1, phase: 'running' };
  }
  // Past the finish: keep running, slowing gently from the finish speed (exponential decay), then fade.
  const end = sampleCurve(g.curve, T);
  const dt = t - T;
  const vF = Math.max(end.v, 0);
  const d = g.distanceM + vF * GHOST_COAST_TAU_S * (1 - Math.exp(-dt / GHOST_COAST_TAU_S));
  const v = vF * Math.exp(-dt / GHOST_COAST_TAU_S);
  const opacity =
    dt <= GHOST_FADE_START_S ? 1 : dt >= GHOST_FADE_END_S ? 0 : 1 - (dt - GHOST_FADE_START_S) / (GHOST_FADE_END_S - GHOST_FADE_START_S);
  return { t, d, v, opacity, phase: opacity > 0 ? 'coasting' : 'gone' };
}

/** Time at which the ghost reaches distance d (inverse of ghostStateAt.d, including the coast). */
export function ghostTimeAtDistance(g: Ghost, d: number): number | null {
  if (d <= 0) {
    if (g.startType === 'flying') {
      const v = entrySpeed(g);
      return v > 0 ? d / v : null;
    }
    return 0;
  }
  if (d <= g.distanceM) return timeAtDistance(g.curve, d);
  const vF = Math.max(sampleCurve(g.curve, g.finishTimeS).v, 0);
  const extra = d - g.distanceM;
  const maxExtra = vF * GHOST_COAST_TAU_S;
  if (extra >= maxExtra) return null;
  return g.finishTimeS - GHOST_COAST_TAU_S * Math.log(1 - extra / maxExtra);
}

export interface Gap {
  /** d_ghost(t) − d_runner(t). Positive: the ghost is ahead (runner behind). */
  distanceM: number;
  /** t_runner(d) − t_ghost(d) at the runner's current distance. Positive: the runner is slower. */
  timeS: number | null;
  runnerAhead: boolean;
}

/** Gaps between a runner at (t, dRunner) and a ghost. */
export function gapAt(g: Ghost, t: number, dRunner: number): Gap {
  const s = ghostStateAt(g, t);
  const distanceM = s.d - dRunner;
  const tg = ghostTimeAtDistance(g, dRunner);
  const timeS = tg === null ? null : t - tg;
  const runnerAhead = timeS !== null ? timeS < 0 : distanceM < 0;
  return { distanceM, timeS, runnerAhead };
}

export function formatGapDistance(m: number): string {
  const s = m >= 0 ? '+' : '−';
  return `${s}${Math.abs(m).toFixed(2)} m`;
}

export function formatGapTime(s: number | null): string {
  if (s === null) return '—';
  const sign = s >= 0 ? '+' : '−';
  return `${sign}${Math.abs(s).toFixed(2)} s`;
}
