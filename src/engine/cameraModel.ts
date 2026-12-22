// Camera model (brief §4.4): a camera at one point that only rotates (pans). Tripod = zero pan.
// Pure TS, sport-agnostic: maps between along-track distance s (metres) and screen x (pixels).
//
// Conventions (see CLAUDE.md):
//   θ(t) = θ0 + k · pan(t)                    camera heading, radians, from the lane perpendicular
//   φ     = θ + atan((x − cx) / f)             bearing of a screen column
//   s     = s0 + dir · L · tan φ               dir = +1 when distance increases with screen x (L→R)
//   z     = L · cos(φ − θ) / cos φ             depth along the optical axis (used for pixel heights)

import type { CameraPosition } from '../types';
import { bracket, levenbergMarquardt, median, solveLinear } from './numeric';

export const DEFAULT_POSTURE_FACTOR = 0.9;
export const DEFAULT_HFOV_DEG = 67;

export interface CameraParams {
  /** Focal length in pixels (treated as known; k absorbs its error for pans). */
  f: number;
  /** Principal point x (image centre). */
  cx: number;
  /** Perpendicular distance from the camera to the lane, metres. */
  L: number;
  /** Track distance of the point nearest the camera, metres. */
  s0: number;
  /** Initial heading, radians. */
  theta0: number;
  /** Pan-scale factor (≈ 1). */
  k: number;
  /** +1: distance increases to the right of the screen. −1: right-to-left. */
  dir: 1 | -1;
}

export function focalFromHfov(imageWidthPx: number, hfovDeg = DEFAULT_HFOV_DEG): number {
  return imageWidthPx / 2 / Math.tan(((hfovDeg * Math.PI) / 180) / 2);
}

export function heading(cam: CameraParams, pan: number): number {
  return cam.theta0 + cam.k * pan;
}

export function bearingOfX(cam: CameraParams, x: number, pan: number): number {
  return heading(cam, pan) + Math.atan((x - cam.cx) / cam.f);
}

/** Along-track distance seen at screen column x. */
export function sFromScreenX(cam: CameraParams, x: number, pan: number): number {
  return cam.s0 + cam.dir * cam.L * Math.tan(bearingOfX(cam, x, pan));
}

function bearingOfS(cam: CameraParams, s: number): number {
  return Math.atan((cam.dir * (s - cam.s0)) / cam.L);
}

/** Screen column of track distance s. NaN if the point is behind the camera. */
export function screenXFromS(cam: CameraParams, s: number, pan: number): number {
  const a = bearingOfS(cam, s) - heading(cam, pan);
  if (Math.abs(a) >= Math.PI / 2 - 1e-6) return NaN;
  return cam.cx + cam.f * Math.tan(a);
}

/** Euclidean range from the camera to track distance s (= L / cos φ). */
export function rangeAtS(cam: CameraParams, s: number): number {
  return cam.L / Math.cos(bearingOfS(cam, s));
}

/** Depth along the optical axis: the quantity that sets image scale in a pinhole camera. */
export function depthAtS(cam: CameraParams, s: number, pan: number): number {
  return rangeAtS(cam, s) * Math.cos(bearingOfS(cam, s) - heading(cam, pan));
}

/** Expected pixel height of a person of height H at track distance s. */
export function pixelHeightAtS(cam: CameraParams, s: number, pan: number, heightM: number, posture = DEFAULT_POSTURE_FACTOR): number {
  return (cam.f * heightM * posture) / depthAtS(cam, s, pan);
}

/** Lateral offset (e.g. an adjacent lane 1.22 m further away) changes the perpendicular distance. */
export function withLaneOffset(cam: CameraParams, depthOffsetM: number): CameraParams {
  return { ...cam, L: cam.L + depthOffsetM };
}

// ---------------- Solver ----------------

export interface ScreenObservation {
  /** Accumulated pan angle at this frame (radians, from motion estimation; 0 for a tripod). */
  pan: number;
  /** Runner torso screen x. */
  x: number;
}

export interface AnchorObservation extends ScreenObservation {
  distanceM: number;
}

export interface HeightObservation extends ScreenObservation {
  hPx: number;
  /** Real time (s). When given, heights are aggregated over time windows rather than sample counts. */
  t?: number;
}

export interface CameraSolveInput {
  f: number;
  cx: number;
  anchors: AnchorObservation[];
  /** Upright frames only (exclude the drive phase). Aggregated by median over `heightWindowS` seconds of
   *  real time (≈2 strides, so gait phase averages out) when observations carry `t`, else over
   *  `heightWindow` samples. */
  heights: HeightObservation[];
  athleteHeightM: number;
  postureFactor?: number;
  mode: 'tripod' | 'pan';
  cameraPosition: CameraPosition;
  /** Start and finish distance of the segment filmed (for the s0 prior). */
  segmentStartM: number;
  segmentEndM: number;
  heightWindow?: number;
  heightWindowS?: number;
}

export interface CameraSolveResult {
  cam: CameraParams;
  /** Fitted upright box height ÷ standing height (free, with a weak prior at postureFactor). */
  postureFactor: number;
  anchorRmsM: number;
  heightRmsRel: number;
  confidence: 'high' | 'medium' | 'low';
  /** 1σ along-track uncertainty (m) of the mapped distance at a screen observation, from the solve's
   *  parameter covariance (scaled up by the reduced χ² when the fit is worse than the assumed noise). */
  sigmaS: (x: number, pan: number) => number;
}

const ANCHOR_SIGMA_M = 0.02;
const HEIGHT_SIGMA_REL = 0.05;
const K_PRIOR_SIGMA = 0.05;
const S0_PRIOR_SIGMA_FRAC = 0.35;
/** Weak prior on the posture factor (log space): ~6%. Height scale and camera distance are otherwise
 *  confounded; letting the data fit the scale leaves L to the anchors and θ0 to the height shape. */
const POSTURE_PRIOR_SIGMA_LOG = 0.06;

export function s0Prior(pos: CameraPosition, startM: number, endM: number): number {
  const D = endM - startM;
  return startM + (pos === 'nearStart' ? 0.15 : pos === 'nearFinish' ? 0.85 : 0.5) * D;
}

/** Median-aggregate height observations over windows of n consecutive frames. */
export function aggregateHeightsByTime(obs: readonly HeightObservation[], windowS: number): HeightObservation[] {
  const sorted = [...obs].sort((a, b) => a.t! - b.t!);
  const out: HeightObservation[] = [];
  let i = 0;
  while (i < sorted.length) {
    const t0 = sorted[i].t!;
    let j = i;
    while (j < sorted.length && sorted[j].t! < t0 + windowS) j++;
    const w = sorted.slice(i, j);
    if (w.length >= 3) {
      const mid = w[w.length >> 1];
      const hs = w.map((o) => o.hPx).sort((a, b) => a - b);
      out.push({ pan: mid.pan, x: mid.x, t: mid.t, hPx: median(hs) });
    }
    i = j;
  }
  return out;
}

export function aggregateHeights(obs: readonly HeightObservation[], n: number): HeightObservation[] {
  if (n <= 1) return [...obs];
  const out: HeightObservation[] = [];
  for (let i = 0; i + n <= obs.length; i += n) {
    const w = obs.slice(i, i + n);
    const mid = w[n >> 1];
    out.push({ pan: mid.pan, x: mid.x, hPx: median(w.map((o) => o.hPx)) });
  }
  return out;
}

/**
 * Least-squares solve for (L, s0, θ0, k). Anchors are hard (2 cm σ), runner heights soft (5% σ on
 * log height, window medians), k has a weak prior towards 1 (fixed in tripod mode), s0 a weak prior from
 * the coach's "where was the camera" answer.
 */
/** Linearised uncertainty propagation: cov = (JᵀJ)⁻¹·max(1, χ²/dof), σ_g = √(∇gᵀ·cov·∇g). */
function parameterSigma(residuals: (p: number[]) => number[], p: number[], fixed: boolean[], g: (p: number[], x: number, pan: number) => number): (x: number, pan: number) => number {
  const free = p.map((_, i) => i).filter((i) => !fixed[i]);
  const r0 = residuals(p);
  const step = (i: number) => 1e-6 * Math.max(1, Math.abs(p[i]));
  const J: number[][] = r0.map(() => new Array(free.length).fill(0));
  free.forEach((pi, j) => {
    const h = step(pi);
    const pp = [...p];
    const pm = [...p];
    pp[pi] += h;
    pm[pi] -= h;
    const rp = residuals(pp);
    const rm = residuals(pm);
    for (let k = 0; k < r0.length; k++) J[k][j] = (rp[k] - rm[k]) / (2 * h);
  });
  const n = free.length;
  const JtJ = Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => J.reduce((acc, row) => acc + row[a] * row[b], 0)));
  const dof = Math.max(1, r0.length - n);
  const scale = Math.max(1, r0.reduce((acc, v) => acc + v * v, 0) / dof);
  const cols = Array.from({ length: n }, (_, c) => solveLinear(JtJ.map((row) => [...row]), Array.from({ length: n }, (_, k) => (k === c ? 1 : 0))));
  if (cols.some((c) => c === null)) return () => Infinity;
  const cov = cols as number[][]; // symmetric: columns of the inverse are its rows
  return (x, pan) => {
    const grad = free.map((pi) => {
      const h = step(pi);
      const pp = [...p];
      const pm = [...p];
      pp[pi] += h;
      pm[pi] -= h;
      return (g(pp, x, pan) - g(pm, x, pan)) / (2 * h);
    });
    let v = 0;
    for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) v += grad[a] * cov[a][b] * grad[b];
    return Math.sqrt(Math.max(0, v * scale));
  };
}

export function solveCamera(input: CameraSolveInput): CameraSolveResult {
  const { f, cx, anchors } = input;
  if (anchors.length < 2) throw new Error('solveCamera: need at least two anchors (start and finish)');
  const posture = input.postureFactor ?? DEFAULT_POSTURE_FACTOR;
  const H = input.athleteHeightM;
  const heights = input.heights.length && input.heights.every((h) => h.t !== undefined)
    ? aggregateHeightsByTime(input.heights, input.heightWindowS ?? 0.45)
    : aggregateHeights(input.heights, input.heightWindow ?? 5);
  const D = input.segmentEndM - input.segmentStartM;
  const s0p = s0Prior(input.cameraPosition, input.segmentStartM, input.segmentEndM);
  const tripod = input.mode === 'tripod';

  // Direction from the anchors: bearing (with θ0 = 0, k = 1) must increase with distance when dir = +1.
  const sorted = [...anchors].sort((a, b) => a.distanceM - b.distanceM);
  const b0 = sorted[0].pan + Math.atan((sorted[0].x - cx) / f);
  const b1 = sorted[sorted.length - 1].pan + Math.atan((sorted[sorted.length - 1].x - cx) / f);
  const dir: 1 | -1 = b1 >= b0 ? 1 : -1;

  const makeCam = (p: number[]): CameraParams => ({ f, cx, L: p[0], s0: p[1], theta0: p[2], k: p[3], dir });
  const logPf0 = Math.log(posture);
  const residuals = (p: number[]): number[] => {
    const cam = makeCam(p);
    const pf = Math.exp(p[4]);
    const r: number[] = [];
    for (const a of anchors) r.push((sFromScreenX(cam, a.x, a.pan) - a.distanceM) / ANCHOR_SIGMA_M);
    for (const h of heights) {
      const s = sFromScreenX(cam, h.x, h.pan);
      const pred = pixelHeightAtS(cam, s, h.pan, H, pf);
      r.push(pred > 0 && Number.isFinite(pred) ? Math.log(h.hPx / pred) / HEIGHT_SIGMA_REL : 1e3);
    }
    if (!tripod) r.push((cam.k - 1) / K_PRIOR_SIGMA);
    r.push((cam.s0 - s0p) / (S0_PRIOR_SIGMA_FRAC * Math.max(D, 1)));
    r.push((p[4] - logPf0) / POSTURE_PRIOR_SIGMA_LOG);
    return r.map((v) => (Number.isFinite(v) ? v : 1e6));
  };

  // Coarse initialisation: grid over L and θ0; s0 from the first anchor.
  let best: number[] = [20, s0p, 0, 1, logPf0];
  let bestCost = Infinity;
  const a0 = sorted[0];
  for (let i = 0; i < 48; i++) {
    const L = 2 * Math.pow(250 / 2, i / 47);
    for (let j = -80; j <= 80; j += 1) {
      const th = (j * Math.PI) / 180;
      const phi = th + a0.pan + Math.atan((a0.x - cx) / f);
      if (Math.abs(phi) > 1.45) continue;
      const s0 = a0.distanceM - dir * L * Math.tan(phi);
      const p = [L, s0, th, 1, logPf0];
      const c = residuals(p).reduce((s, v) => s + v * v, 0);
      if (c < bestCost) {
        bestCost = c;
        best = p;
      }
    }
  }
  const res = levenbergMarquardt(residuals, best, {
    lower: [0.5, -1e4, -1.5, 0.5, Math.log(0.7)],
    upper: [1e4, 1e4, 1.5, 1.5, Math.log(1.05)],
    fixed: [false, false, false, tripod, heights.length < 3],
    maxIter: 300,
  });
  const cam = makeCam(res.params);
  const pfFit = Math.exp(res.params[4]);
  const aRes = anchors.map((a) => sFromScreenX(cam, a.x, a.pan) - a.distanceM);
  const hRes = heights.map((h) => Math.log(h.hPx / pixelHeightAtS(cam, sFromScreenX(cam, h.x, h.pan), h.pan, H, pfFit)));
  const anchorRmsM = Math.sqrt(aRes.reduce((s, v) => s + v * v, 0) / Math.max(1, aRes.length));
  const heightRmsRel = hRes.length ? Math.sqrt(hRes.reduce((s, v) => s + v * v, 0) / hRes.length) : NaN;
  let confidence: CameraSolveResult['confidence'] = 'high';
  if (anchors.length < 3) confidence = 'medium';
  if (anchorRmsM > 0.1 || !(heightRmsRel < 0.08) || heights.length < 3) confidence = 'low';
  else if (anchorRmsM > 0.05 || heightRmsRel > 0.05) confidence = confidence === 'high' ? 'medium' : 'low';
  const sigmaS = parameterSigma(residuals, res.params, [false, false, false, tripod, heights.length < 3], (p, x, pan) => sFromScreenX(makeCam(p), x, pan));
  return { cam, postureFactor: pfFit, anchorRmsM, heightRmsRel, confidence, sigmaS };
}

// ---------------- 1D projective mapping (M2 tripod calibration) ----------------

export interface Projective1D {
  kind: 'linear' | 'projective';
  /** x = (a + b·s) / (1 + c·s) */
  a: number;
  b: number;
  c: number;
  toX(s: number): number;
  toS(x: number): number;
  /** Local screen pixels per metre along the track at distance s (|dx/ds|). */
  pxPerM(s: number): number;
}

/**
 * Fit the 1D projective map from along-track distance to a screen coordinate.
 * For a straight lane seen by a fixed pinhole camera this is exact with 3 points (a Möbius map);
 * with 2 points it is the linear approximation.
 */
export function fitProjective1D(pairs: readonly { s: number; x: number }[]): Projective1D {
  if (pairs.length < 2) throw new Error('fitProjective1D: need at least two lines');
  let a = 0;
  let b = 0;
  let c = 0;
  let kind: Projective1D['kind'] = 'linear';
  const fitLinear = () => {
    const n = pairs.length;
    const ms = pairs.reduce((t, p) => t + p.s, 0) / n;
    const mx = pairs.reduce((t, p) => t + p.x, 0) / n;
    let sxx = 0;
    let sxy = 0;
    for (const p of pairs) {
      sxx += (p.s - ms) ** 2;
      sxy += (p.s - ms) * (p.x - mx);
    }
    b = sxy / sxx;
    a = mx - b * ms;
    c = 0;
    kind = 'linear';
  };
  if (pairs.length === 2) fitLinear();
  else {
    // a + b s − c s x = x   (linear least squares in a, b, c)
    const AtA = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const Atb = [0, 0, 0];
    for (const p of pairs) {
      const row = [1, p.s, -p.s * p.x];
      for (let i = 0; i < 3; i++) {
        Atb[i] += row[i] * p.x;
        for (let j = 0; j < 3; j++) AtA[i][j] += row[i] * row[j];
      }
    }
    const sol = solve3(AtA, Atb);
    const ss = pairs.map((p) => p.s);
    const lo = Math.min(...ss);
    const hi = Math.max(...ss);
    const span = hi - lo;
    const denomOk = sol && [lo - 0.5 * span, hi + 0.5 * span].every((s) => 1 + sol[2] * s > 0.05);
    if (sol && denomOk) {
      [a, b, c] = sol;
      kind = 'projective';
    } else fitLinear();
  }
  return {
    kind,
    a,
    b,
    c,
    toX: (s) => (a + b * s) / (1 + c * s),
    toS: (x) => (x - a) / (b - c * x),
    pxPerM: (s) => Math.abs((b - a * c) / (1 + c * s) ** 2),
  };
}

function solve3(A: number[][], b: number[]): number[] | null {
  const det = (m: number[][]) =>
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const d = det(A);
  if (Math.abs(d) < 1e-300) return null;
  return [0, 1, 2].map((k) => det(A.map((row, i) => row.map((v, j) => (j === k ? b[i] : v)))) / d);
}

// ---------------- Runner-relative fallback ----------------

export interface RunnerRelativeFrame {
  t: number;
  /** Runner torso screen x. */
  x: number;
  /** Runner pixel height. */
  hPx: number;
}

/**
 * Fallback when motion estimation fails: distance increments from the runner's apparent motion,
 * scaled by their pixel height (metres per pixel = H·posture / hPx), then rescaled piecewise so the
 * curve passes exactly through every anchor. Returns d at every frame time.
 *
 * Limitation: if the camera follows the runner (pan) and the pan is unknown, the runner's apparent
 * motion is mostly pan and this underestimates distance; the anchor rescale then carries the result.
 */
export function runnerRelativeDistance(
  frames: readonly RunnerRelativeFrame[],
  anchors: readonly { t: number; distanceM: number }[],
  heightM: number,
  dir: 1 | -1,
  posture = DEFAULT_POSTURE_FACTOR,
): { t: number; d: number }[] {
  if (frames.length === 0) return [];
  const raw: number[] = [0];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1];
    const b = frames[i];
    const mPerPx = (heightM * posture) / (0.5 * (a.hPx + b.hPx));
    raw.push(raw[i - 1] + dir * (b.x - a.x) * mPerPx);
  }
  const ts = frames.map((f) => f.t);
  const rawAt = (t: number) => {
    const i = bracket(ts, t);
    if (ts.length < 2) return raw[0];
    const u = (t - ts[i]) / (ts[i + 1] - ts[i]);
    return raw[i] + Math.max(0, Math.min(1, u)) * (raw[i + 1] - raw[i]);
  };
  const an = [...anchors].sort((p, q) => p.t - q.t).map((a) => ({ ...a, r: rawAt(a.t) }));
  if (an.length === 0) return frames.map((f, i) => ({ t: f.t, d: raw[i] }));
  if (an.length === 1) return frames.map((f, i) => ({ t: f.t, d: an[0].distanceM + raw[i] - an[0].r }));
  return frames.map((f, i) => {
    let j = 0;
    while (j < an.length - 2 && f.t > an[j + 1].t) j++;
    const p = an[j];
    const q = an[j + 1];
    const scale = q.r !== p.r ? (q.distanceM - p.distanceM) / (q.r - p.r) : 0;
    return { t: f.t, d: p.distanceM + (raw[i] - p.r) * scale };
  });
}
