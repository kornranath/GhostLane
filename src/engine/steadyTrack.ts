// The tracked runner as shown during playback: box and torso point without the shivers of the detector. Pure TS.
//
// A detector's box is drawn afresh on every frame: arms and legs in or out, a neighbour's elbow, half a shadow. On
// real clips its width goes from 57 to 112 px and back between neighbouring frames while the runner glides. The
// measurement copes with that (measure.ts smooths distances); a box drawn from it trembles.
//
// Smoothing happens in viewing directions fixed to the ground, not in pixels: a hand-held camera shakes the picture,
// and a box smoothed in pixels would not follow. Every value is fitted from both sides in time (never from the past
// only), so it does not lag behind the runner, and depends on the moment only, not on how playback got there.

import { apply, distort, mul, transpose, undistort, type Vec3 } from './cameraPath';
import type { KeyframeEdits } from './keyframes';
import { mad } from './numeric';
import { poseAt } from './trackCamera';
import type { Box, TrackPoint } from './tracker';
import type { PoseSample } from './trackingPipeline';

export interface SteadyView {
  box: Box | null;
  torso: { x: number; y: number };
  /** 1 while the runner is seen, 0 well inside a gap, in between around its ends. */
  seen: number;
  /** The same for the box. The coach's keyframes place the torso only: away from detections there is no box. */
  boxSeen: number;
}

export interface SteadyTrack {
  /**
   * Null outside the tracked stretch.
   * @param t       time of the frame shown (its camera)
   * @param taken   when its picture was taken; differs from t in footage with repeated frames
   */
  at(t: number, taken?: number): SteadyView | null;
}

/** Half-width of the fit, real seconds: a little over one stride, so that arms and legs average out. */
const HALF_WIDTH_S = 0.4;
/** The camera's motion is not known: pixels then shake with the camera, and only a short fit follows. */
const HALF_WIDTH_UNKNOWN_CAMERA_S = 0.15;
/** At least this many points in a fit. */
const MIN_POINTS = 7;
/** Fewer points than this within a half-width (itself included): none of them is dropped as a blunder. */
const ALONE_BELOW = 4;
/** So many sightings in a row on the same side of the fit agree with each other: the runner is there, the fit is wrong.
 *  Unless they are back on it within this part of a half-width (0.2 s): nobody jumps aside and back so fast, but
 *  a box does, onto a neighbour or half a body. */
const AGREE = 3;
const JUMP = 0.55;
/** Rounds before anybody is believed against the fit: at first a blunder pulls it off its good neighbours. */
const SETTLED = 3;
/** The coach's keyframes against the detector's points. */
const MANUAL_WEIGHT = 400;
/** The runner counts as seen up to SEEN_FULL_S from a detection, and no more from SEEN_NONE_S (real seconds). */
const SEEN_FULL_S = 0.075;
const SEEN_NONE_S = 0.3;

interface Series {
  t: number[];
  y: number[];
  w: number[];
}

/** Weighted local polynomial (tricube) at time t; the window widens where points are few. */
function fitAt(s: Series, t: number, half: number, quadratic: boolean): number {
  const n = s.t.length;
  if (n === 1) return s.y[0];
  // Distance to the MIN_POINTS-th nearest point: changes continuously with t, so the fit does too.
  let lo = 0;
  let hi = n - 1;
  while (hi - lo + 1 > MIN_POINTS) {
    if (t - s.t[lo] > s.t[hi] - t) lo++;
    else hi--;
  }
  const h = Math.max(half, 1.2 * Math.max(t - s.t[lo], s.t[hi] - t));
  // Normal equations in u = (time − t)/h, slightly damped so that one-sided windows stay calm.
  const m = [0, 0, 0, 0, 0];
  const b = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const u = (s.t[i] - t) / h;
    if (u >= 1) break;
    if (u <= -1) continue;
    const w = s.w[i] * (1 - Math.abs(u) ** 3) ** 3;
    let p = w;
    for (let k = 0; k < 5; k++) {
      m[k] += p;
      if (k < 3) b[k] += p * s.y[i];
      p *= u;
    }
  }
  if (m[0] < 1e-9) return s.y[Math.abs(s.t[lo] - t) < Math.abs(s.t[hi] - t) ? lo : hi];
  const a11 = m[2] + 1e-4 * m[0];
  if (!quadratic) return (b[0] * a11 - b[1] * m[1]) / (m[0] * a11 - m[1] * m[1]);
  const a22 = m[4] + 2e-3 * m[0];
  const det = m[0] * (a11 * a22 - m[3] * m[3]) - m[1] * (m[1] * a22 - m[3] * m[2]) + m[2] * (m[1] * m[3] - a11 * m[2]);
  return (b[0] * (a11 * a22 - m[3] * m[3]) - m[1] * (b[1] * a22 - m[3] * b[2]) + m[2] * (b[1] * m[3] - a11 * b[2])) / det;
}

/** A smooth function through noisy points with blunders: weights from the misfit (LOWESS), then a plain fit. */
function smoother(t: number[], y: number[], base: number[], half: number, quadratic: boolean): (t: number) => number {
  const s: Series = { t, y, w: [...base] };
  // A point with hardly anybody around it cannot be told from a blunder, and it is all there is to go by.
  const trusted = t.map((ti, i) => base[i] > 1 || t.filter((q) => Math.abs(q - ti) < half).length < ALONE_BELOW);
  for (let round = 0; round < SETTLED + 6; round++) {
    const off = t.map((ti, i) => y[i] - fitAt(s, ti, half, quadratic));
    const lim = 4 * Math.max(1e-9, mad(off));
    for (let i = 0, from = 0; i <= off.length; i++) {
      const out = i < off.length && Math.abs(off[i]) > 0.8 * lim;
      if (out && i > from && Math.sign(off[i]) === Math.sign(off[i - 1])) continue;
      const jump = from > 0 && i < off.length && t[i - 1] - t[from] < JUMP * half;
      if (round >= SETTLED && i - from >= AGREE && !jump) trusted.fill(true, from, i);
      from = out ? i : i + 1;
    }
    s.w = off.map((o, i) => (trusted[i] ? base[i] : base[i] * Math.max(1e-4, 1 - Math.min(1, Math.abs(o) / lim) ** 2) ** 2));
  }
  // Blunders out altogether, so that a fit never rests on them where points are few.
  const keep = s.w.map((_, i) => i).filter((i) => s.w[i] >= 0.05 * base[i]);
  const good: Series = keep.length >= MIN_POINTS ? { t: keep.map((i) => t[i]), y: keep.map((i) => y[i]), w: keep.map((i) => s.w[i]) } : s;
  // The window changes its pace where points come and go: a short average takes the kinks out.
  const step = 0.08 * half;
  return (at) => [1, 4, 6, 4, 1].reduce((a, w, k) => a + (w / 16) * fitAt(good, at + (k - 2) * step, half, quadratic), 0);
}

export interface SteadyInput {
  points: readonly TrackPoint[];
  edits: KeyframeEdits;
  frameTime: (frame: number) => number;
  /** When a frame's picture was taken (default: frameTime). */
  takenAt?: (frame: number) => number;
  /** Camera path the points were tracked with; empty when it stood still or is not known. */
  poses: readonly PoseSample[];
  k1: number;
  width: number;
  height: number;
  slowMo: number;
  /** The camera may have moved, and without poses nobody knows how. */
  unknownCamera?: boolean;
}

export function steadyTrack(inp: SteadyInput): SteadyTrack | null {
  const { poses, k1, width, height, slowMo } = inp;
  const cx = width / 2;
  const cy = height / 2;
  const ref = poses.length ? poses[poses.length >> 1].R : null;
  const cache = new Map<number, { R: ReturnType<typeof transpose>; f: number }>();
  const view = (t: number) => {
    let c = cache.get(t);
    if (!c) {
      const p = poseAt(poses, t);
      c = { R: mul(p.R, transpose(ref!)), f: p.f };
      if (cache.size > 4000) cache.clear();
      cache.set(t, c);
    }
    return c;
  };
  /** Pixel → direction in the frame of the middle pose (azimuth, elevation), or the pixel itself. */
  const into = (x: number, y: number, t: number): [number, number] => {
    if (!ref) return [x, y];
    const { R, f } = view(t);
    const u = undistort(x, y, k1, width, height);
    const r = apply(transpose(R), [(u.x - cx) / f, (u.y - cy) / f, 1] as Vec3);
    return [Math.atan2(r[0], r[2]), Math.atan2(r[1], Math.hypot(r[0], r[2]))];
  };
  const back = (a: number, e: number, t: number): { x: number; y: number } | null => {
    if (!ref) return { x: a, y: e };
    const { R, f } = view(t);
    const q = apply(R, [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)] as Vec3);
    if (q[2] < 0.05) return null;
    return distort(cx + (f * q[0]) / q[2], cy + (f * q[1]) / q[2], k1, width, height);
  };
  const scale = (t: number) => (ref ? view(t).f : 1);

  const deleted = new Set(inp.edits.deleted);
  const manual = new Map(inp.edits.manual.map((m) => [m.frame, m]));
  const boxes = inp.points.filter((p) => !deleted.has(p.frame)).sort((a, b) => a.t - b.t);
  const torsos = [
    ...boxes.filter((p) => !manual.has(p.frame)).map((p) => ({ t: p.t, tc: p.tc ?? p.t, ...p.torso, w: 1 })),
    ...inp.edits.manual.map((m) => ({ t: inp.frameTime(m.frame), tc: (inp.takenAt ?? inp.frameTime)(m.frame), x: m.x, y: m.y, w: MANUAL_WEIGHT })),
  ].sort((a, b) => a.t - b.t);
  if (torsos.length < 2) return null;

  const half = (inp.unknownCamera && !ref ? HALF_WIDTH_UNKNOWN_CAMERA_S : HALF_WIDTH_S) * slowMo;
  const make = (t: number[], y: number[], w: number[], quadratic: boolean) => smoother(t, y, w, half, quadratic);
  const tt = torsos.map((p) => p.tc);
  const td = torsos.map((p) => into(p.x, p.y, p.t));
  const tw = torsos.map((p) => p.w);
  const torsoA = make(tt, td.map((d) => d[0]), tw, true);
  const torsoE = make(tt, td.map((d) => d[1]), tw, true);
  let boxOf: ((t: number) => { a: number; e: number; w: number; h: number }) | null = null;
  if (boxes.length >= 2) {
    const bt = boxes.map((p) => p.tc ?? p.t);
    const bd = boxes.map((p) => into(p.box.x + p.box.w / 2, p.box.y + p.box.h / 2, p.t));
    const one = boxes.map(() => 1);
    const a = make(bt, bd.map((d) => d[0]), one, true);
    const e = make(bt, bd.map((d) => d[1]), one, true);
    const w = make(bt, boxes.map((p) => Math.log(p.box.w / scale(p.t))), one, false);
    const h = make(bt, boxes.map((p) => Math.log(p.box.h / scale(p.t))), one, false);
    boxOf = (t) => ({ a: a(t), e: e(t), w: Math.exp(w(t)), h: Math.exp(h(t)) });
  }

  const t0 = tt[0];
  const t1 = tt[tt.length - 1];
  const tb = boxes.map((p) => p.tc ?? p.t);
  const full = SEEN_FULL_S * slowMo;
  const none = SEEN_NONE_S * slowMo;
  const near = (times: readonly number[], t: number) => {
    let away = Infinity;
    for (const q of times) away = Math.min(away, Math.abs(q - t));
    const u = Math.max(0, Math.min(1, (away - full) / (none - full)));
    return 1 - u * u * (3 - 2 * u);
  };
  return {
    at(shown, taken = shown) {
      const t = taken;
      if (t < t0 - none || t > t1 + none) return null;
      const seen = near(tt, t);
      const boxSeen = near(tb, t);
      // While fading out past the ends: straight on, not along the curve of the last fit.
      const te = Math.max(t0, Math.min(t1, t));
      const ds = 0.04 * slowMo * (t > t1 ? -1 : 1);
      const on = (f: (t: number) => number) => (te === t ? f(t) : f(te) + ((f(te + ds) - f(te)) / ds) * (t - te));
      const torso = back(on(torsoA), on(torsoE), shown);
      if (!torso) return null;
      const b = boxOf && boxSeen > 0 ? { p: boxOf(te), q: boxOf(te + ds) } : null;
      const c = b && back(b.p.a + ((b.q.a - b.p.a) / ds) * (t - te), b.p.e + ((b.q.e - b.p.e) / ds) * (t - te), shown);
      const k = scale(shown);
      return { torso, seen, boxSeen, box: b && c ? { x: c.x - (b.p.w * k) / 2, y: c.y - (b.p.h * k) / 2, w: b.p.w * k, h: b.p.h * k } : null };
    },
  };
}
