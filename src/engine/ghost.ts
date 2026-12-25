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

/** How often a gap shown during playback changes, s. Digits that change on every frame cannot be read. */
export const GAP_TICK_S = 0.2;

/**
 * The moment whose gap is shown at time t: the nearest of a fixed series of moments, at most 0.1 s away. The series
 * passes through the runner's finish T, so the final gap is exact, and stays there: the race is over, and how the two
 * slow down afterwards is made up (the slower of them would soon be shown ahead). Depends on t only, so stepping back
 * to a frame shows what playing to it showed.
 */
export function gapMoment(t: number, T: number): number {
  return Math.max(0, T + Math.min(0, Math.round((t - T) / GAP_TICK_S)) * GAP_TICK_S);
}

export function formatGapDistance(m: number, decimals = 2): string {
  const n = Math.abs(m).toFixed(decimals);
  return `${m >= 0 || Number(n) === 0 ? '+' : '−'}${n} m`;
}

/** Nothing to tell apart at the precision shown: neither ahead nor behind (the sign alone would flicker). */
export const isLevel = (g: Gap): boolean => Math.abs(g.distanceM) < 0.05 && (g.timeS === null || Math.abs(g.timeS) < 0.005);

/** The gap for a label that moves with the ghost: always equally wide, distance in steps of 0.1 m. */
export function gapLabel(g: Gap): { full: string; short: string } {
  const d = formatGapDistance(g.distanceM, 1).padStart(7);
  return { full: `${d} · ${formatGapTime(g.timeS).padStart(7)} est.`, short: `${d} est.` };
}

export function formatGapTime(s: number | null): string {
  if (s === null) return '—';
  const n = Math.abs(s).toFixed(2);
  return `${s >= 0 || Number(n) === 0 ? '+' : '−'}${n} s`;
}

/** Half-width (s) of the window that decides what counts as slow, and the time over which a start or finish that
 *  does not fit is spread. */
const STEADY_WINDOW_S = 1.2;
const STEADY_PIN_S = 1.5;

/**
 * The same run without the shivers of the tracker, for drawing and for live gaps.
 *
 * The distances of a tracked run carry a few centimetres to decimetres of box noise. In a record that hardly
 * matters, but a ghost that follows them surges: the measured 100 m runs jump between 7 and 14 m/s within a tenth
 * of a second, which no runner does. The speed of the record is already measured over a second (kinematics), so the
 * drawn distance is that speed added up, plus the slow part of what is left over. It starts at 0 and passes the
 * finish exactly at the recorded time. A curve that is smooth already comes back unchanged.
 */
export function steadyCurve(curve: readonly CurvePoint[], distanceM: number): CurvePoint[] {
  const n = curve.length;
  if (n < 3) return [...curve];
  const T = curve[n - 1].t;
  const sum = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) sum[i] = sum[i - 1] + 0.5 * (curve[i].v + curve[i - 1].v) * (curve[i].t - curve[i - 1].t);
  const left = curve.map((p, i) => p.d - sum[i]);
  // Local straight line (tricube weights): follows a slope to the very ends.
  const slow = curve.map((p, i) => {
    let w0 = 0;
    let w1 = 0;
    let w2 = 0;
    let y0 = 0;
    let y1 = 0;
    const add = (j: number) => {
      const x = curve[j].t - p.t;
      const u = Math.abs(x) / STEADY_WINDOW_S;
      if (u >= 1) return false;
      const w = (1 - u ** 3) ** 3;
      w0 += w;
      w1 += w * x;
      w2 += w * x * x;
      y0 += w * left[j];
      y1 += w * x * left[j];
      return true;
    };
    for (let j = i; j >= 0 && add(j); j--);
    for (let j = i + 1; j < n && add(j); j++);
    const det = w0 * w2 - w1 * w1;
    return det > 1e-12 * w0 * w0 ? (w2 * y0 - w1 * y1) / det : y0 / w0;
  });
  const startOff = -(sum[0] + slow[0]);
  const endOff = distanceM - (sum[n - 1] + slow[n - 1]);
  // Never longer than the run (a 10 m fly takes 1 s): each end must be free of what is done to the other.
  const pin = Math.min(STEADY_PIN_S, T - curve[0].t);
  const ease = (s: number) => (s >= pin ? 0 : (1 - s / pin) ** 2);
  let last = -Infinity;
  const d = curve.map((p, i) => (last = Math.max(last, sum[i] + slow[i] + startOff * ease(p.t - curve[0].t) + endOff * ease(T - p.t))));
  return curve.map((p, i) => ({ t: p.t, d: d[i], v: p.v }));
}
