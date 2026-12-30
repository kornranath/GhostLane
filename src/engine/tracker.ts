// Runner tracking by detection association (brief §4.2). Pure TS. Detections come from MediaPipe in the
// worker, or from the synthetic demo's ground truth. Identity is the one the coach tapped; association
// uses IoU against a constant-velocity prediction, box size and a colour histogram (follower.ts).

import { FOLLOWER_DEFAULTS, RunnerFollower, type FollowerOptions } from './follower';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Detection {
  box: Box;
  score: number;
  /** Torso point (hip–shoulder midpoint) from pose, if available. */
  torso?: { x: number; y: number };
  /** Lowest foot point (ground contact), if available. */
  footY?: number;
  /** Normalised colour histogram of the box contents (any fixed length). */
  hist?: number[];
}

export interface TrackPoint {
  frame: number;
  /** Video time of the frame (seconds). */
  /** Timestamp of the frame in the file. */
  t: number;
  /** Estimated capture time, when it differs from t (footage with repeated frames). Use it for motion over time;
   *  use t to look up the camera pose. */
  tc?: number;
  box: Box;
  torso: { x: number; y: number };
  footY: number;
  source: 'detect' | 'manual';
  /** A box found without body points, its torso placed as in the neighbouring frames (secondLook.ts): shown, not measured. */
  boxOnly?: true;
  /** Association cost (lower is better), for confidence. */
  cost: number;
}

export interface FrameDetections {
  frame: number;
  t: number;
  dets: Detection[];
}

export const iou = (a: Box, b: Box): number => {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const u = a.w * a.h + b.w * b.h - inter;
  return u > 0 ? inter / u : 0;
};

const centre = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** Torso point when pose is unavailable: box centre line, ~42% down from the top. */
export function torsoFromBox(b: Box): { x: number; y: number } {
  return { x: b.x + b.w / 2, y: b.y + 0.42 * b.h };
}

export function histDistance(a?: number[], b?: number[]): number {
  if (!a || !b || a.length !== b.length) return 0;
  // Hellinger distance in [0, 1].
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.sqrt(Math.max(0, a[i]) * Math.max(0, b[i]));
  return Math.sqrt(Math.max(0, 1 - s));
}

export type TrackerOptions = Partial<FollowerOptions>;

/** Pick the detection the coach tapped: the box containing the point, else the nearest centre. */
export function pickSeed(dets: readonly Detection[], tap: { x: number; y: number }): Detection | null {
  if (dets.length === 0) return null;
  const inside = dets.filter((d) => tap.x >= d.box.x && tap.x <= d.box.x + d.box.w && tap.y >= d.box.y && tap.y <= d.box.y + d.box.h);
  const pool = inside.length ? inside : dets;
  let best = pool[0];
  let bd = Infinity;
  for (const d of pool) {
    const c = centre(d.box);
    const dd = Math.hypot(c.x - tap.x, c.y - tap.y) / Math.max(1, d.box.h);
    if (dd < bd) {
      bd = dd;
      best = d;
    }
  }
  return best;
}

function toPoint(fd: FrameDetections, d: Detection, cost: number): TrackPoint {
  return {
    frame: fd.frame,
    t: fd.t,
    box: d.box,
    torso: d.torso ?? torsoFromBox(d.box),
    footY: d.footY ?? d.box.y + d.box.h,
    source: 'detect',
    cost,
  };
}

/**
 * Associate detections frame to frame in one direction starting from a seed detection.
 * `frames` must be ordered in the direction of travel (ascending or descending frame index).
 */
function trackDirection(frames: readonly FrameDetections[], seed: TrackPoint, seedHist: number[] | undefined, opts: FollowerOptions): TrackPoint[] {
  const follower = new RunnerFollower(seed, seedHist, opts);
  const out: TrackPoint[] = [];
  for (const fd of frames) {
    const p = follower.update(fd.frame, fd.t, fd.dets);
    if (follower.lost) break;
    if (p) out.push(p);
    else follower.miss();
  }
  return out;
}

/**
 * Track the tapped runner across all frames (both directions from the seed frame).
 * Returns matched points sorted by frame; frames with no accepted detection are absent (gaps).
 */
export function trackRunner(frames: readonly FrameDetections[], seedFrame: number, tap: { x: number; y: number }, options: TrackerOptions = {}): TrackPoint[] {
  const opts = { ...FOLLOWER_DEFAULTS, ...options };
  const sorted = [...frames].sort((a, b) => a.frame - b.frame);
  const si = sorted.findIndex((f) => f.frame === seedFrame);
  if (si < 0) throw new Error('trackRunner: seed frame has no detections entry');
  const seedDet = pickSeed(sorted[si].dets, tap);
  if (!seedDet) return [];
  const seed = toPoint(sorted[si], seedDet, 0);
  const fwd = trackDirection(sorted.slice(si + 1), seed, seedDet.hist, opts);
  const back = trackDirection(sorted.slice(0, si).reverse(), seed, seedDet.hist, opts);
  return [...back.reverse(), seed, ...fwd];
}
