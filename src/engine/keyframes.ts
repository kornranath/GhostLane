// Torso keyframes: tracked points merged with the coach's edits (brief §4.2: drag, add or delete torso
// keyframes at any frame; gaps filled by monotone cubic PCHIP interpolation). Pure TS.

import type { TrackPoint } from './tracker';
import { pchip } from './kinematics';
import { median } from './numeric';

export interface ManualKeyframe {
  frame: number;
  x: number;
  y: number;
}

export interface KeyframeEdits {
  manual: ManualKeyframe[];
  /** Tracked frames the coach deleted. */
  deleted: number[];
}

export interface TorsoSample {
  frame: number;
  t: number;
  /** When the picture was really taken (differs from t only in footage that repeats frames). */
  tc: number;
  x: number;
  y: number;
  /** Box height in pixels (null for manual keyframes without a nearby box). */
  h: number | null;
  /** Top of the box, pixels. */
  top: number | null;
  footY: number | null;
  manual: boolean;
}

export interface TorsoSeries {
  samples: TorsoSample[];
  tMin: number;
  tMax: number;
  x(t: number): number;
  y(t: number): number;
  /** Box height, interpolated from tracked samples only (NaN when none). */
  h(t: number): number;
  footY(t: number): number;
}

/** Merge tracked points with edits: manual keyframes replace any tracked point at that frame. */
export function mergeKeyframes(points: readonly TrackPoint[], edits: KeyframeEdits, frameTime: (f: number) => number): TorsoSample[] {
  const deleted = new Set(edits.deleted);
  const manualFrames = new Map(edits.manual.map((m) => [m.frame, m]));
  const out: TorsoSample[] = [];
  for (const p of points) {
    if (deleted.has(p.frame) || manualFrames.has(p.frame)) continue;
    out.push({ frame: p.frame, t: p.t, tc: p.tc ?? p.t, x: p.torso.x, y: p.torso.y, h: p.box.h, top: p.box.y, footY: p.footY, manual: false });
  }
  for (const m of edits.manual) out.push({ frame: m.frame, t: frameTime(m.frame), tc: frameTime(m.frame), x: m.x, y: m.y, h: null, top: null, footY: null, manual: true });
  return out.sort((a, b) => a.t - b.t);
}

export function buildTorsoSeries(samples: readonly TorsoSample[]): TorsoSeries | null {
  if (samples.length < 2) return null;
  const ts = samples.map((s) => s.t);
  const fx = pchip(ts, samples.map((s) => s.x));
  const fy = pchip(ts, samples.map((s) => s.y));
  const withH = samples.filter((s) => s.h !== null);
  const fh = withH.length >= 2 ? pchip(withH.map((s) => s.t), withH.map((s) => s.h!)) : () => NaN;
  const withF = samples.filter((s) => s.footY !== null);
  const ff = withF.length >= 2 ? pchip(withF.map((s) => s.t), withF.map((s) => s.footY!)) : () => NaN;
  return { samples: [...samples], tMin: ts[0], tMax: ts[ts.length - 1], x: fx, y: fy, h: fh, footY: ff };
}

/**
 * Drop tracked samples whose track distance jumps away from their neighbours (a box around two people, a lost
 * leg). Each is compared with a straight line through the samples within ±0.35 s (real time), fitted by median
 * slopes. Coach keyframes always stay.
 */
export function rejectOutliers(samples: readonly TorsoSample[], distanceOf: (s: TorsoSample) => number, slowMo: number): TorsoSample[] {
  const WINDOW_S = 0.35;
  const MIN_M = 0.5;
  const d = samples.map(distanceOf);
  const off = samples.map((s, i) => {
    const near: number[] = [];
    for (let j = 0; j < samples.length; j++) if (j !== i && Math.abs(samples[j].tc - s.tc) <= WINDOW_S * slowMo && Number.isFinite(d[j])) near.push(j);
    if (near.length < 4) return 0;
    const slopes: number[] = [];
    for (let a = 0; a < near.length; a++) for (let b = a + 1; b < near.length; b++) if (samples[near[b]].tc > samples[near[a]].tc) slopes.push((d[near[b]] - d[near[a]]) / (samples[near[b]].tc - samples[near[a]].tc));
    const v = median(slopes);
    return d[i] - median(near.map((j) => d[j] + v * (s.tc - samples[j].tc)));
  });
  const spread = 1.4826 * median(off.map(Math.abs));
  const limit = Math.max(MIN_M, 4 * spread);
  return samples.filter((s, i) => s.manual || (Number.isFinite(d[i]) && Math.abs(off[i]) <= limit));
}
