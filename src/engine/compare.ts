// Two runs side by side, and what a coach reads out of one: phases, steps, the time a stadium clock would show. Pure TS.

import type { CurvePoint } from '../types';
import { distanceAtTime, runStats, timeAtDistance } from './kinematics';

export interface SplitGap {
  distanceM: number;
  /** Time of this run at the mark, and of the other one; s. */
  timeS: number;
  otherS: number;
  /** This run − the other one so far (negative: this run is ahead). */
  gapS: number;
  /** Won (negative) or lost since the mark before. */
  changeS: number;
}

/** Where a run was won or lost against another one over the same distance. */
export function compareSplits(run: readonly CurvePoint[], other: readonly CurvePoint[], distances: readonly number[]): SplitGap[] {
  const out: SplitGap[] = [];
  let last = 0;
  for (const distanceM of distances) {
    const timeS = timeAtDistance(run, distanceM);
    const otherS = timeAtDistance(other, distanceM);
    if (timeS === null || otherS === null) continue;
    const gapS = timeS - otherS;
    out.push({ distanceM, timeS, otherS, gapS, changeS: gapS - last });
    last = gapS;
  }
  return out;
}

/** The time gap all along the track, every `stepM` metres. */
export function gapAlong(run: readonly CurvePoint[], other: readonly CurvePoint[], distanceM: number, stepM = 1): { d: number; gapS: number }[] {
  const n = Math.max(1, Math.round(distanceM / stepM));
  return Array.from({ length: n + 1 }, (_, i) => (i * distanceM) / n).flatMap((d) => {
    if (d === 0) return [{ d: 0, gapS: 0 }];
    const a = timeAtDistance(run, d);
    const b = timeAtDistance(other, d);
    return a === null || b === null ? [] : [{ d, gapS: a - b }];
  });
}

export interface RacePhases {
  /** Time to 30 m (null for shorter races). */
  to30S: number | null;
  peakMps: number;
  peakAtM: number;
  /** Stretch run at 95 % of the peak speed or more, m. */
  nearPeakFromM: number;
  nearPeakToM: number;
  /** Speed lost from the peak to the finish, share of the peak. */
  fadeShare: number;
}

export function racePhases(curve: readonly CurvePoint[], distanceM: number): RacePhases | null {
  if (curve.length < 3) return null;
  const s = runStats(curve, distanceM);
  if (!(s.peakSpeedMps > 0)) return null;
  const top = curve.reduce((best, p, i) => (p.v > curve[best].v ? i : best), 0);
  const near = (p: CurvePoint) => p.v >= 0.95 * curve[top].v;
  let a = top;
  let b = top;
  while (a > 0 && near(curve[a - 1])) a--;
  while (b < curve.length - 1 && near(curve[b + 1])) b++;
  return {
    to30S: distanceM >= 30 ? timeAtDistance(curve, 30) : null,
    peakMps: s.peakSpeedMps,
    peakAtM: s.peakAtM,
    nearPeakFromM: curve[a].d,
    nearPeakToM: Math.min(distanceM, curve[b].d),
    fadeShare: Math.max(0, 1 - curve[curve.length - 1].v / curve[top].v),
  };
}

/** From the gun to the first visible movement when nobody measured it, s: what sprinters typically take, and how much it varies. */
export const TYPICAL_REACTION_S = 0.16;
export const TYPICAL_REACTION_SIGMA_S = 0.04;

/**
 * What a clock started by the gun would show. This app counts from the first movement, so its times are shorter than
 * official ones by the reaction time.
 */
export function gunTime(totalS: number, uncertaintyS: number, reactionS?: number): { timeS: number; uncertaintyS: number; assumed: boolean } {
  const assumed = reactionS === undefined;
  return { timeS: totalS + (reactionS ?? TYPICAL_REACTION_S), uncertaintyS: Math.hypot(uncertaintyS, assumed ? TYPICAL_REACTION_SIGMA_S : 0), assumed };
}

export interface StepStats {
  steps: number;
  /** Mean step length, m, and rate, steps per second. */
  lengthM: number;
  ratePerS: number;
  /** Step length ÷ body height. */
  lengthPerHeight: number;
}

/** From the number of steps over the whole distance (half steps are fine). */
export function stepsFromCount(steps: number, distanceM: number, timeS: number, heightM: number): StepStats | null {
  if (!(steps > 0 && distanceM > 0 && timeS > 0)) return null;
  const lengthM = distanceM / steps;
  return { steps, lengthM, ratePerS: steps / timeS, lengthPerHeight: lengthM / heightM };
}

/**
 * From ground contacts marked on the video (race times, s): between the first and the last one.
 * Null with fewer than three: two marks a frame off each would tell nothing.
 */
export function stepsFromContacts(contacts: readonly number[], curve: readonly CurvePoint[], heightM: number): (StepStats & { fromM: number; toM: number }) | null {
  const end = curve.length ? curve[curve.length - 1].t : 0;
  const t = [...new Set(contacts)].filter((x) => x >= 0 && x <= end).sort((a, b) => a - b);
  if (t.length < 3) return null;
  const fromM = distanceAtTime(curve, t[0]);
  const toM = distanceAtTime(curve, t[t.length - 1]);
  const s = stepsFromCount(t.length - 1, toM - fromM, t[t.length - 1] - t[0], heightM);
  return s && { ...s, fromM, toM };
}
