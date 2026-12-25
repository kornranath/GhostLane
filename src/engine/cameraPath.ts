// Camera orientation and zoom for every keyframe of a clip, from background matches (egoMotion.ts).
//
// Model: the camera turns about its own centre. A distant or near background point seen at pixel x_i in
// frame i appears in frame j at  x_j ∝ K_j·R_j·R_iᵀ·K_i⁻¹·x_i,  with K = diag(f, f, 1) about the image centre.
// All rotations and focal lengths are solved together (sparse bundle adjustment, robust weights). Because a
// pinhole image stretches towards its edges by an amount that depends on f, a panning clip reveals its own focal
// length; nothing about the lens has to be assumed.
//
// Lens distortion bends the image edges in much the same way, so an ignored 1–2 % pincushion (common on long
// broadcast zooms) can shift the focal length by a third. With `distortion` one radial term is solved for as well:
// ideal = centre + (pixel − centre)·(1 + k1·r²), r = distance from the centre ÷ half the image width.
//
// Camera axes: x right, y down, z forward. R maps directions from the reference (first keyframe) to camera axes.

import type { PointMatch } from './egoMotion';

export type Mat3 = [number, number, number, number, number, number, number, number, number];
export type Vec3 = [number, number, number];

export const I3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

export const mul = (a: Mat3, b: Mat3): Mat3 => {
  const o = new Array<number>(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[3 * i + j] = a[3 * i] * b[j] + a[3 * i + 1] * b[3 + j] + a[3 * i + 2] * b[6 + j];
  return o as Mat3;
};
export const transpose = (a: Mat3): Mat3 => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
export const apply = (a: Mat3, v: Vec3): Vec3 => [a[0] * v[0] + a[1] * v[1] + a[2] * v[2], a[3] * v[0] + a[4] * v[1] + a[5] * v[2], a[6] * v[0] + a[7] * v[1] + a[8] * v[2]];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const normalise = (a: Vec3): Vec3 => {
  const n = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / n, a[1] / n, a[2] / n];
};

/** Rotation matrix of a rotation vector (axis × angle). */
export function expSO3(w: Vec3): Mat3 {
  const t = Math.hypot(w[0], w[1], w[2]);
  const a = t < 1e-9 ? 1 - (t * t) / 6 : Math.sin(t) / t;
  const b = t < 1e-9 ? 0.5 : (1 - Math.cos(t)) / (t * t);
  const [x, y, z] = w;
  return [1 - b * (y * y + z * z), -a * z + b * x * y, a * y + b * x * z, a * z + b * x * y, 1 - b * (x * x + z * z), -a * x + b * y * z, -a * y + b * x * z, a * x + b * y * z, 1 - b * (x * x + y * y)];
}

export function logSO3(R: Mat3): Vec3 {
  const c = Math.max(-1, Math.min(1, (R[0] + R[4] + R[8] - 1) / 2));
  const t = Math.acos(c);
  const k = t < 1e-7 ? 0.5 : t / (2 * Math.sin(t));
  return [k * (R[7] - R[5]), k * (R[2] - R[6]), k * (R[3] - R[1])];
}

export interface PairMatches {
  from: number;
  to: number;
  matches: PointMatch[];
  /** The same motion measured again from many patches with their own precision (refineMatches). Used for the last
   *  stage of the solve; `matches` find the way there. */
  fine?: PointMatch[];
  /** What was first tracked, where that is not `matches`: the solve does not use it, but is judged by it. */
  tracked?: PointMatch[];
}

export interface CameraPose {
  R: Mat3;
  /** Focal length, pixels of the matched image. */
  f: number;
}

export interface CameraPathResult {
  poses: CameraPose[];
  /** Median reprojection error, pixels. */
  residualPx: number;
  /** 1σ of the focal length scale (log), from how much separate stretches of the clip disagree. */
  sigmaLogF: number;
  /** Radial distortion (see `undistort`); 0 unless `distortion` was asked for. */
  k1: number;
  cost: number;
}

export interface CameraPathInput {
  n: number;
  pairs: PairMatches[];
  width: number;
  height: number;
  /** Relative zoom of each keyframe from the pairwise chain (1 at keyframe 0). */
  zoom: number[];
  /** Starting focal lengths for keyframe 0, in pixels; the best fit wins. */
  fStarts: number[];
  /** Typical focal length; a very weak pull (factor ~2, 1σ) that only matters when the clip barely pans. */
  fPrior?: number;
  maxPointsPerPair?: number;
  /** Also solve for one radial distortion term. Pixels must then go through `undistort` before using the poses. */
  distortion?: boolean;
  /** 1σ zoom change (log f) between neighbouring keyframes; small = fixed lens. */
  zoomSigma?: number;
}

/** Banded Cholesky factorisation in place (lower band storage, row-major). False if not positive definite. */
function factorBanded(A: Float64Array, n: number, bw: number): boolean {
  const s = bw + 1; // A[i*s + (j - i + bw)] for j in [i-bw, i]
  for (let i = 0; i < n; i++) {
    for (let j = Math.max(0, i - bw); j <= i; j++) {
      let v = A[i * s + j - i + bw];
      for (let k = Math.max(0, i - bw, j - bw); k < j; k++) v -= A[i * s + k - i + bw] * A[j * s + k - j + bw];
      if (i === j) {
        if (!(v > 0)) return false;
        A[i * s + bw] = Math.sqrt(v);
      } else A[i * s + j - i + bw] = v / A[j * s + bw];
    }
  }
  return true;
}

/** Solves with a factor from `factorBanded`, in place. */
function substitute(A: Float64Array, n: number, bw: number, b: Float64Array) {
  const s = bw + 1;
  for (let i = 0; i < n; i++) {
    let v = b[i];
    for (let k = Math.max(0, i - bw); k < i; k++) v -= A[i * s + k - i + bw] * b[k];
    b[i] = v / A[i * s + bw];
  }
  for (let i = n - 1; i >= 0; i--) {
    let v = b[i];
    for (let k = i + 1; k <= Math.min(n - 1, i + bw); k++) v -= A[k * s + i - k + bw] * b[k];
    b[i] = v / A[i * s + bw];
  }
}

const SIGMA_PX = 0.4;

function thin(m: readonly PointMatch[], max: number): PointMatch[] {
  if (m.length <= max) return [...m];
  const out: PointMatch[] = [];
  for (let i = 0; i < max; i++) out.push(m[Math.floor((i * m.length) / max)]);
  return out;
}

/** Pixel as recorded → pixel of an ideal pinhole camera. */
export function undistort(x: number, y: number, k1: number, width: number, height: number): { x: number; y: number } {
  const u = x - width / 2;
  const v = y - height / 2;
  const s = 1 + (k1 * (u * u + v * v)) / (width / 2) ** 2;
  return { x: width / 2 + u * s, y: height / 2 + v * s };
}

/** Pixel of an ideal pinhole camera → pixel as recorded (inverse of `undistort`). */
export function distort(x: number, y: number, k1: number, width: number, height: number): { x: number; y: number } {
  const u = x - width / 2;
  const v = y - height / 2;
  const r2 = (u * u + v * v) / (width / 2) ** 2;
  let s = 1;
  for (let i = 0; i < 12; i++) s = 1 / (1 + k1 * r2 * s * s);
  return { x: width / 2 + u * s, y: height / 2 + v * s };
}

/** 1σ of k1: lenses rarely bend the edge of the picture by more than a couple of per cent. */
const K1_SIGMA = 0.01;
/** 1σ change of camera speed between neighbouring keyframes, pixels. Far looser than any match, so it only
 *  decides where matches are missing. */
const ACCEL_PX = 20;
/** Iterations given to every starting focal length before the clearly worse ones are dropped, and how much more
 *  forgiving the error scale is meanwhile. */
const TRIAL_ITERATIONS = 10;

const TRIAL_BLUR = 4;

/** Patches per pair used in the last stage. */
const FINE_POINTS = 400;

/** One pair's matches relative to the image centre: x1, y1, r1², x2, y2, r2² and the square root of the inverse
 *  covariance (u00, u01, u11; residual (rx, ry) → (u00·rx, u01·rx + u11·ry)) per point. */
interface PairData {
  from: number;
  to: number;
  p: Float64Array;
}
const STRIDE = 9;

interface State {
  poses: CameraPose[];
  k1: number;
}

export function solveCameraPath(input: CameraPathInput): CameraPathResult {
  const { n, width, height } = input;
  const cx = width / 2;
  const cy = height / 2;
  const half2 = cx * cx;
  const maxP = input.maxPointsPerPair ?? 40;
  const zoomSigma = input.zoomSigma ?? 0.01;
  const fPrior = input.fPrior ?? input.fStarts[0];
  // Solved coarse to fine: first with a forgiving error scale and a perfect lens, so that a bad start is not
  // frozen in by rejecting the good matches, then exactly.
  let free = false;
  let S2 = TRIAL_BLUR ** 2;

  let pairs: PairData[] = [];
  const finePairs: PairData[] = [];
  const judges: PairData[] = [];
  const pack = (q: PairMatches, m: readonly PointMatch[]): PairData => {
    const p = new Float64Array(STRIDE * m.length);
    m.forEach((v, i) => {
      const a = v.x1 - cx;
      const b = v.y1 - cy;
      const c = v.x2 - cx;
      const d = v.y2 - cy;
      let u = [1 / SIGMA_PX, 0, 1 / SIGMA_PX];
      if (v.info) {
        // |(u00·rx, u01·rx + u11·ry)|² = xx·rx² + 2·xy·rx·ry + yy·ry².
        const [xx, xy, yy] = v.info;
        const u11 = Math.sqrt(Math.max(1e-9, yy));
        u = [Math.sqrt(Math.max(0, xx - (xy / u11) ** 2)), xy / u11, u11];
      }
      p.set([a, b, (a * a + b * b) / half2, c, d, (c * c + d * d) / half2, u[0], u[1], u[2]], STRIDE * i);
    });
    return { from: q.from, to: q.to, p };
  };
  const consecutive = new Map<number, PairData>();
  let span = 2;
  for (const q of input.pairs) {
    if (!q.matches.length || q.to <= q.from || q.from < 0 || q.to >= n) continue;
    const data = pack(q, thin(q.matches, maxP));
    pairs.push(data);
    finePairs.push(q.fine?.length ? pack(q, thin(q.fine, FINE_POINTS)) : data);
    judges.push(q.tracked && q.tracked !== q.matches ? pack(q, thin(q.tracked, maxP)) : data);
    if (q.to === q.from + 1) consecutive.set(q.from, data);
    span = Math.max(span, q.to - q.from);
  }
  const N = 4 * n;
  const bw = 4 * (span + 1) - 1;
  const w = bw + 1;

  const start = (f0: number): State => {
    // Initial rotations from the mean shift of each consecutive pair; across a gap, carry on turning.
    const poses: CameraPose[] = [{ R: I3, f: f0 }];
    let turn: Vec3 = [0, 0, 0];
    for (let i = 0; i + 1 < n; i++) {
      const f = f0 * (input.zoom[i + 1] ?? 1);
      const m = consecutive.get(i)?.p;
      if (m) {
        const z = f / poses[i].f;
        const c = m.length / STRIDE;
        let dx = 0;
        let dy = 0;
        for (let k = 0; k < m.length; k += STRIDE) {
          dx += m[k + 3] - z * m[k];
          dy += m[k + 4] - z * m[k + 1];
        }
        turn = [-dy / c / f, dx / c / f, 0];
      }
      poses.push({ R: mul(expSO3(turn), poses[i].R), f });
    }
    return { poses, k1: 0 };
  };

  const stepOf = (ps: CameraPose[], i: number) => logSO3(mul(ps[i + 1].R, transpose(ps[i].R)));

  const costOf = ({ poses: ps, k1 }: State) => {
    let c = 0;
    for (const { from, to, p } of pairs) {
      const R = mul(ps[to].R, transpose(ps[from].R));
      const fi = ps[from].f;
      const fj = ps[to].f;
      for (let k = 0; k < p.length; k += STRIDE) {
        const s1 = (1 + k1 * p[k + 2]) / fi;
        const vx = p[k] * s1;
        const vy = p[k + 1] * s1;
        const qz = R[6] * vx + R[7] * vy + R[8];
        if (!(qz > 0.05)) {
          c += 50;
          continue;
        }
        const s2 = 1 + k1 * p[k + 5];
        const rx = (fj * (R[0] * vx + R[1] * vy + R[2])) / qz - p[k + 3] * s2;
        const ry = (fj * (R[3] * vx + R[4] * vy + R[5])) / qz - p[k + 4] * s2;
        const ex = p[k + 6] * rx;
        const ey = p[k + 7] * rx + p[k + 8] * ry;
        c += Math.log(1 + (ex * ex + ey * ey) / (S2 * s2 * s2));
      }
    }
    for (let i = 1; i < n; i++) c += (Math.log(ps[i].f / ps[i - 1].f) / zoomSigma) ** 2;
    let prev = n > 1 ? stepOf(ps, 0) : null;
    for (let i = 1; i + 1 < n; i++) {
      const cur = stepOf(ps, i);
      const g = ps[i].f / ACCEL_PX;
      c += ((cur[0] - prev![0]) ** 2 + (cur[1] - prev![1]) ** 2 + (cur[2] - prev![2]) ** 2) * g * g;
      prev = cur;
    }
    c += (Math.log(ps[0].f / fPrior) / 0.8) ** 2;
    if (free) c += (k1 / K1_SIGMA) ** 2;
    return c;
  };

  // Normal equations: banded part A for the poses, border B and corner C for k1. `each` receives the gradient of
  // every pair (used to compare separate stretches of the clip).
  const J = new Float64Array(18); // rows x and y of the 8 pose parameters and k1
  const H = new Float64Array(81);
  const G = new Float64Array(9);
  const build = ({ poses: ps, k1 }: State, each?: (pair: PairData, g: Float64Array) => void) => {
    const A = new Float64Array(N * w);
    const g = new Float64Array(N);
    const B = new Float64Array(N);
    let C = 0;
    let gk = 0;
    for (const pair of pairs) {
      const { from, to, p } = pair;
      const R = mul(ps[to].R, transpose(ps[from].R));
      const fi = ps[from].f;
      const fj = ps[to].f;
      H.fill(0);
      G.fill(0);
      for (let k = 0; k < p.length; k += STRIDE) {
        const s1 = (1 + k1 * p[k + 2]) / fi;
        const vx = p[k] * s1;
        const vy = p[k + 1] * s1;
        const qz = R[6] * vx + R[7] * vy + R[8];
        if (!(qz > 0.05)) continue;
        const x = (R[0] * vx + R[1] * vy + R[2]) / qz;
        const y = (R[3] * vx + R[4] * vy + R[5]) / qz;
        const s2 = 1 + k1 * p[k + 5];
        const u0 = p[k + 6];
        const u1 = p[k + 7];
        const u2 = p[k + 8];
        const rx = u0 * (fj * x - p[k + 3] * s2);
        const ry = u1 * (fj * x - p[k + 3] * s2) + u2 * (fj * y - p[k + 4] * s2);
        const wt = 1 / (S2 * s2 * s2 + rx * rx + ry * ry); // Cauchy
        // Turning the later camera (4–6); the earlier one (0–2) is the same turn seen through R, reversed.
        J[4] = -fj * x * y;
        J[5] = fj * (1 + x * x);
        J[6] = -fj * y;
        J[13] = -fj * (1 + y * y);
        J[14] = fj * x * y;
        J[15] = fj * x;
        for (let c = 0; c < 3; c++) {
          J[c] = -(J[4] * R[c] + J[5] * R[3 + c] + J[6] * R[6 + c]);
          J[9 + c] = -(J[13] * R[c] + J[14] * R[3 + c] + J[15] * R[6 + c]);
        }
        // Focal lengths (log), then k1.
        const zf = fj / qz;
        J[3] = zf * (R[2] - x * R[8]);
        J[12] = zf * (R[5] - y * R[8]);
        J[7] = fj * x;
        J[16] = fj * y;
        const e = p[k + 2] / fi;
        const ez = R[6] * p[k] * e + R[7] * p[k + 1] * e;
        J[8] = zf * (R[0] * p[k] * e + R[1] * p[k + 1] * e - x * ez) - p[k + 3] * p[k + 5];
        J[17] = zf * (R[3] * p[k] * e + R[4] * p[k + 1] * e - y * ez) - p[k + 4] * p[k + 5];
        for (let a = 0; a < 9; a++) {
          J[9 + a] = u1 * J[a] + u2 * J[9 + a];
          J[a] *= u0;
        }
        for (let a = 0; a < 9; a++) {
          const ax = wt * J[a];
          const ay = wt * J[9 + a];
          G[a] += ax * rx + ay * ry;
          for (let b = 0; b <= a; b++) H[9 * a + b] += ax * J[b] + ay * J[9 + b];
        }
      }
      const at = (a: number) => (a < 4 ? 4 * from + a : 4 * to + a - 4);
      for (let a = 0; a < 8; a++) {
        const i = at(a);
        g[i] += G[a];
        B[i] += H[72 + a];
        for (let b = 0; b <= a; b++) A[i * w + at(b) - i + bw] += H[9 * a + b];
      }
      C += H[80];
      gk += G[8];
      each?.(pair, G);
    }
    const wz = 1 / zoomSigma ** 2;
    for (let i = 1; i < n; i++) {
      const a = 4 * i + 3;
      const r = Math.log(ps[i].f / ps[i - 1].f);
      g[a] += wz * r;
      g[a - 4] -= wz * r;
      A[a * w + bw] += wz;
      A[(a - 4) * w + bw] += wz;
      A[a * w + bw - 4] -= wz;
    }
    // Change of turning rate: steps are small, so step(i) ≈ turn(i+1) − turn(i).
    for (let i = 1; i + 1 < n; i++) {
      const s0 = stepOf(ps, i - 1);
      const s1 = stepOf(ps, i);
      const wa = (ps[i].f / ACCEL_PX) ** 2;
      for (let k = 0; k < 3; k++) {
        const r = s1[k] - s0[k];
        const a = 4 * (i - 1) + k;
        const c = [1, -2, 1];
        for (let u = 0; u < 3; u++) {
          g[a + 4 * u] += wa * c[u] * r;
          for (let v = 0; v <= u; v++) A[(a + 4 * u) * w + bw - 4 * (u - v)] += wa * c[u] * c[v];
        }
      }
    }
    g[3] += Math.log(ps[0].f / fPrior) / 0.64;
    A[3 * w + bw] += 1 / 0.64;
    for (let k = 0; k < 3; k++) A[k * w + bw] += 1e12; // reference orientation
    if (free) {
      C += 1 / K1_SIGMA ** 2;
      gk += k1 / K1_SIGMA ** 2;
    }
    return { A, B, C, g, gk };
  };
  type System = ReturnType<typeof build>;

  /** Solve [A B; Bᵀ C]·[d; k] = [b; bk]. */
  const solve = (sys: System, damping: number, b: Float64Array, bk: number): { d: Float64Array; k: number } | null => {
    const M = sys.A.slice();
    for (let i = 0; i < N; i++) M[i * w + bw] = M[i * w + bw] * (1 + damping) + 1e-9;
    const d = b.slice();
    if (!factorBanded(M, N, bw)) return null;
    substitute(M, N, bw, d);
    if (!free) return { d, k: 0 };
    const u = sys.B.slice();
    substitute(M, N, bw, u);
    let bu = 0;
    let bd = 0;
    for (let i = 0; i < N; i++) {
      bu += sys.B[i] * u[i];
      bd += sys.B[i] * d[i];
    }
    const den = sys.C * (1 + damping) - bu;
    if (!(den > 0)) return null;
    const k = (bk - bd) / den;
    for (let i = 0; i < N; i++) d[i] -= k * u[i];
    return { d, k };
  };

  interface Run {
    state: State;
    cost: number;
    lambda: number;
    done: boolean;
  }
  const iterate = (run: Run, count: number) => {
    for (let it = 0; it < count && !run.done; it++) {
      const sys = build(run.state);
      const b = sys.g.map((v) => -v);
      let improved = false;
      for (let tryN = 0; tryN < 8; tryN++) {
        const x = solve(sys, run.lambda, b, -sys.gk);
        let accepted = false;
        // Changing the focal length rescales every turn, which a straight step only follows to first order: a long
        // step along the valley overshoots sideways. A shorter one in the same direction works where damping crawls.
        for (const len of x ? [1, 0.4, 0.15, 0.05] : []) {
          const next: State = {
            k1: run.state.k1 + Math.max(-0.01, Math.min(0.01, len * x!.k)),
            poses: run.state.poses.map((p, i) => ({
              R: mul(expSO3([len * x!.d[4 * i], len * x!.d[4 * i + 1], len * x!.d[4 * i + 2]]), p.R),
              f: p.f * Math.exp(Math.max(-0.3, Math.min(0.3, len * x!.d[4 * i + 3]))),
            })),
          };
          const c = costOf(next);
          if (!(c < run.cost)) continue;
          // A tiny gain only means "arrived" once damping is too small to be what holds the step back.
          const small = (run.cost - c) / run.cost < 1e-7;
          improved = !small || run.lambda > 1e-8;
          run.state = next;
          run.cost = c;
          run.lambda = Math.max(1e-9, run.lambda / (small ? 100 : 10));
          accepted = true;
          break;
        }
        if (accepted) break;
        run.lambda *= 10;
      }
      if (!improved) run.done = true;
    }
  };

  const runs: Run[] = input.fStarts.map((f0) => {
    const state = start(f0);
    return { state, cost: costOf(state), lambda: 1e-3, done: false };
  });
  for (const r of runs) iterate(r, TRIAL_ITERATIONS);
  const lead = Math.min(...runs.map((r) => r.cost));
  const kept: Run[] = [];
  for (const r of runs.sort((a, b) => a.cost - b.cost)) {
    // Drop the clearly worse, and those that have arrived at the same place as a better one.
    const same = kept.some((k) => Math.abs(Math.log(k.state.poses[n >> 1].f / r.state.poses[n >> 1].f)) < 0.01 && r.cost < 1.0001 * k.cost);
    if (r.cost <= 1.15 * lead + 1 && !same) kept.push(r);
  }
  S2 = 1;
  for (const stage of input.distortion ? [false, true] : [false]) {
    free = stage;
    for (const r of kept) {
      r.cost = costOf(r.state);
      r.done = false;
      r.lambda = 1e-4;
      iterate(r, stage || !input.distortion ? 50 : TRIAL_ITERATIONS);
    }
  }
  const best = kept.reduce((a, b) => (b.cost < a.cost ? b : a));
  if (input.pairs.some((q) => q.fine?.length)) {
    pairs = finePairs;
    best.cost = costOf(best.state);
    best.done = false;
    best.lambda = 1e-4;
    iterate(best, 50);
  }
  const { poses, k1 } = best.state;

  // Uncertainty of the focal length at the middle keyframe. The formal covariance assumes independent pixel
  // errors and is far too optimistic: real errors (a lens or mount that is not quite the model, blur, people) are
  // shared by neighbouring frames. So the pull of each stretch of the clip on f is summed as a block.
  let sigmaLogF = Infinity;
  const mid = 4 * (n >> 1) + 3;
  const unit = new Float64Array(N);
  unit[mid] = 1;
  const x = solve(build(best.state), 0, unit, 0);
  if (x) {
    const blocks = new Float64Array(Math.max(1, Math.min(BLOCKS, n - 1)));
    build(best.state, ({ from, to }, g) => {
      const b = Math.min(blocks.length - 1, Math.floor((((from + to) / 2) * blocks.length) / n));
      for (let a = 0; a < 8; a++) blocks[b] += x.d[a < 4 ? 4 * from + a : 4 * to + a - 4] * g[a];
      if (free) blocks[b] += x.k * g[8];
    });
    let v = 0;
    for (const b of blocks) v += b * b;
    sigmaLogF = Math.sqrt(Math.max(0, x.d[mid], v));
  }

  const res: number[] = [];
  for (const { from, to, p } of judges) {
    const R = mul(poses[to].R, transpose(poses[from].R));
    for (let k = 0; k < p.length; k += STRIDE) {
      const s1 = (1 + k1 * p[k + 2]) / poses[from].f;
      const q = apply(R, [p[k] * s1, p[k + 1] * s1, 1]);
      const s2 = 1 + k1 * p[k + 5];
      res.push(Math.hypot((poses[to].f * q[0]) / q[2] - p[k + 3] * s2, (poses[to].f * q[1]) / q[2] - p[k + 4] * s2));
    }
  }
  res.sort((a, b) => a - b);
  return { poses, residualPx: res.length ? res[res.length >> 1] : 0, sigmaLogF, cost: best.cost, k1 };
}

/** Stretches of the clip compared for the focal length uncertainty. */
const BLOCKS = 10;
