// A second, closer look at the frames in which the chosen runner was not found: the whole-field search sees them small
// or runs them into a neighbour, while a window around the place they must be shows them larger. A reading is taken only
// where the runner's neighbours in time say it should be, so a hole stays a hole rather than becoming somebody else.

import type { Detection } from './tracker';
import type { TrackPoint } from './tracker';

type Pt = { x: number; y: number };

export interface SecondLookInput {
  /** The chosen runner, sorted by frame. */
  points: readonly TrackPoint[];
  /** Everybody followed, to leave a neighbour's reading to the neighbour. */
  pack: readonly (readonly TrackPoint[])[];
  /** Frames worth having a reading in. */
  frames: readonly number[];
  /** The frames of the race itself (start to finish), to tell whether enough of it has been read. */
  race: readonly number[];
  pts: readonly number[];
  slowMo: number;
  /** Where a point of the background in the picture of frame `from` is in the picture of frame `to`. */
  warp: (from: number, to: number) => (p: Pt) => Pt;
  detections: (frame: number, window: { x: number; y: number; w: number; h: number }) => Promise<Detection[]>;
  onProgress?: (done: number, total: number) => void;
}

/** A hole is filled from readings at most this far apart (real seconds). */
const MAX_HOLE_S = 0.5;
/** Past the ends of the track: the next reading may be this far from the last one, and the motion is taken from two
 *  readings at least this far apart. */
const END_REACH_S = 0.15;
const END_BASE_S = 0.1;
/** How far a reading may lie from the expected torso, in body heights, and how much its height may differ. */
const REACH = 0.16;
const HEIGHT = [0.7, 1.4];
/** The body-point model often fails on a blurred or half-hidden runner whose box is found. Such a box counts only if it
 *  is very nearly the expected one: the middle within this many body heights, the height within these factors. */
const BOX_REACH = 0.12;
const BOX_HEIGHT = [0.8, 1.25];
/** Window sizes tried, as multiples of the box, until one shows the body points: what the detector and the pose model
 *  find changes with scale and framing. */
const WINDOWS = [2, 3, 5];
/** More sizes, only while too little of the race has been read (on the broadcast clip they take it from 88 to 93 %).
 *  Not used otherwise: the few readings they add to a well-read clip are poor ones, and one near the finish is enough to
 *  turn its splits into `model est.`. */
const MORE_WINDOWS = [1.4, 4, 7];
const ENOUGH = 0.9;

export async function secondLook(input: SecondLookInput): Promise<TrackPoint[]> {
  const { points, pts, slowMo } = input;
  const have = new Set(points.map((p) => p.frame));
  const others = input.pack.filter((t) => !t.some((p) => points.includes(p)));
  const holes = input.frames.filter((f) => !have.has(f) && points.length > 1 && f > points[0].frame && f < points[points.length - 1].frame);
  const found = new Map<number, TrackPoint>();
  const read = new Set([...have]);
  const tooLittle = () => input.race.filter((f) => read.has(f)).length < ENOUGH * input.race.length;
  let done = 0;
  const look = async (f: number, sizes: readonly number[]) => {
    let a: TrackPoint;
    let b: TrackPoint;
    if (f > points[0].frame && f < points[points.length - 1].frame) {
      const after = points.findIndex((p) => p.frame > f);
      a = points[after - 1];
      b = points[after];
      if ((pts[b.frame] - pts[a.frame]) / slowMo > MAX_HOLE_S) return;
    } else {
      // Before the first or after the last reading: carried on from the nearest one and one a little further in, which
      // includes what has just been found out here.
      const all = [...points, ...found.values()].sort((p, q) => p.frame - q.frame);
      const late = f > points[0].frame;
      const near = late ? all[all.length - 1] : all[0];
      const inner = (late ? [...all].reverse() : all).find((p) => Math.abs(pts[p.frame] - pts[near.frame]) / slowMo >= END_BASE_S);
      if (!inner || Math.abs(pts[f] - pts[near.frame]) / slowMo > END_REACH_S) return;
      [a, b] = late ? [inner, near] : [near, inner];
    }
    const u = (pts[f] - pts[a.frame]) / (pts[b.frame] - pts[a.frame]);
    const wa = input.warp(a.frame, f);
    const wb = input.warp(b.frame, f);
    const mix = (p: Pt, q: Pt) => ({ x: p.x + u * (q.x - p.x), y: p.y + u * (q.y - p.y) });
    const torso = mix(wa(a.torso), wb(b.torso));
    const corner = mix(wa(a.box), wb(b.box));
    const w = a.box.w + u * (b.box.w - a.box.w);
    const h = a.box.h + u * (b.box.h - a.box.h);
    const away = (p: Pt) => Math.hypot(p.x - torso.x, p.y - torso.y);
    // Where the torso sits in the box, carried over to a box without body points.
    const inBox = { x: (torso.x - corner.x) / w, y: (torso.y - corner.y) / h };
    const boxTorso = (d: Detection) => ({ x: d.box.x + inBox.x * d.box.w, y: d.box.y + inBox.y * d.box.h });
    const off = (d: Detection) => Math.hypot(d.box.x + d.box.w / 2 - corner.x - w / 2, d.box.y + d.box.h / 2 - corner.y - h / 2);
    const theirs = (p: Pt) =>
      others.some((t) => {
        const q = t.find((o) => o.frame === f);
        return !!q && Math.hypot(q.torso.x - p.x, q.torso.y - p.y) < away(p);
      });
    let best: Detection | null = null;
    let plain: Detection | null = null;
    for (const k of sizes) {
      const window = { x: corner.x + (w * (1 - k)) / 2, y: corner.y + (h * (1 - k / 1.4)) / 2, w: w * k, h: (h * k) / 1.4 };
      for (const d of await input.detections(f, window)) {
        if (d.torso && d.box.h >= HEIGHT[0] * h && d.box.h <= HEIGHT[1] * h && away(d.torso) <= REACH * h) {
          if (!theirs(d.torso) && (!best || away(d.torso) < away(best.torso!))) best = d;
        } else if (!d.torso && d.box.h >= BOX_HEIGHT[0] * h && d.box.h <= BOX_HEIGHT[1] * h && off(d) <= BOX_REACH * h) {
          if (!theirs(boxTorso(d)) && (!plain || off(d) < off(plain))) plain = d;
        }
      }
      if (best) break;
    }
    const inside = f > points[0].frame && f < points[points.length - 1].frame;
    const d = best ?? (inside ? plain : null);
    if (!d) return;
    const at = d.torso ?? boxTorso(d);
    // A box without body points is shown but not measured, so it does not count as read.
    if (d.torso) read.add(f);
    found.set(f, { frame: f, t: pts[f], box: d.box, torso: at, footY: d.footY ?? d.box.y + d.box.h, source: 'detect', cost: away(at) / h, ...(d.torso ? {} : { boxOnly: true as const }) });
  };
  for (const f of holes) {
    input.onProgress?.(++done, holes.length);
    await look(f, WINDOWS);
  }
  // Then outwards from both ends, nearest first.
  if (points.length > 1) {
    const first = points[0].frame;
    const last = points[points.length - 1].frame;
    for (const f of input.frames.filter((g) => g > last)) await look(f, WINDOWS);
    for (const f of input.frames.filter((g) => g < first).reverse()) await look(f, WINDOWS);
  }
  if (tooLittle()) for (const f of holes) if (!read.has(f)) await look(f, MORE_WINDOWS);
  return [...found.values()].sort((p, q) => p.frame - q.frame);
}
