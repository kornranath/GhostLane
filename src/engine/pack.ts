// Follows every runner of a race together (brief §4.2). Pure TS.
//
// Following one runner in a small window fails as soon as somebody else overlaps them: whoever is easier to see
// wins. Here everybody detected near the pack is explained at once, so a neighbour's detection belongs to the
// neighbour. Two things keep people apart in a panning shot:
//   · the camera only turns and zooms, so every viewing direction can be written in one fixed frame;
//   · runners keep to parallel lanes. Around the track's direction u, a runner's direction has an almost constant
//     angle psi (the lane), and tan of the other angle, s, is their distance along the track in units of the
//     camera's distance: it grows smoothly.
// (s, psi) needs no tapped lines. u is found from the detections themselves.

import type { Detection, TrackPoint } from './tracker';
import { histDistance, iou } from './tracker';
import { apply, cross, dot, normalise, transpose, undistort, type CameraPose, type Vec3 } from './cameraPath';
import { median } from './numeric';

export interface PackFrame {
  frame: number;
  /** Capture time (video seconds): used for motion. */
  t: number;
  pose: CameraPose;
  dets: Detection[];
}

export interface PackView {
  width: number;
  height: number;
  k1: number;
}

/** One reading of one person. */
interface Seen {
  i: number;
  t: number;
  d: Detection;
  torso: { x: number; y: number };
  ray: Vec3;
  /** Body height as an angle. */
  size: number;
  s: number;
  psi: number;
  /** The same two after removing what the whole pack does: its forward motion, and the bend common to all lanes. */
  x: number;
  y: number;
  /** Cosine of the angle from the perpendicular to the track. */
  c: number;
  /** Body height in units of s. */
  h: number;
  noise: number;
  /** Extra scatter across the lane while the pack rises from the blocks: not everybody rises at the same pace. */
  unrest: number;
  /** 1 while the pack rises from the blocks, 0 at speed. */
  rising: number;
  /** Readings of one frame that share a number are the same person read twice. */
  person: number;
}

/** Scatter of the torso point across the direction of view, body heights: from the pose, or guessed from the box. */
const NOISE = 0.07;
const BOX_NOISE = 0.12;
/** Speed relative to the pack, body heights per second. */
const DRIFT = 0.8;
const COLOUR_SIGMA = 0.22;
const SIZE_SIGMA = 0.16;
/** Cost of "not seen in this frame". Low on purpose: a missing reading is bridged, a neighbour's reading is a swap. */
const MISS = 7.5;
/** A box this much taller than the runner usually is holds two bodies. */
const FUSED = 1.3;

/** Axes across the track: e1 level and away from the camera (towards the runners), e2 completing the frame. */
function trackAxes(u: Vec3, towards: Vec3): { e1: Vec3; e2: Vec3 } {
  const a = normalise(cross(u, [0, -1, 0]));
  const e1: Vec3 = dot(a, towards) < 0 ? [-a[0], -a[1], -a[2]] : a;
  return { e1, e2: cross(e1, u) };
}

const colourDistance = (a?: number[], b?: number[]) => (a && b ? histDistance(a, b) : 0.3);

/** Minimum-cost assignment of rows to columns (rows ≤ columns), Jonker–Volgenant style. Returns column per row. */
export function assign(cost: readonly (readonly number[])[]): number[] {
  const n = cost.length;
  if (!n) return [];
  const m = cost[0].length;
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0);
  const way = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(Infinity);
    const used = new Array<boolean>(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const out = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j]) out[p[j] - 1] = j - 1;
  return out;
}

/** Short, safe chains of detections: nearest in direction, similar size and colour. */
function chains(all: readonly Seen[][]): Seen[][] {
  const done: Seen[][] = [];
  let open: Seen[][] = [];
  for (const seen of all) {
    if (!seen.length) continue;
    const used = new Set<Seen>();
    const next: Seen[][] = [];
    for (const T of open) {
      const a = T[T.length - 1];
      const b = T.length > 3 ? T[T.length - 4] : null;
      const dt = b ? (seen[0].t - a.t) / (a.t - b.t) : 0;
      const at = b ? normalise([0, 1, 2].map((k) => a.ray[k] + (a.ray[k] - b.ray[k]) * dt) as Vec3) : a.ray;
      let best: Seen | null = null;
      let be = 0.45;
      for (const q of seen) {
        if (used.has(q) || Math.abs(Math.log(q.size / a.size)) > 0.3) continue;
        const e = Math.acos(Math.min(1, dot(at, q.ray))) / a.size + 0.5 * colourDistance(a.d.hist, q.d.hist);
        if (e < be) {
          be = e;
          best = q;
        }
      }
      if (best) {
        used.add(best);
        T.push(best);
        next.push(T);
      } else if (seen[0].i - a.i <= 2) next.push(T); // missed for a frame or two
      else done.push(T);
    }
    for (const q of seen) if (!used.has(q)) next.push([q]);
    open = next;
  }
  return [...done, ...open];
}

/**
 * The track's direction: every runner keeps a constant angle around it and a constant true size. Seen from low down all
 * runners move in nearly one plane, and any direction in that plane keeps the angles constant: then the size decides.
 */
function trackDirection(sets: readonly Seen[][]): Vec3 | null {
  if (!sets.length) return null;
  const T0 = sets.reduce((a, b) => (b.length > a.length ? b : a));
  const towards = T0[T0.length >> 1].ray;
  const cost = (u: Vec3) => {
    const { e1, e2 } = trackAxes(u, towards);
    let sum = 0;
    let n = 0;
    for (const T of sets) {
      const step = Math.max(1, Math.floor(T.length / 24));
      const a: number[] = [];
      const z: number[] = [];
      const c: number[] = [];
      for (let i = 0; i < T.length; i += step) {
        const p = dot(T[i].ray, e1);
        const q = dot(T[i].ray, e2);
        const r = Math.hypot(p, q);
        if (p < 0.02 || r < 0.02) return Infinity;
        a.push(Math.atan2(q, p));
        c.push(r / T[i].size);
        z.push(Math.log(T[i].size / r));
      }
      const ma = median(a);
      const mz = median(z);
      a.forEach((v, i) => {
        sum += Math.min(0.09, ((v - ma) * c[i]) ** 2) + 0.5 * Math.min(0.09, (z[i] - mz) ** 2);
        n++;
      });
    }
    return sum / n;
  };
  const dir = (az: number, el: number): Vec3 => [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
  const RAD = Math.PI / 180;
  let best = { c: Infinity, az: 0, el: 0 };
  for (let az = -180; az < 180; az += 5) {
    for (let el = -40; el <= 40; el += 5) {
      const u = dir(az * RAD, el * RAD);
      if (dot(u, T0[T0.length - 1].ray) < dot(u, T0[0].ray)) continue; // forwards in time = forwards along u
      const c = cost(u);
      if (c < best.c) best = { c, az, el };
    }
  }
  if (!Number.isFinite(best.c)) return null;
  for (let st = 2.5; st > 0.02; st /= 2) {
    for (let again = true, k = 0; again && k < 6; k++) {
      again = false;
      for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const c = cost(dir((best.az + a * st) * RAD, (best.el + b * st) * RAD));
        if (c < best.c - 1e-9) {
          best = { c, az: best.az + a * st, el: best.el + b * st };
          again = true;
        }
      }
    }
  }
  return dir(best.az * RAD, best.el * RAD);
}

function solve3(a: readonly number[], b: readonly number[]): number[] {
  const l00 = Math.sqrt(a[0]);
  const l10 = a[3] / l00;
  const l20 = a[6] / l00;
  const l11 = Math.sqrt(Math.max(1e-12, a[4] - l10 * l10));
  const l21 = (a[7] - l20 * l10) / l11;
  const l22 = Math.sqrt(Math.max(1e-12, a[8] - l20 * l20 - l21 * l21));
  const y0 = b[0] / l00;
  const y1 = (b[1] - l10 * y0) / l11;
  const y2 = (b[2] - l20 * y0 - l21 * y1) / l22;
  const x2 = y2 / l22;
  const x1 = (y1 - l21 * x2) / l11;
  return [(y0 - l10 * x1 - l20 * x2) / l00, x1, x2];
}

/** One runner, or a stretch of one: the chosen reading per frame index. */
class Path {
  readonly at = new Map<number, Seen>();
  private sorted: Seen[] | null = null;
  private tall: number | null = null;
  constructor(seen: Iterable<Seen> = []) {
    for (const q of seen) this.at.set(q.i, q);
  }
  set(q: Seen) {
    this.at.set(q.i, q);
    this.sorted = null;
    this.tall = null;
  }
  remove(i: number) {
    if (!this.at.delete(i)) return;
    this.sorted = null;
    this.tall = null;
  }
  get list(): Seen[] {
    return (this.sorted ??= [...this.at.values()].sort((a, b) => a.i - b.i));
  }
  /** Typical height, for paths long enough to tell. */
  get height(): number {
    if (this.at.size < 8) return Infinity;
    return (this.tall ??= median(this.list.map((q) => q.h)));
  }
  get first(): Seen {
    return this.list[0];
  }
  get last(): Seen {
    return this.list[this.list.length - 1];
  }
}

interface Guess {
  x: number;
  y: number;
  h: number;
  /** Uncertainty in body heights: along the track, across it. */
  sx: number;
  sy: number;
}

/**
 * Robust local fit through a path's readings around time t, evaluated at t. In the pack's own frame a runner only
 * drifts: x gets a level, a speed relative to the pack and a small acceleration; y a level and a small slope.
 */
function guess(path: Path, t: number, span: number, skip = -1, side: -1 | 0 | 1 = 0): Guess | null {
  const L = path.list;
  let lo = 0;
  let hi = L.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (L[m].t < t) lo = m + 1;
    else hi = m;
  }
  const use: Seen[] = [];
  for (let a = lo - 1, b = lo; use.length < 60 && (a >= 0 || b < L.length); ) {
    const da = a >= 0 ? t - L[a].t : Infinity;
    const db = b < L.length ? L[b].t - t : Infinity;
    if (Math.min(da, db) > span) break;
    const q = da < db ? L[a--] : L[b++];
    if (q.i === skip || (side < 0 && q.t > t) || (side > 0 && q.t < t)) continue;
    use.push(q);
  }
  if (!use.length) return null;
  const h = median(use.map((q) => q.h));
  const reachB = Math.min(...use.map((q) => (q.t <= t ? t - q.t : Infinity)));
  const reachA = Math.min(...use.map((q) => (q.t >= t ? q.t - t : Infinity)));
  const reach = Math.min(reachA, reachB);
  const fit = (value: (q: Seen) => number, sigma: (q: Seen) => number, slopeSigma: number, accSigma: number, memory: number) => {
    const w0 = use.map((q) => Math.exp(-(Math.abs(q.t - t) - reach) / memory));
    const v = use.map((q) => value(q) / h);
    const sg = use.map(sigma);
    let x = [v[0], 0, 0];
    let info = 0;
    for (let it = 0; it < 5; it++) {
      const A = [1e-9, 0, 0, 0, 1 / slopeSigma ** 2, 0, 0, 0, 1 / accSigma ** 2];
      const b = [0, 0, 0];
      info = 0;
      for (let i = 0; i < use.length; i++) {
        const j1 = use[i].t - t;
        const j2 = 0.5 * j1 * j1;
        const e = it ? (x[0] + x[1] * j1 + x[2] * j2 - v[i]) / (2 * sg[i]) : 0;
        const w = w0[i] / (sg[i] * sg[i]) / (1 + e * e);
        info += w;
        A[0] += w;
        A[3] += w * j1;
        A[4] += w * j1 * j1;
        A[6] += w * j2;
        A[7] += w * j1 * j2;
        A[8] += w * j2 * j2;
        b[0] += w * v[i];
        b[1] += w * j1 * v[i];
        b[2] += w * j2 * v[i];
      }
      const last = x;
      x = solve3(A, b);
      if (it > 1 && Math.abs(x[0] - last[0]) < 1e-3) break;
    }
    return { v: x[0] * h, sd: Math.sqrt(1 / Math.max(1e-9, info)) };
  };
  const X = fit((q) => q.x, (q) => q.noise / q.c, DRIFT, 1.2, 0.35);
  const Y = fit((q) => q.y, (q) => Math.hypot(q.noise, q.unrest), 0.06, 0.05, 0.9);
  const both = Number.isFinite(reachA) && Number.isFinite(reachB);
  const open = both ? (reachA * reachB) / Math.max(1e-6, reachA + reachB) : reach;
  const few = use.length < 4 ? 0.1 : 0;
  return { x: X.v, y: Y.v, h, sx: Math.min(1.2, X.sd + few + 0.55 * open), sy: Math.min(0.3, Y.sd + 0.5 * few + 0.04 * open + 0.02) };
}

/** How badly a reading fits a prediction (sum of squares, about 1 per term when it is the runner). */
function misfit(g: Guess, q: Seen, hist: number[] | undefined, tall: number): number {
  const ex = ((q.x - g.x) * q.c) / g.h;
  const ey = (q.y - g.y) / g.h;
  const pos = ex ** 2 / (q.noise ** 2 + (g.sx * q.c) ** 2) + ey ** 2 / (q.noise ** 2 + q.unrest ** 2 + g.sy ** 2);
  if (pos > 25) return Infinity;
  const col = Math.max(0, colourDistance(hist, q.d.hist) - 0.12) / COLOUR_SIGMA;
  const size = Math.log(q.h / g.h) / SIZE_SIGMA;
  // Much taller than this runner ever is: two bodies in one box, and its middle belongs to neither.
  if (q.h > FUSED * tall) return Infinity;
  return pos + col * col + Math.min(6, size * size) + (q.d.torso ? 0 : 0.7) + 1.5 * (1 - q.d.score);
}

/** Typical kit colours over several readings (per bin: the median, so that one bad crop does not count). */
const meanHist = (qs: readonly Seen[]): number[] | undefined => {
  // At most 41 readings, evenly spread: plenty for a median.
  const step = Math.max(1, Math.ceil(qs.length / 41));
  const H: number[][] = [];
  for (let i = 0; i < qs.length; i += step) if (qs[i].d.hist) H.push(qs[i].d.hist!);
  if (!H.length) return undefined;
  const bin = new Float64Array(H.length);
  return H[0].map((_, k) => {
    for (let i = 0; i < H.length; i++) bin[i] = H[i][k];
    bin.sort();
    return 0.5 * (bin[H.length >> 1] + bin[(H.length - 1) >> 1]);
  });
};

export interface PackTrack {
  points: TrackPoint[];
}

export interface PackResult {
  /** Everybody who ran with the pack, longest first. */
  tracks: PackTrack[];
  /** Scatter of the readings about their lanes, in body heights. */
  laneRms: number;
}

/** Find and follow everybody who runs. Does not depend on who was tapped. */
export function followPack(frames: readonly PackFrame[], view: PackView): PackResult | null {
  const cx = view.width / 2;
  const cy = view.height / 2;
  const fallback = torsoInBox(frames);
  const all: Seen[][] = frames.map((f, i) => {
    const RT = transpose(f.pose.R);
    return f.dets.map((d) => {
      const torso = d.torso ?? { x: d.box.x + d.box.w / 2, y: d.box.y + fallback * d.box.h };
      const p = undistort(torso.x, torso.y, view.k1, view.width, view.height);
      return { i, t: f.t, d, torso, ray: normalise(apply(RT, [(p.x - cx) / f.pose.f, (p.y - cy) / f.pose.f, 1])), size: d.box.h / f.pose.f, s: 0, psi: 0, x: 0, y: 0, c: 1, h: 0, noise: d.torso ? NOISE : BOX_NOISE, unrest: 0, rising: 0, person: 0 };
    });
  });

  // ---------- The common frame ----------
  const moved = (T: readonly Seen[]) => Math.acos(Math.min(1, dot(T[0].ray, T[T.length - 1].ray))) / T[0].size;
  const moving = chains(all).filter((T) => T.length >= 8 && moved(T) > 1).sort((a, b) => b.length - a.length);
  const ts = frames.map((f) => f.t);
  let bend: (s: number) => number = () => 0;
  /** Coordinates along and across the track, from these stretches of runners (longest first). */
  const align = (sets: readonly Seen[][]): boolean => {
    const u = trackDirection(sets.slice(0, 24));
    if (!u) return false;
    const { e1, e2 } = trackAxes(u, sets[0][sets[0].length >> 1].ray);
    for (const seen of all) {
      for (const q of seen) {
        const a = dot(q.ray, e1);
        const b = dot(q.ray, e2);
        q.c = Math.max(0.05, Math.hypot(a, b));
        q.s = dot(q.ray, u) / q.c;
        q.psi = Math.atan2(b, a);
        q.h = q.size / q.c;
      }
    }
    bend = laneBend(sets);
    return true;
  };
  if (!align(moving)) return null;
  all.forEach(samePerson);
  let forward: number[] = [];
  const settle = (sets: readonly Seen[][]) => {
    forward = forwardMotion(ts, sets);
    const up = leaves(ts, forward) + 2.5;
    // Everybody growing at once, and the lanes spreading with them, is an error in the zoom: divide it out.
    const swell = sharedWander(frames.length, sets, (q) => Math.log(q.size / q.c), 1, 0.02, 2).map(Math.exp);
    const pivot = median(sets.flatMap((T) => T.map((q) => q.psi - bend(q.s))));
    const level = (q: Seen) => (q.psi - bend(q.s) - pivot) / swell[q.i];
    for (const seen of all) for (const q of seen) q.h = q.size / q.c / swell[q.i];
    const rise = sharedWander(frames.length, sets, level);
    for (const seen of all) {
      for (const q of seen) {
        q.rising = q.t < up ? 1 : 0;
        q.x = q.s - forward[q.i];
        q.y = level(q) - rise[q.i];
        let most = 0;
        for (let k = q.i - 1; k >= 0 && ts[q.i] - ts[k] < 0.4; k--) most = Math.max(most, Math.abs(rise[k] - rise[q.i]));
        for (let k = q.i + 1; k < ts.length && ts[k] - ts[q.i] < 0.4; k++) most = Math.max(most, Math.abs(rise[k] - rise[q.i]));
        q.unrest = Math.min(0.35, (1.2 * Math.max(0, most - 0.08 * q.h)) / q.h);
      }
    }
  };
  settle(moving);

  /** Not a spectator or an official: goes along when the pack goes (in the blocks nobody does). */
  const runs = (p: Path) => {
    const pack = forward[p.last.i] - forward[p.first.i];
    return pack < 1.5 * p.first.h || p.last.s - p.first.s > 0.4 * pack;
  };

  // ---------- Safe fragments ----------
  let paths = merge(fragments(all, frames).filter(runs));
  // The pack's motion again, from these: far fewer mistakes than in the first chains.
  for (let round = 0; round < 2; round++) {
    const sets = paths.filter((p) => p.at.size >= 6).map((p) => new Path(p.list).list).sort((a, b) => b.length - a.length);
    // The first chains are short and few: the direction again from what they led to.
    const far = sets.filter((T) => T.length >= 8 && moved(T) > 1);
    if (far.length) align(far);
    if (sets.length) settle(sets);
    paths = merge(fragments(all, frames).filter(runs));
  }
  // ---------- Joined up, small gaps first ----------
  for (const gap of [0.2, 0.5, 1, 1.8, 3]) paths = merge(join(paths, gap)).filter(runs);
  // ---------- Every frame again, now knowing what comes before and after ----------
  paths = paths.filter((p) => p.at.size >= 6);
  for (let round = 0; round < 3; round++) {
    // What everybody shares shows best in long paths: level it again with these.
    if (paths.length) settle(paths.map((p) => p.list));
    paths = paths.map((p) => new Path(p.list));
    refine(paths, all, frames);
    paths = merge(join(handOver(merge(paths.flatMap(sameLane).filter((p) => p.at.size >= 6 && runs(p))), 2), 3)).filter(runs);
  }

  let sum = 0;
  let n = 0;
  // Stray readings can line up by chance; a runner is seen more often than that.
  const kept = paths.filter((p) => p.last.t - p.first.t > 0.5 && p.at.size >= 10 && p.at.size > 0.25 * (p.last.i - p.first.i)).sort((a, b) => b.at.size - a.at.size);
  fillIn(kept, all, frames);
  for (const p of kept.slice(0, 8)) {
    for (const q of p.list) {
      const g = guess(p, q.t, 0.7, q.i);
      if (!g) continue;
      sum += Math.min(0.25, ((q.y - g.y) / g.h) ** 2);
      n++;
    }
  }
  return {
    laneRms: n ? Math.sqrt(sum / n) : 0,
    tracks: kept.map((p) => ({
      points: p.list.map((q) => ({
        frame: frames[q.i].frame,
        t: q.t,
        box: q.d.box,
        torso: q.torso,
        footY: q.d.footY ?? q.d.box.y + q.d.box.h,
        source: 'detect' as const,
        cost: 0,
      })),
    })),
  };
}

/** When the pack sets off: before that it moves at under a tenth of its typical speed. −∞ if it runs from the outset. */
function leaves(ts: readonly number[], forward: readonly number[]): number {
  const v = ts.map((t, i) => (i ? (forward[i] - forward[i - 1]) / (t - ts[i - 1]) : 0)).slice(1);
  const slow = 0.1 * median(v);
  const k = v.findIndex((x) => x > slow);
  return k <= 0 ? -Infinity : ts[k];
}

/** Where the pose finds the torso in a box, as a fraction of its height: used for boxes without a pose. */
function torsoInBox(frames: readonly PackFrame[]): number {
  const v = frames.flatMap((f) => f.dets.flatMap((d) => (d.torso ? [(d.torso.y - d.box.y) / d.box.h] : [])));
  return v.length < 20 ? 0.4 : median(v);
}

/**
 * What moves all lanes up and down together: everybody rising out of the blocks, small camera errors. Solved with one
 * constant level per path, so that a lane is a flat line from start to finish; that is what tells people apart
 * while they are all abreast. `unit` is the scale of the values (a body height), `step` how far the shared part may
 * go from one frame to the next, `loose` how much noisier the values are than a torso point (all in units).
 */
function sharedWander(n: number, sets: readonly Seen[][], value: (q: Seen) => number, unit?: number, step = 0.03, loose = 1): number[] {
  const c = new Array<number>(n).fill(0);
  const use = sets.filter((T) => T.length >= 6);
  if (!use.length) return c;
  const h = unit ?? median(use.map((T) => T[T.length >> 1].h));
  const level = use.map((T) => median(T.map(value)));
  const weight = use.map((T) => T.map(() => 1));
  const stiff = 1 / (step * h) ** 2; // change from one frame to the next
  for (let it = 0; it < 60; it++) {
    const W = new Array<number>(n).fill(1e-6 / h ** 2);
    const Y = new Array<number>(n).fill(0);
    use.forEach((T, k) =>
      T.forEach((q, j) => {
        const e = value(q) - c[q.i] - level[k];
        const w = 1 / (loose * q.noise * h) ** 2;
        weight[k][j] = it < 5 ? w : w / (1 + (e / (2 * loose * q.noise * h)) ** 2);
        W[q.i] += weight[k][j];
        Y[q.i] += weight[k][j] * (value(q) - level[k]);
      }),
    );
    // Tridiagonal system (Thomas).
    const up = new Array<number>(n).fill(0);
    const d = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) {
      const diag = W[i] + (i > 0 ? stiff : 0) + (i < n - 1 ? stiff : 0) - (i > 0 ? -stiff * up[i - 1] : 0);
      up[i] = i < n - 1 ? -stiff / diag : 0;
      d[i] = (Y[i] + (i > 0 ? stiff * d[i - 1] : 0)) / diag;
    }
    c[n - 1] = d[n - 1];
    for (let i = n - 2; i >= 0; i--) c[i] = d[i] - up[i] * c[i + 1];
    use.forEach((T, k) => {
      let a = 0;
      let w = 0;
      T.forEach((q, j) => {
        a += weight[k][j] * (value(q) - c[q.i]);
        w += weight[k][j];
      });
      level[k] = a / w;
    });
  }
  return c;
}

/** How far the pack as a whole has come (in s) by each frame: the median step of everybody running. */
function forwardMotion(ts: readonly number[], moving: readonly Seen[][]): number[] {
  const steps: number[][] = ts.map(() => []);
  // Spectators may outnumber the runners: whoever stays put counts only before anybody runs (in the blocks).
  const ran = moving.filter((T) => Math.abs(T[T.length - 1].s - T[0].s) > T[0].h);
  const start = Math.min(...ran.map((T) => T[0].i));
  for (const T of moving) {
    const stays = !ran.includes(T);
    for (let k = 1; k < T.length; k++) {
      const n = T[k].i - T[k - 1].i;
      for (let i = T[k - 1].i + 1; i <= T[k].i; i++) if (!stays || i <= start) steps[i].push((T[k].s - T[k - 1].s) / n / (ts[i] - ts[i - 1]));
    }
  }
  const raw = steps.map((v) => (v.length ? median(v) : NaN));
  // Smoothed, weighted by how many people were seen moving; where nobody was, the nearest known speed.
  const speed = ts.map((t) => {
    let near = Infinity;
    for (let k = 0; k < raw.length; k++) if (Number.isFinite(raw[k])) near = Math.min(near, Math.abs(ts[k] - t));
    let w0 = 0;
    let y0 = 0;
    for (let k = 0; k < raw.length; k++) {
      const d = Math.abs(ts[k] - t);
      if (!Number.isFinite(raw[k]) || d > near + 1) continue;
      const g = Math.min(4, steps[k].length) * Math.exp(-(((d - near) / (0.12 + 0.6 * near)) ** 2));
      w0 += g;
      y0 += g * raw[k];
    }
    return w0 > 0 ? y0 / w0 : 0;
  });
  const S = [0];
  for (let i = 1; i < ts.length; i++) S.push(S[i - 1] + speed[i] * (ts[i] - ts[i - 1]));
  return S;
}

/** Lens and focal errors bend all lanes alike: a smooth curve in s common to everybody, fitted with one level each. */
function laneBend(moving: readonly Seen[][]): (s: number) => number {
  const sets = moving.filter((T) => T.length >= 8);
  const ss = sets.flat().map((q) => q.s);
  if (ss.length < 40) return () => 0;
  const mid = (Math.max(...ss) + Math.min(...ss)) / 2;
  const half = Math.max(1e-6, (Math.max(...ss) - Math.min(...ss)) / 2);
  const basis = (s: number) => {
    const z = Math.max(-1, Math.min(1, (s - mid) / half));
    return [z, z * z, z * z * z];
  };
  let b = [0, 0, 0];
  for (let it = 0; it < 6; it++) {
    const A = [1e-3, 0, 0, 0, 1e-3, 0, 0, 0, 1e-3];
    const r = [0, 0, 0];
    for (const T of sets) {
      const at = (q: Seen) => basis(q.s).reduce((a, v, k) => a + v * b[k], 0);
      const level = median(T.map((q) => q.psi - at(q)));
      const w = T.map((q) => 1 / (1 + ((q.psi - at(q) - level) / (0.1 * q.h)) ** 2));
      const sw = w.reduce((a, v) => a + v, 0);
      const mean = [0, 1, 2].map((k) => T.reduce((a, q, i) => a + w[i] * basis(q.s)[k], 0) / sw);
      const mp = T.reduce((a, q, i) => a + w[i] * q.psi, 0) / sw;
      T.forEach((q, i) => {
        const J = basis(q.s).map((v, k) => v - mean[k]);
        for (let m = 0; m < 3; m++) {
          for (let n = 0; n < 3; n++) A[3 * m + n] += w[i] * J[m] * J[n];
          r[m] += w[i] * J[m] * (q.psi - mp);
        }
      });
    }
    b = solve3(A, r);
  }
  return (s) => basis(s).reduce((a, v, k) => a + v * b[k], 0);
}

const apart = (a: Seen, b: Seen) => Math.hypot(((a.x - b.x) * a.c) / a.h, (a.y - b.y) / a.h);

/** Number the people in one frame: readings with (almost) the same torso point are one person. */
function samePerson(seen: readonly Seen[]) {
  seen.forEach((q, j) => (q.person = j));
  for (let a = 0; a < seen.length; a++) {
    for (let b = a + 1; b < seen.length; b++) {
      const h = Math.min(seen[a].d.box.h, seen[b].d.box.h);
      const far = Math.hypot(seen[a].torso.x - seen[b].torso.x, seen[a].torso.y - seen[b].torso.y) / h;
      const both = seen[a].d.torso && seen[b].d.torso && iou(seen[a].d.box, seen[b].d.box) < 0.6;
      if (far > (both ? 0.1 : 0.13) || seen[a].person === seen[b].person) continue;
      const from = seen[b].person;
      for (const q of seen) if (q.person === from) q.person = seen[a].person;
    }
  }
}

/** Match one frame's people to paths, all at once. `pick`: column per path (−1: none); `best`: the reading taken. */
function matchFrame(live: readonly Path[], hists: readonly (number[] | undefined)[], seen: readonly Seen[], t: number, i: number, span: number, miss: number) {
  const people = [...new Set(seen.map((q) => q.person))].map((n) => seen.filter((q) => q.person === n));
  const best = live.map(() => people.map((p) => p[0]));
  const cost = live.map((p, k) => {
    const g = guess(p, t, span, i);
    const tall = p.height;
    return [
      ...people.map((readings, j) => {
        let least = 1e6;
        for (const q of readings) {
          const c = g ? misfit(g, q, hists[k], tall) : Infinity;
          if (c < miss && c < least) {
            least = c;
            best[k][j] = q;
          }
        }
        return least;
      }),
      ...live.map((_, j) => (j === k ? miss : 1e6)),
    ];
  });
  return { cost, people, best, pick: assign(cost).map((j, k) => (j >= 0 && j < people.length && cost[k][j] < miss ? j : -1)) };
}

/** Chains that are certain: a path ends as soon as two people could be exchanged without much extra cost. */
function fragments(all: readonly Seen[][], frames: readonly PackFrame[]): Path[] {
  const done: Path[] = [];
  let live: Path[] = [];
  all.forEach((seen, i) => {
    const t = frames[i].t;
    const hists = live.map((p) => meanHist(p.list.slice(-8)));
    const { cost, pick, people, best } = matchFrame(live, hists, seen, t, i, 1.6, 8);
    const unsafe = new Set<number>();
    for (let a = 0; a < live.length; a++) {
      if (pick[a] < 0) continue;
      for (let b = a + 1; b < live.length; b++) {
        if (pick[b] < 0) continue;
        if (cost[a][pick[b]] + cost[b][pick[a]] - cost[a][pick[a]] - cost[b][pick[b]] < 4) unsafe.add(a).add(b);
      }
      // A free reading of somebody else that would do nearly as well.
      people.forEach((_, j) => {
        if (!pick.includes(j) && cost[a][j] - cost[a][pick[a]] < 2 && apart(best[a][j], best[a][pick[a]]) > 0.25) unsafe.add(a);
      });
    }
    const used = new Set<number>(pick.filter((j) => j >= 0));
    const next: Path[] = [];
    live.forEach((p, a) => {
      if (pick[a] >= 0 && !unsafe.has(a)) {
        p.set(best[a][pick[a]]);
        next.push(p);
      } else {
        if (pick[a] >= 0) used.delete(pick[a]);
        if (!unsafe.has(a) && t - p.last.t < 0.13) next.push(p);
        else done.push(p);
      }
    });
    // New ones, best readings first; another reading of somebody already followed is not a new person.
    const have = next.filter((p) => p.last.i === i).map((p) => p.last);
    people
      .map((r, j) => ({ q: r.reduce((x, y) => (y.d.score + (y.d.torso ? 0.3 : 0) > x.d.score + (x.d.torso ? 0.3 : 0) ? y : x)), j }))
      .filter(({ j }) => !used.has(j))
      .sort((a, b) => b.q.d.score - a.q.d.score)
      .forEach(({ q }) => {
        if (have.some((o) => apart(o, q) < 0.2 || iou(o.d.box, q.d.box) > 0.55)) return;
        have.push(q);
        next.push(new Path([q]));
      });
    live = next;
  });
  return [...done, ...live].filter((p) => p.at.size >= 3);
}

const LIMIT = 9;
/** How steady the level of a lane is from one second to the next, body heights. Neighbours are 0.25 to 0.4 apart. */
const LANE_SIGMA = 0.07;
const LANE_STEP = 0.17;
/** Not everybody rises from the blocks at the same moment, body heights. */
const RISE = 0.1;

/** Change of lane level between the end of one stretch and the beginning of the next, body heights. */
function laneStep(a: readonly Seen[], b: readonly Seen[]): number {
  const A = a.slice(-12).filter((q) => a[a.length - 1].t - q.t < 0.8);
  const B = b.slice(0, 12).filter((q) => q.t - b[0].t < 0.8);
  if (A.length < 4 || B.length < 4) return 0;
  const h = 0.5 * (median(A.map((q) => q.h)) + median(B.map((q) => q.h)));
  const free = Math.max(...A.map((q) => q.unrest), ...B.map((q) => q.unrest));
  return Math.max(0, Math.abs(median(B.map((q) => q.y)) - median(A.map((q) => q.y))) / h - free);
}

/**
 * Nobody changes lanes in a sprint. A path whose level jumps went over to a neighbour, often by way of readings that
 * fuse the two: cut it there.
 */
function sameLane(path: Path): Path[] {
  const L = path.list;
  let at = -1;
  let most = LANE_STEP;
  for (let k = 5; k <= L.length - 5; k++) {
    const step = laneStep(L.slice(Math.max(0, k - 12), k), L.slice(k, k + 12));
    if (step > most) {
      most = step;
      at = k;
    }
  }
  return at < 0 ? [path] : [...sameLane(new Path(L.slice(0, at))), ...sameLane(new Path(L.slice(at)))];
}

/** Two stretches of one runner may overlap a little, each with some stray readings at its loose end: meet halfway. */
const OVERLAP_S = 0.5;
function trim(a: Path, b: Path): [Path, Path] | null {
  if (b.first.t <= a.first.t || b.last.t <= a.last.t || a.last.t - b.first.t > OVERLAP_S) return null;
  const mid = 0.5 * (a.last.t + b.first.t);
  const A = a.list.filter((q) => q.t <= mid);
  const B = b.list.filter((q) => q.t > mid);
  return A.length >= 3 && B.length >= 3 && B[0].t > A[A.length - 1].t ? [new Path(A), new Path(B)] : null;
}

/** How badly b fits as the continuation of a, up to `gap` seconds later (Infinity: not at all). */
function joinCost(a: Path, b: Path, gap: number, wholeA = meanHist(a.list), wholeB = meanHist(b.list)): number {
  const dt = b.first.t - a.last.t;
  if (dt > gap) return Infinity;
  if (dt <= 0) {
    const parts = trim(a, b);
    return parts ? joinCost(parts[0], parts[1], gap, wholeA, wholeB) + 1 : Infinity;
  }
  const f = guess(a, b.first.t, 2 + dt, -1, -1);
  const r = guess(b, a.last.t, 2 + dt, -1, 1);
  const fa = guess(a, a.last.t, 2, -1, -1);
  const rb = guess(b, b.first.t, 2, -1, 1);
  if (!f || !r || !fa || !rb) return Infinity;
  const h = 0.5 * (fa.h + rb.h);
  const c = 0.5 * (a.last.c + b.first.c);
  const rising = Math.max(a.last.rising, b.first.rising);
  const e = (p: Guess, q: Guess) => ((p.x - q.x) * c) ** 2 / h ** 2 / (NOISE ** 2 / 4 + (p.sx ** 2 + q.sx ** 2) * c * c) + ((p.y - q.y) / h) ** 2 / (0.05 ** 2 + (RISE * rising) ** 2 + p.sy ** 2 + q.sy ** 2);
  const pos = 0.5 * (e(f, rb) + e(fa, r));
  if (pos > LIMIT) return Infinity;
  // Kit looks different from the front, the side and behind: colour only helps.
  const near = colourDistance(meanHist(a.list.slice(-15)), meanHist(b.list.slice(0, 15)));
  const col = Math.max(0, Math.min(near, colourDistance(wholeA, wholeB)) - 0.15) / 0.2;
  // Rising from the blocks everybody gets taller.
  const grown = Math.log(rb.h / fa.h);
  const size = (grown > 0 ? Math.max(0, grown - 0.3 * rising) : grown) / SIZE_SIGMA;
  const lane = laneStep(a.list, b.list) / Math.hypot(LANE_SIGMA, 0.04 * dt, RISE * rising);
  // The longer nobody saw them, the more people it could be.
  return pos + lane * lane + Math.min(6, col * col) + size * size + 2 * Math.max(0, dt - 0.3);
}

/**
 * A short path (a double reading, a glimpse between two bodies) can pick up a runner where their own long path was
 * hidden, and then keeps them. The long path takes over the rest of it when that rest continues the long path
 * better than it continues its own beginning.
 */
function handOver(paths: readonly Path[], gap: number): Path[] {
  const cur = [...paths].sort((a, b) => b.at.size - a.at.size);
  for (let i = 0; i < cur.length; i++) {
    for (const forward of [true, false]) {
      const a = cur[i];
      let best: { j: number; cost: number; mine: Seen[]; rest: Seen[] } | null = null;
      for (let j = i + 1; j < cur.length; j++) {
        const L = cur[j].list;
        const mine = L.filter((q) => (forward ? q.t > a.last.t : q.t < a.first.t));
        const rest = L.filter((q) => !mine.includes(q));
        if (mine.length < 5 || !rest.length) continue;
        const m = new Path(mine);
        const o = new Path(rest);
        const cost = forward ? joinCost(a, m, gap) : joinCost(m, a, gap);
        if (cost > (rest.length < 5 ? LIMIT : LIMIT - 3) || cost >= (best?.cost ?? Infinity)) continue;
        if (rest.length >= 5 && (forward ? joinCost(o, m, gap) : joinCost(m, o, gap)) < cost + (o.at.size > 0.5 * a.at.size ? 4 : 0)) continue;
        best = { j, cost, mine, rest };
      }
      if (!best) continue;
      cur[i] = new Path([...a.list, ...best.mine]);
      cur[best.j] = new Path(best.rest);
    }
  }
  return cur;
}

/**
 * Join stretches of the same runner across gaps of up to `gap` seconds. Claims across longer gaps are weighed as well:
 * otherwise a neighbour hidden for a little less long takes a stretch before its owner is asked.
 */
function join(paths: readonly Path[], gap: number): Path[] {
  let cur = [...paths];
  for (let round = 0; round < 6; round++) {
    const whole = cur.map((p) => meanHist(p.list));
    const n = cur.length;
    const cost = cur.map((a, i) => [
      ...cur.map((b, j) => (i === j ? 1e6 : Math.min(1e6, joinCost(a, b, 2 * gap + 0.5, whole[i], whole[j])))),
      ...cur.map((_, j) => (j === i ? LIMIT : 1e6)),
    ]);
    const pick = assign(cost).map((j, i) => (j >= 0 && j < n && cost[i][j] < LIMIT ? j : -1));
    // Two hidden at once and either pairing fits: leave the gap rather than guess.
    const unsure = pick.map((j, i) => {
      if (j < 0) return false;
      return cur.some((o, k) => {
        if (k === i || j === k || cost[k][j] >= LIMIT) return false;
        const m = pick[k];
        const own = m < 0 ? LIMIT : cost[k][m];
        const other = m < 0 || m === i ? LIMIT : Math.min(cost[i][m], LIMIT);
        return cost[k][j] + other - cost[i][j] - own < 2 && (m >= 0 || o.at.size > 0.5 * cur[i].at.size);
      });
    });
    unsure.forEach((v, i) => {
      if (v) pick[i] = -1;
    });
    pick.forEach((j, i) => {
      if (j >= 0 && cur[j].first.t - cur[i].last.t > gap) pick[i] = -1;
    });
    if (pick.every((j) => j < 0)) break;
    const target = new Set(pick.filter((j) => j >= 0));
    const out: Path[] = [];
    cur.forEach((p, i) => {
      if (target.has(i)) return;
      let whole = p;
      for (let j = pick[i]; j >= 0; j = pick[j]) {
        const [x, y] = cur[j].first.t > whole.last.t ? [whole, cur[j]] : (trim(whole, cur[j]) ?? [whole, cur[j]]);
        whole = new Path([...x.list, ...y.list]);
      }
      out.push(whole);
    });
    cur = out;
  }
  return cur;
}

/**
 * The detector often reads one person twice (with and without an arm, say), and each reading makes its own path.
 * Two paths that stay on the same spot are one person: neighbours are a lane apart.
 */
function merge(paths: readonly Path[]): Path[] {
  const byLength = [...paths].sort((a, b) => b.at.size - a.at.size);
  const out: Path[] = [];
  for (const p of byLength) {
    let into: Path | null = null;
    for (const o of out) {
      if (p.first.t > o.last.t || p.last.t < o.first.t) continue;
      const dx: number[] = [];
      const dy: number[] = [];
      for (const q of p.list) {
        if (q.t < o.first.t || q.t > o.last.t) continue;
        const twin = o.at.get(q.i);
        const g = twin ? null : guess(o, q.t, 0.3);
        if (!twin && !g) continue;
        dx.push(((q.x - (twin ?? g!).x) * q.c) / q.h);
        dy.push((q.y - (twin ?? g!).y) / q.h);
      }
      if (dx.length < 3 || dx.length < 0.5 * Math.min(p.at.size, 12)) continue;
      const far = median(dx.map((v, i) => Math.hypot(v, dy[i])));
      const long = dx.length >= 8 ? 0.06 : 0;
      if (Math.hypot(median(dx), median(dy)) < 0.13 + long && Math.abs(median(dy)) < 0.14 && far < 0.22 + long && colourDistance(meanHist(p.list), meanHist(o.list)) < 0.6) {
        into = o;
        break;
      }
    }
    if (into) {
      for (const q of p.list) if (!into.at.has(q.i)) into.set(q);
    } else out.push(new Path(p.list));
  }
  return out;
}

/**
 * Who is who is settled: a runner missed in some frame takes a reading that sits right on them and that nobody else
 * has or fits. Mostly a box too tall for the rules above, because of a long stride.
 */
function fillIn(paths: readonly Path[], all: readonly Seen[][], frames: readonly PackFrame[]) {
  const near = 0.12; // body heights
  const found: [Path, Seen][] = [];
  all.forEach((seen, i) => {
    const t = frames[i].t;
    const taken = new Set(paths.flatMap((p) => (p.at.has(i) ? [p.at.get(i)!.person] : [])));
    const free = seen.filter((q) => q.d.torso && !taken.has(q.person));
    if (!free.length) return;
    const missing = paths.filter((p) => !p.at.has(i) && t > p.first.t && t < p.last.t);
    const off = missing.map((p) => {
      const g = guess(p, t, 1.6, i);
      return free.map((q) => (g ? Math.hypot(((q.x - g.x) * q.c) / g.h, (q.y - g.y) / g.h) : Infinity));
    });
    missing.forEach((p, k) => {
      const j = off[k].indexOf(Math.min(...off[k]));
      if (off[k][j] < near && off.every((o, m) => m === k || o[j] > 2.5 * near)) found.push([p, free[j]]);
    });
  });
  for (const [p, q] of found) p.set(q);
}

/** Reassign every frame with two-sided predictions. */
function refine(paths: Path[], all: readonly Seen[][], frames: readonly PackFrame[]) {
  const hists = paths.map((p) => meanHist(p.list));
  for (let i = 0; i < frames.length; i++) {
    const t = frames[i].t;
    const live: Path[] = [];
    const lh: (number[] | undefined)[] = [];
    paths.forEach((p, k) => {
      if (t < p.first.t - 0.35 || t > p.last.t + 0.35 || p.at.size < 2) return;
      live.push(p);
      lh.push(hists[k]);
    });
    if (!live.length) continue;
    const { pick, best } = matchFrame(live, lh, all[i], t, i, 1.6, MISS);
    live.forEach((p, k) => {
      if (pick[k] >= 0) p.set(best[k][pick[k]]);
      else p.remove(i);
    });
  }
}
