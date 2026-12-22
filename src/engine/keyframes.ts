// Torso keyframes: tracked points merged with the coach's edits (brief §4.2: drag, add or delete torso
// keyframes at any frame; gaps filled by monotone cubic PCHIP interpolation). Pure TS.

import type { TrackPoint } from './tracker';
import { pchip } from './kinematics';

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
  x: number;
  y: number;
  /** Box height in pixels (null for manual keyframes without a nearby box). */
  h: number | null;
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
    out.push({ frame: p.frame, t: p.t, x: p.torso.x, y: p.torso.y, h: p.box.h, footY: p.footY, manual: false });
  }
  for (const m of edits.manual) out.push({ frame: m.frame, t: frameTime(m.frame), x: m.x, y: m.y, h: null, footY: null, manual: true });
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
