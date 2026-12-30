// The camera's place in the stadium: a full 3D pinhole camera tied to the track (brief §4.4, generalised).
//
// cameraPath.ts knows how the camera turned and zoomed, but not where it stands or which way the track runs.
// This file solves that from what the coach and the tracker provide:
//   · painted lines tapped across the track (start, finish, marks): each lies on the ground at a known distance;
//   · the runner stays in one lane: torso points lie on one straight line above the lane, feet on the ground;
//   · the runner's height, only as a soft check of scale.
//
// World axes: s metres along the track (0 = start, towards the finish), y metres sideways (0 = middle of the
// runner's lane, + = away from the camera), z metres up. The camera stands at (s0, −L, h) and only rotates.
//
// Why not one x per line, as before: from a stand, the part of a runner's torso that covers the painted line
// is not above that line. Seen from 60 m along the track and 15 m up, the error is about 4 m.

import type { CalibrationLine, Confidence } from '../types';
import { I3, apply, cross, distort, dot, expSO3, logSO3, mul, normalise, transpose, undistort, type CameraPose, type Mat3, type Vec3 } from './cameraPath';
import type { Stripe } from './laneLines';
import { levenbergMarquardt, median, solveLinear, sumSq } from './numeric';
import type { PoseSample } from './trackingPipeline';

/** Camera orientation and focal length at a time: rotation interpolated on the sphere, zoom in log scale. Clamped. */
export function poseAt(poses: readonly PoseSample[], t: number): CameraPose {
  const n = poses.length;
  if (n === 0) throw new Error('poseAt: no poses');
  if (t <= poses[0].t) return { R: poses[0].R, f: poses[0].f };
  if (t >= poses[n - 1].t) return { R: poses[n - 1].R, f: poses[n - 1].f };
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (poses[m].t <= t) lo = m;
    else hi = m;
  }
  const a = poses[lo];
  const b = poses[hi];
  const u = (t - a.t) / (b.t - a.t);
  if (u < 1e-9) return { R: a.R, f: a.f };
  const w = logSO3(mul(b.R, transpose(a.R)));
  return { R: mul(expSO3([u * w[0], u * w[1], u * w[2]]), a.R), f: a.f * Math.exp(u * Math.log(b.f / a.f)) };
}

export interface TrackCamera {
  /** Screen position (video pixels) of a world point at video time t; null when it is behind the camera. */
  project(s: number, y: number, z: number, t: number): { x: number; y: number } | null;
  /** The same point as the camera has it, wherever it is: z is the depth, x and y are pixels from the middle of the
   *  picture times that depth. (x, y) says which way to turn to see it, also beside or behind the camera (z ≤ 0). */
  toward(s: number, y: number, z: number, t: number): { x: number; y: number; z: number };
  /** Point of the ground seen at a pixel; null above the horizon. */
  groundAt(x: number, y: number, t: number): { s: number; y: number } | null;
  /** Track distance of a runner whose torso is seen at a pixel. The runner is somewhere above the middle of the
   *  lane at any height (a crouched start works too); heightM only settles views almost straight down the track. */
  distanceOf(x: number, y: number, t: number, heightM: number): number;
  /** Where the runner's lane lies, for drawing, if known better than y = 0 ± half a lane (see render/groundGhost). */
  lane?: { middleAt(t: number): number; widthAt(t: number): number };
}

export interface TrackCameraPoint {
  /** Video time, s. */
  t: number;
  /** Real seconds since the start; the drive phase (crouched) is not used for heights. */
  tRel: number;
  torso: { x: number; y: number };
  footY: number | null;
  boxTop: number | null;
  /** Box height, pixels. */
  h: number | null;
}

export interface TorsoMark {
  t: number;
  x: number;
  y: number;
  distanceM: number;
  sigmaM: number;
}

export interface TrackCameraInput {
  poses: readonly PoseSample[];
  width: number;
  height: number;
  /** Lens distortion the poses were solved with (cameraPath.ts `undistort`); 0 or absent: none was solved for. */
  k1?: number;
  lines: readonly CalibrationLine[];
  points: readonly TrackCameraPoint[];
  athleteHeightM: number;
  startM: number;
  finishM: number;
  /** Moments at which the torso's distance is known without a tapped line (start position, coach's marks). */
  marks?: readonly TorsoMark[];
  /** Real seconds from first movement to the finish (block and standing starts only). Lets the solve prefer
   *  cameras under which the run looks like a sprint: see SPRINT_SIGMA_M. */
  sprintTimeS?: number | null;
  /** Seconds after the start before the runner counts as upright (0 for a flying start). Default 1.5. */
  uprightAfterS?: number;
  /** Thin bright lines seen in some frames (laneLines.ts), full-resolution pixels. Lane lines among them pin the camera down. */
  stripes?: readonly { t: number; points: readonly Stripe[] }[];
  /** Torso points of the other runners while upright, one list each: they tell which lane is whose (see laneCost). */
  others?: readonly (readonly { t: number; x: number; y: number }[])[];
}

/** The runner's lane as painted: where its middle lies across the track, by the time of the picture it was seen in. */
export interface PaintedLane {
  widthM: number;
  seen: { t: number; middleM: number }[];
}

export interface TrackCameraResult {
  camera: TrackCamera;
  s0: number;
  L: number;
  cameraHeightM: number;
  torsoHeightM: number;
  /** Tapped line points to the solved lines, pixels. */
  lineRmsPx: number;
  /** Median distance of the upright torso points from the solved lane line, pixels. */
  laneRmsPx: number;
  /** 1σ of the distance read at a pixel, metres (from the solve; excludes tapping blunders). */
  sigmaS(t: number, x: number, y: number): number;
  /** Correction of the camera path's focal length found by the solve (1 = none). */
  focalScale: number;
  confidence: Confidence;
  /** Width of the painted lanes the camera was fitted to, m; null when none were recognised. */
  laneWidthM: number | null;
  /** The painted lane around the runner as this camera sees it, when there are lines but not enough to fit the camera to:
   *  good enough to draw on (nearest lane), not to measure with. */
  paintedLane: PaintedLane | null;
}

const TORSO_FRACTION = 0.63;
const LANE_WIDTH_M = 1.22;
/** Mean height of a sprinting runner's lowest visible point (0 in stance, 5–15 cm in flight). */
const FOOT_Z_M = 0.06;
/** Boxes of blurred runners often end at the shins, so the foot reading may lie well above the ground, which moves the runner up
 *  to a lane away from the camera until painted lanes are recognised. Looser (0.1), the ghost stands better without them but
 *  the splits of the broadcast clip are up to 0.16 s off instead of 0.05 s: the time counts. */
const FOOT_Z_SIGMA_M = 0.03;
/** A foot is on the ground at least once within this time either way, s: the lowest reading counts. Where there are
 *  several, the second lowest: a box that swallowed a neighbour nearer the camera reaches below the runner's feet. */
const STANCE_S = 0.25;
/** Lanes are painted 1.22 m wide, on many American school tracks 42 inches. The race distance tells which. */
const LANE_WIDTHS_M = [LANE_WIDTH_M, 1.067];
/** Painted lines: 1σ of a point, pixels at 1280 (mostly the camera path, not the reading), and how many count as independent. */
const PAINT_SIGMA_PX = 1.5;
const PAINT_EFFECTIVE = 60;
/** Where the pose puts the torso (middle of shoulders and hips) of an upright sprinter, body heights. Standing it is 0.67
 *  (hips 0.53, shoulders 0.82); bent knees and the lean take a little off. */
const UPRIGHT_TORSO_FRACTION = 0.65;
/** 1σ of a runner's torso height about that, for an average body or, for the tapped one, his own; metres. */
const OTHER_TORSO_SIGMA_M = 0.08;
const OWN_TORSO_SIGMA_M = 0.07;
const TYPICAL_HEIGHT_M = 1.76;
/** 1σ of how far from the middle of the lane somebody runs, m. */
const OFF_LANE_SIGMA_M = 0.15;
/** χ² of somebody who runs in no lane. */
const NO_LANE = 16;
/** Two readings of who runs in which lane must differ by this much (in χ²: 2σ), or the lines are not used. */
const LANE_CLEAR = 4;
/**
 * Every sprint from rest follows v = vmax·(1 − e^(−t/τ)) closely; with the distance and total time known only τ
 * is open. Real races stray from that by well under this much (fading included), while two lines alone leave the
 * middle of the race 2–3 m uncertain. Marks along the track outweigh it.
 */
const SPRINT_SIGMA_M = 0.8;
const SPRINT_TAU_S = 1.25;
/** 1σ of the lens distortion at the left and right picture edge. 1% barrel or pincushion is common in the long zoom
 *  lenses of stands and broadcasts; phones and wide lenses correct theirs in the camera, to about a third of that. */
const EDGE_DISTORTION_SIGMA = 0.01;
/** 1σ of ln(focal scale): see CorrectedPath. */
const FOCAL_SIGMA = 0.4;
/** The same two when the path solver already found the distortion. */
const SOLVED_DISTORTION_SIGMA = 0.004;
const SOLVED_FOCAL_SIGMA = 0.1;
/** Torso centre relative to the start line at first movement: hands just behind the line, hips further back. */
export const START_TORSO_M = -0.2;
export const START_TORSO_SIGMA_M = 0.3;

/** A line whose far end was never dragged is drawn exactly vertical: it gives a position, not a direction. */
export function isStub(l: CalibrationLine): boolean {
  if (!Number.isFinite(l.far.x) || !Number.isFinite(l.far.y)) return true;
  return Math.abs(l.far.x - l.near.x) < 0.5;
}

/** Video time of a frame, from the camera poses (clamped to the analysed range). */
export function frameToTime(poses: readonly PoseSample[], frame: number | undefined): number {
  if (frame === undefined || frame <= poses[0].frame) return poses[0].t;
  for (let i = 1; i < poses.length; i++) {
    if (poses[i].frame >= frame) {
      const a = poses[i - 1];
      const b = poses[i];
      return a.t + ((frame - a.frame) / (b.frame - a.frame)) * (b.t - a.t);
    }
  }
  return poses[poses.length - 1].t;
}

interface Obs {
  /** Number of its moment: observations of one frame share their view. */
  at: number;
  /** Pose interval the observation falls in, and how far along it (0..1). */
  k: number;
  u: number;
  /** Pixels from the image centre. */
  x: number;
  y: number;
}

/** Correction of the camera path (see CorrectedPath). */
interface PathFix {
  /** Focal length scale. */
  g: number;
  /** Mean image position of the background the path was measured from, as pixels from the centre. */
  bx: number;
  by: number;
}

/** Total turn from which a path measures its own focal length. */
const MIN_TURN_RAD = 0.35;

const NO_FIX: PathFix = { g: 1, bx: 0, by: 0 };

interface View {
  /** Camera orientation relative to the middle pose. */
  R: Mat3;
  f: number;
}

/**
 * The camera path with its focal length corrected by a factor g.
 *
 * Pixels fix focal length × angle very well, but the split between the two only through second-order perspective:
 * a point at x moves by a factor 1 + x²/f² faster than one in the middle. Lens distortion does the same thing: with
 * u = x(1 + κr²) the factor is 1 + x²(1/f² − 3κ). A path solved without distortion therefore reports a wrong focal
 * length, chosen so that the two agree on average over the pan. On broadcast footage a 1.5% barrel makes it wrong by
 * a factor of 2 while frames still line up to 0.2 px. So:
 *   · true focal length = g × reported; pan and tilt steps scale by 1/g; roll is seen directly as an angle;
 *   · the distortion follows from g: 3κ = −(1 − 1/g²)/f̄², with f̄ the average of the path;
 *   · where the zoom is away from f̄ the two did not cancel, and the path solver hid the rest in a little roll and
 *     zoom, in proportion to the pan and to how far off-centre the background was (by, bx).
 */
class CorrectedPath {
  private readonly turns: Vec3[];
  private readonly mid: number;
  /** 1/f̄² (0 when the camera hardly turned: the focal length was then assumed, not measured). */
  private readonly invF2: number;
  private readonly chains = new Map<string, View[]>();
  constructor(private readonly poses: readonly PoseSample[]) {
    this.turns = poses.slice(1).map((p, i) => logSO3(mul(p.R, transpose(poses[i].R))));
    this.mid = poses.length >> 1;
    let turned = 0;
    let w = 0;
    let sum = 0;
    this.turns.forEach((v, i) => {
      const f2 = poses[i].f * poses[i + 1].f;
      const shift2 = f2 * (v[0] * v[0] + v[1] * v[1]);
      turned += Math.hypot(v[0], v[1]);
      w += shift2;
      sum += shift2 / f2;
    });
    this.invF2 = turned > MIN_TURN_RAD && w > 0 ? sum / w : 0;
  }
  /** Interval and fraction at time t (clamped to the ends). */
  locate(t: number): { k: number; u: number } {
    const ps = this.poses;
    const n = ps.length;
    if (n === 1 || t <= ps[0].t) return { k: 0, u: 0 };
    if (t >= ps[n - 1].t) return { k: n - 1, u: 0 };
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (ps[m].t <= t) lo = m;
      else hi = m;
    }
    return { k: lo, u: (t - ps[lo].t) / (ps[hi].t - ps[lo].t) };
  }
  /** f̄ in pixels (0 when not measured). */
  get typicalF(): number {
    return this.invF2 > 0 ? 1 / Math.sqrt(this.invF2) : 0;
  }
  /** Undistorted position of a pixel (relative to the centre): multiply by 1 + κr². */
  kappa(fix: PathFix): number {
    return (-(1 - 1 / (fix.g * fix.g)) * this.invF2) / 3;
  }
  view(k: number, u: number, fix: PathFix): View {
    const key = `${fix.g}|${fix.bx}|${fix.by}`;
    let c = this.chains.get(key);
    if (!c) {
      c = this.chain(fix);
      if (this.chains.size > 24) this.chains.clear();
      this.chains.set(key, c);
    }
    const a = c[k];
    if (u < 1e-9 || k >= this.turns.length) return a;
    const b = c[k + 1];
    const w = logSO3(mul(b.R, transpose(a.R)));
    return { R: mul(expSO3([u * w[0], u * w[1], u * w[2]]), a.R), f: a.f * Math.exp(u * Math.log(b.f / a.f)) };
  }
  private chain(fix: PathFix): View[] {
    const ps = this.poses;
    const n = ps.length;
    const c = new Array<View>(n);
    const k = 1 - 1 / (fix.g * fix.g);
    c[this.mid] = { R: I3, f: ps[this.mid].f * fix.g };
    const step = (i: number, from: View, sign: 1 | -1): View => {
      const w = this.turns[i];
      const fm = Math.sqrt(ps[i].f * ps[i + 1].f);
      const left = k * (1 / fm - fm * this.invF2);
      const raw = Math.log(ps[i + 1].f / ps[i].f) + left * fix.bx * w[1];
      const f = from.f * Math.exp(sign * raw);
      const g = Math.sqrt(from.f * f) / fm;
      const roll = w[2] + left * fix.by * w[1];
      return { R: mul(expSO3([(sign * w[0]) / g, (sign * w[1]) / g, sign * roll]), from.R), f };
    };
    for (let i = this.mid; i < n - 1; i++) c[i + 1] = step(i, c[i], 1);
    for (let i = this.mid; i > 0; i--) c[i - 1] = step(i - 1, c[i], -1);
    return c;
  }
}

/** Robust residual: linear near zero, grows ever more slowly for outliers. */
const soft = (r: number) => Math.sign(r) * Math.sqrt(Math.log1p(r * r));

function makeCamera(path: CorrectedPath, Rw: Mat3, s0: number, L: number, h: number, dir: 1 | -1, fix: PathFix, k1: number, cx: number, cy: number): TrackCamera {
  const cache = new Map<number, { M: Mat3; f: number }>();
  const at = (t: number) => {
    let c = cache.get(t);
    if (!c) {
      const p = path.locate(t);
      const v = path.view(p.k, p.u, fix);
      c = { M: mul(v.R, Rw), f: v.f };
      if (cache.size > 4000) cache.clear();
      cache.set(t, c);
    }
    return c;
  };
  const kappa = path.kappa(fix);
  const ray = (px: number, py: number, t: number): Vec3 => {
    const { M, f } = at(t);
    const ideal = undistort(px, py, k1, 2 * cx, 2 * cy);
    const X = ideal.x - cx;
    const Y = ideal.y - cy;
    const m = (1 + kappa * (X * X + Y * Y)) / f;
    return apply(transpose(M), [X * m, Y * m, 1]);
  };
  return {
    project(s, y, z, t) {
      const { M, f } = at(t);
      const q = apply(M, [dir * (s - s0), y + L, z - h]);
      if (q[2] < 0.05) return null;
      const ux = (f * q[0]) / q[2];
      const uy = (f * q[1]) / q[2];
      // Back through the lens: solve x·(1 + κr²) = u. Far outside the picture the lens model means nothing: there the
      // scale found at its limit is kept (extrapolated, points a long way out came back on the wrong side).
      const r = Math.hypot(ux, uy);
      const k = Math.min(1, (2 * Math.hypot(cx, cy)) / Math.max(r, 1e-9));
      const u2 = (k * r) ** 2;
      let m = 1;
      for (let i = 0; i < 6; i++) m -= (m * (1 + kappa * u2 * m * m) - 1) / Math.max(0.2, 1 + 3 * kappa * u2 * m * m);
      m = Math.max(0.3, Math.min(2, m));
      const p = distort(cx + k * ux * m, cy + k * uy * m, k1, 2 * cx, 2 * cy);
      return k === 1 ? p : { x: cx + (p.x - cx) / k, y: cy + (p.y - cy) / k };
    },
    toward(s, y, z, t) {
      const { M, f } = at(t);
      const q = apply(M, [dir * (s - s0), y + L, z - h]);
      return { x: f * q[0], y: f * q[1], z: q[2] };
    },
    groundAt(x, y, t) {
      const d = ray(x, y, t);
      if (d[2] > -1e-6) return null;
      const k = -h / d[2];
      return { s: s0 + dir * k * d[0], y: k * d[1] - L };
    },
    distanceOf(x, y, t, heightM) {
      const d = ray(x, y, t);
      // Upright plane above the lane: leaves the torso free to be low (blocks) or high.
      if (d[1] > 0.02) {
        const k = L / d[1];
        const z = h + k * d[2];
        if (z > -1 && z < 3.5) return s0 + dir * k * d[0];
      }
      // Nearly straight down the track, or a stray point: nearest point of the lane line at torso height.
      const c: Vec3 = [0, L, heightM * TORSO_FRACTION - h];
      const u = normalise(d);
      return s0 + (dir * dot(c, u) * u[0]) / Math.max(1e-9, 1 - u[0] * u[0]);
    },
  };
}

/** Eigenvector of the smallest eigenvalue of a symmetric positive 3×3 matrix (power iteration on tr·I − M). */
function smallestEigenvector(M: readonly number[]): Vec3 {
  const tr = M[0] + M[4] + M[8];
  const B = [tr - M[0], -M[1], -M[2], -M[3], tr - M[4], -M[5], -M[6], -M[7], tr - M[8]] as unknown as Mat3;
  let v: Vec3 = normalise([0.3, 1, 0.2]);
  for (let i = 0; i < 400; i++) v = normalise(apply(B, v));
  return v;
}

/**
 * How badly (χ²) the others fit the lanes if the tapped runner's torso is z above the ground, its plane `drop` below the camera.
 * `steep`: how steeply the camera looks down at each torso line (tangent, across the track), the tapped runner first.
 *
 * Painted lines say where lanes are, not which one the runner is in: a torso 1.2 m up looks the same as one 0.8 m up a lane
 * nearer. One body often leaves that open (people differ, and few run in the very middle), everybody together does not,
 * least of all when the track ends `lanesBeyond` lanes further out.
 */
export function laneCost(steep: readonly number[], L: number, drop: number, z: number, laneM: number, lanesBeyond = 10): number {
  const own = steep[0];
  const sideways = OFF_LANE_SIGMA_M * own;
  // Steeper is nearer: walk away from the camera, everybody in a lane of his own, none in the tapped runner's (0).
  // best[i + 1]: least cost of everybody so far, the last one placed in lane i − N or nearer; best[0]: nobody in a lane.
  const N = 10;
  let best = new Array<number>(2 * N + 2).fill(0);
  for (const e of steep.slice(1).sort((a, b) => b - a)) {
    const next = [best[0] + NO_LANE];
    for (let i = 0; i <= 2 * N; i++) {
      next[i + 1] = Math.min(next[i], best[i + 1] + NO_LANE);
      if (i === N || i - N > lanesBeyond) continue;
      const r = (drop + z - e * (L + laneM * (i - N)) - UPRIGHT_TORSO_FRACTION * TYPICAL_HEIGHT_M) / Math.hypot(OTHER_TORSO_SIGMA_M, sideways);
      next[i + 1] = Math.min(next[i + 1], best[i] + r * r);
    }
    best = next;
  }
  return best[2 * N + 1] + (lanesBeyond < 0 ? NO_LANE : 0);
}

export function solveTrackCamera(input: TrackCameraInput): TrackCameraResult | null {
  const { poses, width, height } = input;
  const lines = input.lines.filter((l) => Number.isFinite(l.near.x) && Number.isFinite(l.near.y));
  const known = [...lines, ...(input.marks ?? [])].map((l) => l.distanceM);
  if (poses.length < 1 || Math.max(...known) - Math.min(...known) < 5) return null;
  const upAfter = input.uprightAfterS ?? 1.5;
  const pts = input.points.filter((p) => Number.isFinite(p.torso.x) && Number.isFinite(p.torso.y));
  let upright = pts.filter((p) => p.tRel >= upAfter);
  if (upright.length < 6) upright = pts;
  if (upright.length < 4) return null;
  const cx = width / 2;
  const cy = height / 2;
  const H = input.athleteHeightM;
  const path = new CorrectedPath(poses);
  const k1 = input.k1 ?? 0;
  const moments = new Map<number, number>();
  const obs = (t: number, px: number, py: number): Obs => {
    const { x, y } = undistort(px, py, k1, width, height);
    let at = moments.get(t);
    if (at === undefined) moments.set(t, (at = moments.size));
    return { at, ...path.locate(t), x: x - cx, y: y - cy };
  };

  const edgeSigma = k1 !== 0 ? SOLVED_DISTORTION_SIGMA : EDGE_DISTORTION_SIGMA * Math.min(1, Math.max(0.3, path.typicalF / (2 * width)));

  // ---------- Observations ----------
  const pxUnit = Math.max(width, height) / 1280;
  const lineObs: { o: Obs; d: number; sigma: number }[] = [];
  for (const l of lines) {
    const t = frameToTime(poses, l.frame);
    if (isStub(l)) {
      lineObs.push({ o: obs(t, l.near.x, l.near.y), d: l.distanceM, sigma: 4 * pxUnit });
    } else {
      lineObs.push({ o: obs(t, l.near.x, l.near.y), d: l.distanceM, sigma: 1.5 * pxUnit });
      lineObs.push({ o: obs(t, l.far.x, l.far.y), d: l.distanceM, sigma: 1.5 * pxUnit });
    }
  }
  // Lines are tapped across the runner's lane: a segment one lane wide has the lane's middle at its own, a longer
  // one may have it anywhere along. From a low camera this matters: the line's image is then nearly flat and does
  // not say where along it the lane is.
  const spans = lines.filter((l) => !isStub(l)).map((l) => {
    const t = frameToTime(poses, l.frame);
    return { d: l.distanceM, near: obs(t, l.near.x, l.near.y), far: obs(t, l.far.x, l.far.y), mid: obs(t, 0.5 * (l.near.x + l.far.x), 0.5 * (l.near.y + l.far.y)) };
  });
  const pick = <T>(a: readonly T[], n: number): T[] => (a.length <= n ? [...a] : Array.from({ length: n }, (_, i) => a[Math.floor((i * a.length) / n)]));
  const MAX = 90;
  const boxes = upright.flatMap((p) => (p.h !== null && p.h > 0 ? [p.h] : []));
  const hMed = boxes.length ? median(boxes) : 0.1 * height;
  const torso = pick(upright, MAX).map((p) => ({ o: obs(p.t, p.torso.x, p.torso.y), sigma: Math.max(1.5, 0.035 * (p.h ?? hMed)) }));
  const footed = pts.filter((p) => p.footY !== null);
  const lowest = (p: (typeof pts)[number]) => {
    const near = footed.filter((q) => Math.abs(q.tRel - p.tRel) <= STANCE_S).map((q) => q.footY! - q.torso.y).sort((a, b) => b - a);
    return p.torso.y + near[near.length > 3 ? 1 : 0];
  };
  const feet = pick(pts, MAX).flatMap((p) => (p.footY === null ? [] : [{ o: obs(p.t, p.torso.x, lowest(p)), sigma: Math.max(2, 0.07 * (p.h ?? hMed)) }]));
  const heads = pick(upright, MAX).flatMap((p) => (p.boxTop === null ? [] : [{ o: obs(p.t, p.torso.x, p.boxTop), sigma: Math.max(2, 0.05 * (p.h ?? hMed)) }]));
  // Neighbouring frames share their errors (stride, box habits): count about 4 independent samples a second.
  const eff = Math.min(40, 4 * Math.max(1, pts[pts.length - 1].tRel - pts[0].tRel));
  const share = (n: number) => Math.sqrt(Math.min(1, eff / Math.max(1, n)));
  const marks = (input.marks ?? []).filter((m) => Number.isFinite(m.x) && Number.isFinite(m.y)).map((m) => ({ o: obs(m.t, m.x, m.y), d: m.distanceM, sigma: m.sigmaM }));
  const T = input.sprintTimeS ?? 0;
  const sprint = T > 4 ? pick(pts.filter((p) => p.tRel > 0.12 * T && p.tRel < 0.9 * T), 24).map((p) => ({ o: obs(p.t, p.torso.x, p.torso.y), t: p.tRel })) : [];
  const level = pick(pts, 7).map((p) => obs(p.t, cx, cy));

  // Views per path correction, kept for the few in play while the solver differentiates.
  let views: { fix: PathFix; seen: View[] }[] = [];
  const viewOf = (o: Obs, fix: PathFix): View => {
    let v = views.find((q) => q.fix.g === fix.g && q.fix.bx === fix.bx && q.fix.by === fix.by);
    if (!v) views = [(v = { fix, seen: [] }), ...views.slice(0, 11)];
    return (v.seen[o.at] ??= path.view(o.k, o.u, fix));
  };
  /** Viewing direction of an observation in reference axes. */
  const rayRef = (o: Obs, fix: PathFix): Vec3 => {
    const { R, f } = viewOf(o, fix);
    const m = (1 + path.kappa(fix) * (o.x * o.x + o.y * o.y)) / f;
    return apply(transpose(R), [o.x * m, o.y * m, 1]);
  };
  /** Pixels from an image point to the image of a world plane through the camera (unit normal N, reference axes). */
  const planePx = (o: Obs, N: Vec3, fix: PathFix): number => {
    const { R, f } = viewOf(o, fix);
    const n = apply(R, N);
    const m = 1 + path.kappa(fix) * (o.x * o.x + o.y * o.y);
    return (n[0] * o.x * m + n[1] * o.y * m + n[2] * f) / Math.max(1e-6, Math.hypot(n[0], n[1]));
  };

  // ---------- Which way the race goes on screen ----------
  const end = pts[pts.length - 1];
  const uS = rayRef(obs(pts[0].t, pts[0].torso.x, pts[0].torso.y), NO_FIX);
  const uF = rayRef(obs(end.t, end.torso.x, end.torso.y), NO_FIX);
  const dir: 1 | -1 = cross(uS, uF)[1] >= 0 ? 1 : -1; // y is down: +x turn has a +y axis

  // Parameters: small rotation (3), s0, ln L, ln h, torso height, ln focal scale, ln (visible height ÷ height),
  // foot height, background offset x and y (fractions of the frame), ln (sprint time constant ÷ typical).
  const PF0 = Math.log(0.97);
  const build = (p: readonly number[], R0: Mat3) => ({
    Rw: mul(expSO3([p[0], p[1], p[2]]), R0),
    s0: p[3],
    L: Math.exp(p[4]),
    h: Math.exp(p[5]),
    zt: p[6],
    fix: { g: Math.exp(p[7]), bx: p[10] * width, by: p[11] * height },
    pf: Math.exp(p[8]),
    zf: p[9],
    tau: SPRINT_TAU_S * Math.exp(p[12]),
  });
  /** Plane through the camera and the ground line at distance d (contains the sideways axis). */
  const linePlane = (Rw: Mat3, h: number, s0: number, d: number) => normalise(apply(Rw, [h, 0, dir * (d - s0)]));
  /** Plane through the camera and the lane line at height z (contains the track axis). */
  const lanePlane = (Rw: Mat3, L: number, h: number, z: number) => normalise(apply(Rw, [0, h - z, L]));

  /** Points on painted lane lines, once recognised: y is where that line runs. */
  let painted: { o: Obs; y: number }[] = [];
  const onPaint = ({ Rw, L, h, fix }: ReturnType<typeof build>, sigmaPx: number): number[] => {
    const w = Math.sqrt(Math.min(1, PAINT_EFFECTIVE / painted.length));
    return painted.map(({ o, y }) => w * soft(planePx(o, lanePlane(Rw, L + y, h, 0), fix) / (sigmaPx * pxUnit)));
  };
  /** `sub`: use every sub-th sample. `coarse`: first pass from a rough start, where the lines must keep pulling
   *  however far off they are (the robust form would write them off as mistakes). */
  const residualsFor = (R0: Mat3, sub: number, coarse = false) => (p: readonly number[]): number[] => {
    const { Rw, s0, L, h, zt, fix, pf, zf, tau } = build(p, R0);
    const up: Vec3 = [Rw[2], Rw[5], Rw[8]];
    const r: number[] = [];
    for (const { o, d, sigma } of lineObs) {
      // A tap above the horizon cannot be on the ground.
      if (dot(rayRef(o, fix), up) > 0) r.push(50);
      else {
        const e = planePx(o, linePlane(Rw, h, s0, d), fix) / sigma;
        r.push(coarse ? e / 4 : 3 * soft(e / 3));
      }
    }
    const along = (set: readonly { o: Obs; sigma: number }[], z: number) => {
      const N = lanePlane(Rw, L, h, z);
      const w = share(set.length) * Math.sqrt(sub);
      for (let i = 0; i < set.length; i += sub) r.push(w * soft(planePx(set[i].o, N, fix) / set[i].sigma));
    };
    along(torso, zt);
    if (painted.length) {
      // The ground is seen now: no need to guess it from bodies, whose boxes end anywhere between the shins and the shadow.
      r.push(...onPaint(build(p, R0), coarse ? 4 * PAINT_SIGMA_PX : PAINT_SIGMA_PX));
    } else {
      along(feet, zf);
      along(heads, H * pf);
    }
    // People hold (and mount) cameras roughly level.
    for (const o of level) {
      const { R } = viewOf(o, fix);
      r.push(dot([R[0], R[1], R[2]], up) / 0.09 / Math.sqrt(level.length));
    }
    r.push((zt - TORSO_FRACTION * H) / (0.05 * H), p[7] / (k1 !== 0 ? SOLVED_FOCAL_SIGMA : FOCAL_SIGMA), (path.kappa(fix) * cx * cx) / edgeSigma, (p[8] - PF0) / 0.05, (zf - FOOT_Z_M) / FOOT_Z_SIGMA_M, p[10] / 0.15, p[11] / 0.25);
    r.push(p[12] / 0.2);
    const torsoS = (o: Obs) => {
      const d = apply(transpose(Rw), rayRef(o, fix));
      return d[1] > 1e-3 ? s0 + (dir * L * d[0]) / d[1] : 1e3;
    };
    const groundY = (o: Obs) => {
      const d = apply(transpose(Rw), rayRef(o, fix));
      return d[2] < -1e-6 ? (-h * d[1]) / d[2] - L : 1e3;
    };
    for (const { d, near, far, mid } of spans) {
      const width = Math.abs(groundY(far) - groundY(near));
      const sideways = 0.1 + 0.35 * Math.min(20, Math.max(0, width - LANE_WIDTH_M));
      // Compared by bearing, which does not depend on how well the low angle to the ground is known.
      r.push(soft((torsoS(mid) - d) / Math.hypot(0.05, (sideways * (d - s0)) / L)));
    }
    for (const m of marks) r.push(soft((torsoS(m.o) - m.d) / m.sigma));
    // About three independent looks at the speed curve.
    const wS = Math.sqrt(3 / Math.max(3, sprint.length)) / SPRINT_SIGMA_M;
    const run = (t: number) => t - tau * (1 - Math.exp(-t / tau));
    for (const { o, t } of sprint) {
      const want = input.startM + ((input.finishM - input.startM) * run(t)) / run(T);
      r.push(2 * soft(((torsoS(o) - want) * wS) / 2));
    }
    r.push((p[5] - Math.log(5)) / 1.5, (p[4] - Math.log(25)) / 1.5);
    return r.map((v) => (Number.isFinite(v) ? v : 1e3));
  };

  // ---------- Initialisation ----------
  // For each focal scale the torso directions sweep one plane: camera plus lane. Two angles stay unknown: where along that plane the
  // track's sideways direction lies (a) and how steeply the plane tips down (e). For each pair, the first and
  // last line fix position and scale in closed form.
  const fixes = [...lineObs, ...marks];
  const byD = [...new Set(fixes.map((l) => l.d))].sort((a, b) => a - b);
  const lined = new Set(lineObs.map((l) => l.d));
  // The start mark sits next to the start line; the line is the better one to begin from.
  const firstD = byD.find((d) => lined.has(d) && d < byD[byD.length - 1] - 5) ?? byD[0];
  const lastD = [...byD].reverse().find((d) => lined.has(d) && d > firstD + 5) ?? byD[byD.length - 1];
  const zt0 = TORSO_FRACTION * H;
  const starts: { p: number[]; R0: Mat3; c: number }[] = [];
  const mix = (a: number, u: Vec3, b: number, v: Vec3): Vec3 => [a * u[0] + b * v[0], a * u[1] + b * v[1], a * u[2] + b * v[2]];
  for (const g0 of [0.7, 0.85, 1, 1.2, 1.45, 1.75, 2.1]) {
    const S = new Array<number>(9).fill(0);
    let mean: Vec3 = [0, 0, 0];
    for (const { o } of torso) {
      const u = normalise(rayRef(o, { ...NO_FIX, g: g0 }));
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) S[3 * i + j] += u[i] * u[j];
      mean = mix(1, mean, 1, u);
    }
    let n = smallestEigenvector(S);
    if (Math.abs(n[1]) < 0.5) n = [0, -1, 0]; // hardly any sweep: trust the camera's own level
    if (n[1] > 0) n = [-n[0], -n[1], -n[2]]; // up is −y
    const ends = [firstD, lastD].map((d) => {
      let u: Vec3 = [0, 0, 0];
      for (const q of fixes) if (q.d === d) u = mix(1, u, 1, normalise(rayRef(q.o, { ...NO_FIX, g: g0 })));
      return { d, u: normalise(u) };
    });
    const q0 = normalise(mix(1, mean, -dot(mean, n), n));
    const r0 = cross(q0, n);
    for (let deg = -84; deg <= 84; deg += 3) {
      const a = (deg * Math.PI) / 180;
      const q = mix(Math.cos(a), q0, Math.sin(a), r0);
      const right = cross(q, n);
      for (const e of [0.005, 0.03, 0.07, 0.13, 0.2, 0.3, 0.45]) {
        const fwd = mix(Math.cos(e), q, Math.sin(e), n);
        const up = mix(-Math.sin(e), q, Math.cos(e), n);
        const f0 = dot(ends[0].u, fwd);
        const f1 = dot(ends[1].u, fwd);
        if (f0 < 0.02 || f1 < 0.02) continue;
        const t0 = dot(ends[0].u, right) / f0;
        const t1 = dot(ends[1].u, right) / f1;
        const spread = dir * (t1 - t0);
        if (spread < 1e-3) continue;
        const L = (ends[1].d - ends[0].d) / spread;
        if (L < 1.5 || L > 500) continue;
        const h = Math.max(0.4, L * Math.tan(e) + zt0);
        const R0: Mat3 = [right[0], fwd[0], up[0], right[1], fwd[1], up[1], right[2], fwd[2], up[2]];
        const p = [0, 0, 0, ends[0].d - dir * L * t0, Math.log(L), Math.log(h), zt0, Math.log(g0), PF0, FOOT_Z_M, 0, 0, 0];
        let c = 0;
        for (const v of residualsFor(R0, 6)(p)) c += v * v;
        starts.push({ p, R0, c });
      }
    }
  }
  if (!starts.length) return null;
  starts.sort((a, b) => a.c - b.c);
  // Refine a few clearly different starts on a subset, then the best on everything.
  const chosen: typeof starts = [];
  for (const s of starts) {
    if (chosen.length >= 8) break;
    if (chosen.every((c) => Math.abs(c.p[3] - s.p[3]) > 4 || Math.abs(c.p[4] - s.p[4]) > 0.2 || Math.abs(c.p[5] - s.p[5]) > 0.4 || Math.abs(c.p[7] - s.p[7]) > 0.1)) chosen.push(s);
  }
  const lower = [-1, -1, -1, -1e4, 0, Math.log(0.3), 0.35 * H, -0.8, Math.log(0.75), -0.1, -0.8, -0.8, -0.7];
  const upper = [1, 1, 1, 1e4, Math.log(600), Math.log(120), 0.85 * H, 1.2, Math.log(1.15), 0.3, 0.8, 0.8, 0.7];
  // Several valleys exist (nearer camera and shorter lens, or the reverse): the best few go through to the end.
  const rough = chosen
    .map((c) => {
      const a = levenbergMarquardt(residualsFor(c.R0, 3, true), c.p, { lower, upper, maxIter: 30, tol: 1e-4 });
      const b = levenbergMarquardt(residualsFor(c.R0, 3), a.params, { lower, upper, maxIter: 30, tol: 1e-4 });
      return { R0: c.R0, p: b.params, cost: b.cost };
    })
    .sort((a, b) => a.cost - b.cost)
    .slice(0, 2)
    .map((c) => ({ R0: c.R0, fit: levenbergMarquardt(residualsFor(c.R0, 1), c.p, { lower, upper, maxIter: 60, tol: 1e-7 }) }));
  const first = rough.sort((a, b) => a.fit.cost - b.fit.cost)[0];
  const R0 = first.R0;
  let fit = first.fit;
  const residuals = residualsFor(R0, 1);
  let laneM: number | null = null;

  // ---------- Painted lanes ----------
  // The camera is now right to within a lane sideways, which leaves two questions: which painted line is which, and how
  // wide the lanes are. Then everything is settled once more on the lines themselves.
  const marksSeen = (input.stripes ?? []).map(({ t, points }) => ({
    t,
    points: points.map((q) => ({ o: obs(t, q.x, q.y), ahead: obs(t, q.x + 6 * Math.cos(q.a), q.y + 6 * Math.sin(q.a)) })),
  }));
  type Cam = ReturnType<typeof build>;
  const look = (o: Obs, c: Cam) => apply(transpose(c.Rw), rayRef(o, c.fix));
  /** Lines that run along the track, per frame: where across it. */
  const alongTrack = (c: Cam) =>
    marksSeen.map(({ points }) =>
      points.flatMap(({ o, ahead }) => {
        const a = look(o, c);
        const b = look(ahead, c);
        if (a[2] > -1e-3 || b[2] > -1e-3) return [];
        const [ya, yb] = [a, b].map((d) => (-c.h * d[1]) / d[2] - c.L);
        const [xa, xb] = [a, b].map((d) => (-c.h * d[0]) / d[2]);
        const s = c.s0 + dir * xa;
        return Math.abs(ya) < 11 && Math.abs(yb - ya) < 0.08 * Math.abs(xb - xa) && s > input.startM && s < input.finishM + 5 ? [{ o, y: ya, s }] : [];
      }),
    );
  const lineOf = (y: number, w: number) => (Math.floor(y / w) + 0.5) * w;
  /** How far the lines lie to the far side of where they should be (runner in the middle of a lane), by frame. */
  const offsets = (frames: ReturnType<typeof alongTrack>, w: number): (number | null)[] => {
    const best = frames.map((ps) => {
      const near = ps.filter((p) => Math.abs(p.y) < 3.2);
      let top = { c: 0, q: 0 };
      if (near.length < 8) return top;
      for (let i = 0; i < 40; i++) {
        const c = (i / 40 - 0.5) * w;
        let q = 0;
        let n = 0;
        for (const { y } of near) {
          const weight = Math.exp((-y * y) / 8);
          n += weight;
          q += weight * Math.exp(-(((y - c - lineOf(y - c, w)) / 0.1) ** 2) / 2);
        }
        if (q / n > top.q) top = { c, q: q / n };
      }
      return top;
    });
    // From the clearest frame outwards: the camera errs by nearly the same amount in the next frame.
    const from = best.reduce((a, b, i) => (b.q > best[a].q ? i : a), 0);
    const out: (number | null)[] = best.map(() => null);
    for (const way of [1, -1]) {
      let last = best[from].c;
      for (let i = from; i >= 0 && i < best.length; i += way) {
        if (best[i].q < 0.4) continue;
        out[i] = last = best[i].c + w * Math.round((last - best[i].c) / w);
      }
    }
    return out;
  };
  /** Steepness of the lines of sight to somebody's torso (median), and speed along the track wherever across it. */
  const steepness = (os: readonly Obs[], c: Cam) => median(os.map((o) => look(o, c)).map((d) => (d[1] > 1e-3 ? -d[2] / d[1] : 0)));
  const speed = (os: readonly Obs[], span: number, c: Cam) => {
    const [a, b] = [os[0], os[os.length - 1]].map((o) => look(o, c)).map((d) => (dir * d[0]) / Math.max(1e-6, -d[2]));
    return (b - a) / Math.max(1e-6, span);
  };
  const recogniseLanes = () => {
    const c0 = build(fit.params, R0);
    const seen = alongTrack(c0);
    const mine = torso.map((q) => q.o);
    const pace = speed(mine, upright[upright.length - 1].t - upright[0].t, c0);
    // Officials and spectators who walk or run along are in no lane.
    const rivals = (input.others ?? [])
      .filter((q) => q.length >= 4)
      .map((q) => ({ os: pick(q, 40).map((k) => obs(k.t, k.x, k.y)), span: q[q.length - 1].t - q[0].t }))
      .filter((q) => speed(q.os, q.span, c0) > 0.75 * pace)
      .sort((a, b) => b.span - a.span)
      .map((q) => q.os)
      // Somebody followed in pieces counts once.
      .filter((os, i, all) => [mine, ...all.slice(0, i)].every((o) => Math.abs(1 / steepness(os, c0) - 1 / steepness(o, c0)) * (c0.h - c0.zt) > 0.4));
    /** χ² of everybody's place in the lanes, for this camera with the ground `up` metres lower. */
    const placed = (c: Cam, up: number, w: number, beyond?: number) => laneCost([mine, ...rivals].map((os) => steepness(os, c)), c.L, c.h - c.zt, c.zt + up, w, beyond);
    /** Lanes on the far side of the tapped runner's: up to the first line that is not there where it would be in the picture. */
    const lanesBeyond = (c: Cam, w: number): number => {
      const cam = makeCamera(path, c.Rw, c.s0, c.L, c.h, dir, c.fix, k1, cx, cy);
      const frames = alongTrack(c);
      for (let n = 0; n < 8; n++) {
        const y = (n + 0.5) * w;
        let there = 0;
        let due = 0;
        marksSeen.forEach(({ t }, i) => {
          for (let s = input.startM + 5; s <= input.finishM; s += 5) {
            const p = cam.project(s, y, 0, t);
            if (!p || p.x < 0.05 * width || p.x > 0.95 * width || p.y < 0.05 * height || p.y > 0.95 * height) continue;
            due++;
            if (frames[i].some((q) => Math.abs(q.y - y) < 0.2 * w && Math.abs(q.s - s) < 2.5)) there++;
          }
        });
        if (due >= 20 && there < 0.25 * due) return n - 1;
      }
      return 10;
    };
    /** Fit the camera to the lines, given how far they are off now. */
    const settle = (w: number, off: readonly (number | null)[], up: number) => {
      let p = [...fit.params];
      p[5] = Math.log(Math.max(0.4, c0.h + up));
      p[6] = Math.min(upper[6], Math.max(lower[6], c0.zt + up));
      let cost = Infinity;
      // Nearest lines first: farther ones are only told apart once the scale is right.
      for (const [round, reach] of [2, 4, 8].entries()) {
        const frames = round ? alongTrack(build(p, R0)) : seen;
        const all = frames.flatMap((ps, i) => {
          const c = round ? 0 : off[i];
          return c === null ? [] : ps.map(({ o, y }) => ({ o, y: lineOf(y - c, w) })).filter((q) => Math.abs(q.y) < reach * w);
        });
        if (all.length < 40) return null;
        painted = pick(all, 120);
        const r = levenbergMarquardt(residualsFor(R0, 1, round === 0), p, { lower, upper, maxIter: 12, tol: 1e-4 });
        p = r.params;
        cost = r.cost;
      }
      // Which lane: by the others, by his own height, and by where he meets the marks and lines (parallax). The painted points
      // are not the same ones for each answer.
      const c = build(p, R0);
      const paint = sumSq(onPaint(c, PAINT_SIGMA_PX));
      const place = cost - paint + placed(c, 0, w, lanesBeyond(c, w));
      return paint < 1.5 * PAINT_EFFECTIVE ? { w, p, painted, place } : null;
    };
    const own = steepness(mine, c0);
    const fits = LANE_WIDTHS_M.flatMap((w) => {
      painted = [];
      const off = offsets(seen, w);
      const known = off.filter((c): c is number => c !== null);
      if (known.length < 4) return [];
      const mid = median(known);
      // Which lane is his? A first look, then a second one with the camera each answer leads to.
      const ways = [-1, 0, 1]
        .map((k) => ({ k, up: -(mid + k * w) * own }))
        .map((q) => ({ ...q, c: placed(c0, q.up, w) + ((c0.zt + q.up - UPRIGHT_TORSO_FRACTION * H) / Math.hypot(OWN_TORSO_SIGMA_M, OFF_LANE_SIGMA_M * own)) ** 2 }));
      const least = Math.min(...ways.map((q) => q.c));
      const done = ways.filter((q) => q.c < least + 8).flatMap((q) => settle(w, off.map((c) => (c === null ? null : c + q.k * w)), q.up) ?? []);
      done.sort((a, b) => a.place - b.place);
      return done.length ? [{ ...done[0], clear: !(done[1]?.place - done[0].place < LANE_CLEAR) }] : [];
    });
    painted = [];
    const best = fits.sort((a, b) => a.place - b.place)[0];
    return best?.clear ? best : null;
  };
  if (marksSeen.length) {
    const r = recogniseLanes();
    if (r) {
      laneM = r.w;
      painted = r.painted;
      fit = levenbergMarquardt(residuals, r.p, { lower, upper, maxIter: 30, tol: 1e-6 });
    }
  }
  const P = fit.params;
  const sol = build(P, R0);
  /** Lines at a regular distance around the runner's own path, in most frames at the same place. */
  const nearestLane = (): TrackCameraResult['paintedLane'] => {
    const seen = alongTrack(sol);
    let best: (PaintedLane & { spread: number }) | null = null;
    // The scale sideways is only known to about a tenth: try the widths around the real ones.
    for (const real of LANE_WIDTHS_M) for (const k of [0.92, 0.96, 1, 1.04, 1.08, 1.12]) {
      const w = real * k;
      const known = offsets(seen, w).flatMap((c, i) => (c === null ? [] : [{ t: marksSeen[i].t, middleM: c }]));
      if (known.length < Math.max(6, 0.4 * seen.length)) continue;
      // From picture to picture the lanes stay put; the wrong width makes them wander.
      const steps = median(known.slice(1).map((k, i) => Math.abs(k.middleM - known[i].middleM)));
      const mid = median(known.map((k) => k.middleM));
      const spread = (steps + 0.2 * median(known.map((k) => Math.abs(k.middleM - mid)))) / (known.length / seen.length);
      if (!best || spread < best.spread) best = { widthM: w, seen: known.map((k) => ({ ...k, middleM: k.middleM - w * Math.round(mid / w) })), spread };
    }
    return best && best.spread < 0.15 ? { widthM: best.widthM, seen: best.seen } : null;
  };
  const cameraFor = (p: readonly number[]) => {
    const b = build(p, R0);
    return makeCamera(path, b.Rw, b.s0, b.L, b.h, dir, b.fix, k1, cx, cy);
  };

  // ---------- Quality ----------
  let sq = 0;
  for (const { o, d } of lineObs) sq += planePx(o, linePlane(sol.Rw, sol.h, sol.s0, d), sol.fix) ** 2;
  const lineRmsPx = lineObs.length ? Math.sqrt(sq / lineObs.length) : 0;
  const torsoPlane = lanePlane(sol.Rw, sol.L, sol.h, sol.zt);
  const laneRmsPx = median(torso.map(({ o }) => Math.abs(planePx(o, torsoPlane, sol.fix))));

  // Parameter covariance (JᵀJ)⁻¹, enlarged when the fit is worse than the assumed noise.
  const m = P.length;
  const step = P.map((v) => 1e-5 * Math.max(0.01, Math.abs(v)));
  const nudged = (j: number, sign: number) => P.map((v, k) => (k === j ? v + sign * step[j] : v));
  const cols = P.map((_, j) => {
    const rp = residuals(nudged(j, 1));
    const rm = residuals(nudged(j, -1));
    return rp.map((v, i) => (v - rm[i]) / (2 * step[j]));
  });
  const JtJ = cols.map((a, i) => cols.map((b, j) => a.reduce((acc, v, k) => acc + v * b[k], i === j ? 1e-9 : 0)));
  const chi = Math.max(1, fit.cost / Math.max(1, lineObs.length + (painted.length ? eff + Math.min(PAINT_EFFECTIVE, painted.length) : 3 * eff) + 6 - m));
  const cov = P.map((_, c) => solveLinear(JtJ, P.map((__, k) => (k === c ? 1 : 0))));
  const variants = P.map((_, j) => [cameraFor(nudged(j, 1)), cameraFor(nudged(j, -1))] as const);
  const sigmaS = (t: number, x: number, y: number) => {
    const grad = variants.map(([a, b], j) => (a.distanceOf(x, y, t, H) - b.distanceOf(x, y, t, H)) / (2 * step[j]));
    let v = 0;
    for (let a = 0; a < m; a++) {
      const row = cov[a];
      if (!row) return Infinity;
      for (let b = 0; b < m; b++) v += grad[a] * row[b] * grad[b];
    }
    return Math.sqrt(Math.max(0, v * chi));
  };

  const drawn = new Set(lines.filter((l) => !isStub(l)).map((l) => l.distanceM)).size;
  let worst = 0;
  for (const p of pick(pts, 12)) worst = Math.max(worst, sigmaS(p.t, p.torso.x, p.torso.y));
  let rank = drawn >= 3 ? 2 : drawn >= 2 ? 1 : 0;
  if (worst > 0.6 || lineRmsPx > 6 * pxUnit) rank = 0;
  else if (worst > 0.25 || lineRmsPx > 3 * pxUnit) rank = Math.min(rank, 1);
  return {
    camera: cameraFor(P),
    s0: sol.s0,
    L: sol.L,
    cameraHeightM: sol.h,
    torsoHeightM: sol.zt,
    lineRmsPx,
    laneRmsPx,
    sigmaS,
    focalScale: sol.fix.g,
    laneWidthM: laneM,
    paintedLane: marksSeen.length ? nearestLane() : null,
    confidence: rank === 2 ? 'high' : rank === 1 ? 'medium' : 'low',
  };
}
