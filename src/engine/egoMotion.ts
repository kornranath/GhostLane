// Camera motion between two video frames, from background features. Pure TS on grayscale buffers.
//
// Real track footage is shot from a stand, often through a long lens: the camera pans, tilts, rolls a
// little and may zoom. A camera turning about its own centre moves the whole background by one
// 4-parameter map (yaw, pitch, roll, zoom), wherever things are in depth, so spectators and buildings are as
// good as the track. Runners, moving people and on-screen graphics do not fit it and are rejected as
// outliers.
//
// Steps: corners spread over the frame → coarse global shift on a tiny image → pyramidal Lucas–Kanade per
// corner with a forward–backward check → RANSAC similarity → robust refinement. The exact rotation model is
// fitted over the whole clip in cameraPath.ts; the similarity here only selects inliers and predicts.

import type { GrayImage } from './motion';
import { median } from './numeric';

export interface Pyramid {
  levels: GrayImage[];
}

export interface PointMatch {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Inverse covariance of (x2, y2), 1/px²: [xx, xy, yy]. A spot on a lane line is precise across the line and says
   *  nothing along it. Unset = equally good in all directions. */
  info?: readonly [number, number, number];
}

/** x' = a·x − b·y + tx, y' = b·x + a·y + ty (coordinates relative to the image centre). */
export interface Similarity {
  a: number;
  b: number;
  tx: number;
  ty: number;
}

export const IDENTITY: Similarity = { a: 1, b: 0, tx: 0, ty: 0 };

export function applySimilarity(s: Similarity, x: number, y: number, cx: number, cy: number): { x: number; y: number } {
  const u = x - cx;
  const v = y - cy;
  return { x: cx + s.a * u - s.b * v + s.tx, y: cy + s.b * u + s.a * v + s.ty };
}

/** b ∘ a: apply a, then b. */
export const composeSimilarity = (b: Similarity, a: Similarity): Similarity => ({
  a: b.a * a.a - b.b * a.b,
  b: b.a * a.b + b.b * a.a,
  tx: b.a * a.tx - b.b * a.ty + b.tx,
  ty: b.b * a.tx + b.a * a.ty + b.ty,
});

export interface EgoMotion {
  ok: boolean;
  matches: PointMatch[];
  sim: Similarity;
  /** Inliers ÷ successfully tracked corners. */
  inlierRatio: number;
  tracked: number;
  /** Median inlier residual of the similarity, pixels. */
  residualPx: number;
  /** Fraction of the changed picture this motion accounts for. */
  explained: number;
}

function halve(im: GrayImage): GrayImage {
  const w = im.width >> 1;
  const h = im.height >> 1;
  const out = new Float32Array(w * h);
  const W = im.width;
  const d = im.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = 2 * y * W + 2 * x;
      out[y * w + x] = 0.25 * (d[i] + d[i + 1] + d[i + W] + d[i + W + 1]);
    }
  }
  return { width: w, height: h, data: out };
}

export function buildPyramid(im: GrayImage, maxLevels = 4): Pyramid {
  const levels = [im];
  while (levels.length < maxLevels && Math.min(levels[levels.length - 1].width, levels[levels.length - 1].height) >= 48) levels.push(halve(levels[levels.length - 1]));
  return { levels };
}

/** Shi–Tomasi corners, best few per grid cell so they cover the frame (needed to separate zoom and roll). */
export function findCorners(im: GrayImage, cols = 16, rows = 9, perCell = 2, border = 8): { x: number; y: number }[] {
  const { width: W, height: H, data: d } = im;
  const cw = W / cols;
  const ch = H / rows;
  // Gradient products summed over 5×5 windows: horizontal sums per row, then five rows added.
  const hx = new Float32Array(5 * W);
  const hy = new Float32Array(5 * W);
  const hc = new Float32Array(5 * W);
  const px = new Float32Array(W);
  const py = new Float32Array(W);
  const pc = new Float32Array(W);
  const rowSums = (y: number) => {
    const o = y * W;
    for (let x = 1; x < W - 1; x++) {
      const gx = d[o + x + 1] - d[o + x - 1];
      const gy = d[o + x + W] - d[o + x - W];
      px[x] = gx * gx;
      py[x] = gy * gy;
      pc[x] = gx * gy;
    }
    const q = (y % 5) * W;
    for (let x = 3; x < W - 3; x++) {
      hx[q + x] = px[x - 2] + px[x - 1] + px[x] + px[x + 1] + px[x + 2];
      hy[q + x] = py[x - 2] + py[x - 1] + py[x] + py[x + 1] + py[x + 2];
      hc[q + x] = pc[x - 2] + pc[x - 1] + pc[x] + pc[x + 1] + pc[x + 2];
    }
  };
  const b = Math.max(4, border);
  const cells: { x: number; y: number; s: number }[][] = Array.from({ length: cols * rows }, () => []);
  const keep = 3 * perCell + 2; // strongest few per cell, thinned to a minimum spacing below
  for (let y = b - 2; y < b + 2; y++) rowSums(y);
  for (let y = b; y < H - b; y++) {
    rowSums(y + 2);
    if ((y - b) & 1) continue;
    const cj = Math.min(rows - 1, Math.floor(y / ch));
    for (let x = b; x < W - b; x += 2) {
      const xx = hx[x] + hx[W + x] + hx[2 * W + x] + hx[3 * W + x] + hx[4 * W + x];
      const yy = hy[x] + hy[W + x] + hy[2 * W + x] + hy[3 * W + x] + hy[4 * W + x];
      if (xx < 900 || yy < 900) continue; // the smaller eigenvalue is below both
      const xy = hc[x] + hc[W + x] + hc[2 * W + x] + hc[3 * W + x] + hc[4 * W + x];
      const v = 0.5 * (xx + yy - Math.sqrt((xx - yy) * (xx - yy) + 4 * xy * xy));
      if (v <= 900) continue;
      const cell = cells[cj * cols + Math.min(cols - 1, Math.floor(x / cw))];
      // Local maxima only among what is kept: replace a weaker neighbour, skip next to a stronger one.
      let place = true;
      for (let k = 0; k < cell.length; k++) {
        const c = cell[k];
        const dx = c.x - x;
        const dy = c.y - y;
        if (dx * dx + dy * dy < 36) {
          if (c.s >= v) {
            place = false;
            break;
          }
          cell.splice(k--, 1);
        }
      }
      if (!place) continue;
      if (cell.length >= keep) {
        if (cell[cell.length - 1].s >= v) continue;
        cell.pop();
      }
      let k = cell.length;
      while (k > 0 && cell[k - 1].s < v) k--;
      cell.splice(k, 0, { x, y, s: v });
    }
  }
  const out: { x: number; y: number }[] = [];
  for (const c of cells) for (let k = 0; k < Math.min(perCell, c.length); k++) out.push({ x: c[k].x, y: c[k].y });
  return out;
}

/**
 * Coarse whole-frame shift on the smallest pyramid level (exhaustive, normalised by overlap). With `moving`,
 * only pixels that changed count, so graphics and followed runners cannot vote for "no motion".
 */
export function coarseShift(a: Pyramid, b: Pyramid, predicted: { x: number; y: number }, radiusPx: number, moving = false): { x: number; y: number } {
  return coarseShifts(a, b, predicted, radiusPx, moving, 1)[0];
}

/** The best few distinct coarse shifts, best first (at least three coarse pixels apart). */
function coarseShifts(a: Pyramid, b: Pyramid, predicted: { x: number; y: number }, radiusPx: number, moving: boolean, count: number): { x: number; y: number }[] {
  const L = a.levels.length - 1;
  const A = a.levels[L];
  const B = b.levels[L];
  const s = 1 << L;
  const px = Math.round(predicted.x / s);
  const py = Math.round(predicted.y / s);
  const rx = Math.max(2, Math.ceil(radiusPx / s));
  const ry = Math.max(2, Math.ceil(radiusPx / 2 / s));
  const use = moving ? A.data.map((v, i) => (Math.abs(v - B.data[i]) > 6 ? 1 : 0)) : null;
  const costs: { x: number; y: number; c: number }[] = [];
  for (let dy = py - ry; dy <= py + ry; dy++) {
    for (let dx = px - rx; dx <= px + rx; dx++) {
      const x0 = Math.max(0, -dx);
      const x1 = Math.min(A.width, A.width - dx);
      const y0 = Math.max(0, -dy);
      const y1 = Math.min(A.height, A.height - dy);
      const n = (x1 - x0) * (y1 - y0);
      if (x1 <= x0 || y1 <= y0 || n < 0.3 * A.width * A.height) continue;
      let acc = 0;
      let m = 0;
      for (let y = y0; y < y1; y++) {
        let i = y * A.width + x0;
        let j = (y + dy) * A.width + x0 + dx;
        if (use) {
          for (let x = x0; x < x1; x++, i++, j++) {
            if (!use[i]) continue;
            acc += Math.min(40, Math.abs(A.data[i] - B.data[j]));
            m++;
          }
        } else for (let x = x0; x < x1; x++, i++, j++) acc += Math.min(40, Math.abs(A.data[i] - B.data[j]));
      }
      if (use && m < 30) continue;
      acc /= use ? m : n;
      costs.push({ x: dx, y: dy, c: acc });
    }
  }
  costs.sort((p, q) => p.c - q.c);
  const out: { x: number; y: number }[] = [];
  for (const c of costs) {
    if (out.length >= count) break;
    if (out.every((o) => Math.hypot(o.x - c.x, o.y - c.y) >= 3)) out.push(c);
  }
  return out.length ? out.map((o) => ({ x: o.x * s, y: o.y * s })) : [{ x: px * s, y: py * s }];
}

const WIN = 7;
const SIDE = 2 * WIN + 1;
const AREA = SIDE * SIDE;
// Scratch buffers shared by all calls (single-threaded, never re-entered).
const patch = new Float32Array((SIDE + 2) * (SIDE + 2));
const tmpl = new Float32Array(AREA);
const tgx = new Float32Array(AREA);
const tgy = new Float32Array(AREA);
const warped = new Float32Array(AREA);

/** Bilinear square patch centred on (x, y); the sub-pixel weights are the same for every pixel. */
function samplePatch(im: GrayImage, x: number, y: number, r: number, out: Float32Array) {
  const W = im.width;
  const d = im.data;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const u = x - x0;
  const v = y - y0;
  const w00 = (1 - u) * (1 - v);
  const w01 = u * (1 - v);
  const w10 = (1 - u) * v;
  const w11 = u * v;
  let k = 0;
  for (let j = -r; j <= r; j++) {
    let i = (y0 + j) * W + x0 - r;
    for (const end = i + 2 * r + 1; i < end; i++, k++) out[k] = w00 * d[i] + w01 * d[i + 1] + w10 * d[i + W] + w11 * d[i + W + 1];
  }
}

/**
 * Pyramidal Lucas–Kanade for one point (with local mean removal). Null if it fails. `fromLevel` starts lower
 * in the pyramid when the guess is already good.
 */
export function trackPoint(a: Pyramid, b: Pyramid, x: number, y: number, gx: number, gy: number, fromLevel = a.levels.length - 1): { x: number; y: number; err: number } | null {
  let dx = (gx - x) / (1 << fromLevel);
  let dy = (gy - y) / (1 << fromLevel);
  let err = Infinity;
  const P = SIDE + 2;
  for (let L = fromLevel; L >= 0; L--) {
    const A = a.levels[L];
    const B = b.levels[L];
    const px = x / (1 << L);
    const py = y / (1 << L);
    const m = WIN + 2;
    if (px >= m && py >= m && px < A.width - m - 1 && py < A.height - m - 1) {
      samplePatch(A, px, py, WIN + 1, patch);
      let xx = 0;
      let yy = 0;
      let xy = 0;
      let mt = 0;
      let k = 0;
      for (let j = 1; j <= SIDE; j++) {
        let i = j * P + 1;
        for (let c = 0; c < SIDE; c++, i++, k++) {
          const t = patch[i];
          const g1 = 0.5 * (patch[i + 1] - patch[i - 1]);
          const g2 = 0.5 * (patch[i + P] - patch[i - P]);
          tmpl[k] = t;
          tgx[k] = g1;
          tgy[k] = g2;
          mt += t;
          xx += g1 * g1;
          yy += g2 * g2;
          xy += g1 * g2;
        }
      }
      mt /= AREA;
      const det = xx * yy - xy * xy;
      const minEig = 0.5 * (xx + yy - Math.sqrt((xx - yy) * (xx - yy) + 4 * xy * xy));
      if (minEig / AREA > 0.5 && det > 0) {
        const maxIt = L === 0 ? 10 : 6;
        const stop = L === 0 ? 0.0004 : 0.004; // squared step, pixels at this level
        for (let it = 0; it < maxIt; it++) {
          const qx = px + dx;
          const qy = py + dy;
          if (!(qx >= WIN + 1 && qy >= WIN + 1 && qx < B.width - WIN - 2 && qy < B.height - WIN - 2)) {
            if (L === 0) return null;
            break;
          }
          samplePatch(B, qx, qy, WIN, warped);
          let mb = 0;
          for (k = 0; k < AREA; k++) mb += warped[k];
          const off = mt - mb / AREA;
          let bx = 0;
          let by = 0;
          let e = 0;
          for (k = 0; k < AREA; k++) {
            const r = tmpl[k] - warped[k] - off;
            bx += r * tgx[k];
            by += r * tgy[k];
            e += r < 0 ? -r : r;
          }
          err = e / AREA;
          const sx = (yy * bx - xy * by) / det;
          const sy = (xx * by - xy * bx) / det;
          dx += sx;
          dy += sy;
          if (sx * sx + sy * sy < stop) break;
        }
      } else if (L === 0) return null;
    } else if (L === 0) return null;
    if (L > 0) {
      dx *= 2;
      dy *= 2;
    }
  }
  const nx = x + dx;
  const ny = y + dy;
  if (!(nx >= 0 && ny >= 0 && nx < b.levels[0].width && ny < b.levels[0].height)) return null;
  return { x: nx, y: ny, err };
}

function fitSimilarity(m: readonly PointMatch[], cx: number, cy: number): Similarity | null {
  let mx = 0;
  let my = 0;
  let nx = 0;
  let ny = 0;
  for (const p of m) {
    mx += p.x1 - cx;
    my += p.y1 - cy;
    nx += p.x2 - cx;
    ny += p.y2 - cy;
  }
  const n = m.length;
  mx /= n;
  my /= n;
  nx /= n;
  ny /= n;
  let sa = 0;
  let sb = 0;
  let ss = 0;
  for (const p of m) {
    const u = p.x1 - cx - mx;
    const v = p.y1 - cy - my;
    const U = p.x2 - cx - nx;
    const V = p.y2 - cy - ny;
    sa += u * U + v * V;
    sb += u * V - v * U;
    ss += u * u + v * v;
  }
  if (ss < 1) return null;
  const a = sa / ss;
  const b = sb / ss;
  return { a, b, tx: nx - a * mx + b * my, ty: ny - b * mx - a * my };
}

/** Deterministic RANSAC on 2-point similarities, then least squares on the inliers. */
export function ransacSimilarity(m: readonly PointMatch[], cx: number, cy: number, tolPx: number, iterations = 600, prior?: { sim: Similarity; sigmaPx: number }): { sim: Similarity; inliers: PointMatch[] } | null {
  const n = m.length;
  if (n < 4) return null;
  const u = new Float64Array(n);
  const v = new Float64Array(n);
  const U = new Float64Array(n);
  const V = new Float64Array(n);
  m.forEach((p, i) => {
    u[i] = p.x1 - cx;
    v[i] = p.y1 - cy;
    U[i] = p.x2 - cx;
    V[i] = p.y2 - cy;
  });
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const tol2 = tolPx * tolPx;
  let best: Similarity | null = null;
  let bestScore = -1;
  for (let k = 0; k < iterations; k++) {
    const i = Math.floor(rnd() * n) % n;
    const j = Math.floor(rnd() * n) % n;
    const du = u[j] - u[i];
    const dv = v[j] - v[i];
    const ss = du * du + dv * dv;
    if (ss < 1600) continue;
    const dU = U[j] - U[i];
    const dV = V[j] - V[i];
    const a = (du * dU + dv * dV) / ss;
    const b = (du * dV - dv * dU) / ss;
    if (Math.abs(b) > 0.2 || Math.abs(Math.sqrt(a * a + b * b) - 1) > 0.25) continue;
    const tx = 0.5 * (U[i] + U[j] - a * (u[i] + u[j]) + b * (v[i] + v[j]));
    const ty = 0.5 * (V[i] + V[j] - b * (u[i] + u[j]) - a * (v[i] + v[j]));
    const w = prior ? Math.exp((-0.5 * ((tx - prior.sim.tx) ** 2 + (ty - prior.sim.ty) ** 2)) / prior.sigmaPx ** 2) : 1;
    if (w * n <= bestScore) continue;
    let score = 0;
    for (let q = 0; q < n; q++) {
      const rx = a * u[q] - b * v[q] + tx - U[q];
      const ry = b * u[q] + a * v[q] + ty - V[q];
      const r2 = rx * rx + ry * ry;
      if (r2 < tol2) score += 1 - r2 / tol2;
    }
    score *= w;
    if (score > bestScore) {
      bestScore = score;
      best = { a, b, tx, ty };
    }
  }
  if (!best) return null;
  let sim = best;
  let inliers = m.filter((p) => residualOf(sim, p, cx, cy) < tolPx);
  for (let it = 0; it < 3 && inliers.length >= 4; it++) {
    const s = fitSimilarity(inliers, cx, cy);
    if (!s) break;
    sim = s;
    inliers = m.filter((p) => residualOf(sim, p, cx, cy) < tolPx);
  }
  return { sim, inliers };
}

function dedupe(m: PointMatch[]): PointMatch[] {
  const seen = new Set<string>();
  return m.filter((p) => {
    const k = `${p.x1},${p.y1},${Math.round(p.x2)},${Math.round(p.y2)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Gaussian elimination of a 6×7 system in place; null if singular. */
function solve6(A: Float64Array[]): Float64Array | null {
  for (let i = 0; i < 6; i++) {
    if (!(A[i][i] > 1e-9)) return null;
    for (let k = i + 1; k < 6; k++) {
      const q = A[k][i] / A[i][i];
      for (let j = i; j < 7; j++) A[k][j] -= q * A[i][j];
    }
  }
  const v = new Float64Array(6);
  for (let i = 5; i >= 0; i--) {
    let t = A[i][6];
    for (let j = i + 1; j < 6; j++) t -= A[i][j] * v[j];
    v[i] = t / A[i][i];
  }
  return v;
}

/** Least squares of a small rotation + zoom in units of cx:
 *  x'(1 + g·x + h·y) = a·x − b·y + tx,  y'(1 + g·x + h·y) = b·x + a·y + ty. Returns [a, b, tx, ty, g, h]. */
function fitStretch(set: readonly PointMatch[], cx: number, cy: number): Float64Array | null {
  const A = Array.from({ length: 6 }, () => new Float64Array(7));
  const row = new Float64Array(7);
  const add = () => {
    for (let i = 0; i < 6; i++) for (let j = 0; j < 7; j++) A[i][j] += row[i] * row[j];
  };
  for (const p of set) {
    const x = (p.x1 - cx) / cx;
    const y = (p.y1 - cy) / cx;
    const X = (p.x2 - cx) / cx;
    const Y = (p.y2 - cy) / cx;
    row.set([x, -y, 1, 0, -X * x, -X * y, X]);
    add();
    row.set([y, x, 0, 1, -Y * x, -Y * y, Y]);
    add();
  }
  // A light pull of the stretch terms to zero, for points bunched in one place.
  A[4][4] += 0.01;
  A[5][5] += 0.01;
  return solve6(A);
}

/** Distance of a match from such a motion, pixels. */
function stretchError(v: Float64Array, p: PointMatch, cx: number, cy: number): number {
  const x = (p.x1 - cx) / cx;
  const y = (p.y1 - cy) / cx;
  const w = 1 + v[4] * x + v[5] * y;
  return Math.hypot((v[0] * x - v[1] * y + v[2]) / w - (p.x2 - cx) / cx, (v[1] * x + v[0] * y + v[3]) / w - (p.y2 - cy) / cx) * cx;
}

/**
 * Inliers of a small camera rotation + zoom, grown from a similarity's. Turning a camera stretches the picture
 * towards its edges (x' ≈ x + f·θ + x²·θ/f): on a phone lens in a fast pan that is several pixels, so a similarity
 * keeps only a band of points and loses the edges, which are what tells the focal length.
 */
function growInliers(m: readonly PointMatch[], from: readonly PointMatch[], cx: number, cy: number, tolPx: number): PointMatch[] {
  let set: readonly PointMatch[] = from;
  for (let it = 0; it < 6 && set.length >= 12; it++) {
    const v = fitStretch(set, cx, cy);
    if (!v) return [...from];
    if (Math.abs(v[4]) > 0.15 || Math.abs(v[5]) > 0.15) return [...from];
    const next = m.filter((p) => stretchError(v, p, cx, cy) < tolPx);
    const same = next.length === set.length;
    set = next;
    if (same) break;
  }
  return set.length >= from.length ? [...set] : [...from];
}

/** True when the patch matches itself in the next frame about as well without moving as at its tracked position. */
function stationaryPatch(a: GrayImage, b: GrayImage, x: number, y: number, trackedErr: number): boolean {
  const r = 5;
  let e = 0;
  for (let j = -r; j <= r; j++) {
    const i = (y + j) * a.width + x;
    for (let k = -r; k <= r; k++) e += Math.abs(a.data[i + k] - b.data[i + k]);
  }
  e /= (2 * r + 1) ** 2;
  return e < 1.3 * trackedErr + 1;
}

const residualOf = (s: Similarity, p: PointMatch, cx: number, cy: number) => {
  const q = applySimilarity(s, p.x1, p.y1, cx, cy);
  return Math.hypot(q.x - p.x2, q.y - p.y2);
};

const priorWeight = (s: Similarity, prior?: { sim: Similarity; sigmaPx: number }) =>
  prior ? Math.exp((-0.5 * ((s.tx - prior.sim.tx) ** 2 + (s.ty - prior.sim.ty) ** 2)) / (1.4 * prior.sigmaPx) ** 2) : 1;

/** Fraction of the changed, textured pixels of b that a motion hypothesis accounts for (half resolution). */
function explains(a: Pyramid, b: Pyramid, sim: Similarity): number {
  const L = Math.min(1, a.levels.length - 1);
  const { width: W, height: H, data: A } = a.levels[L];
  const B = b.levels[L].data;
  const k = 1 / (1 << L);
  const cx = W / 2;
  const cy = H / 2;
  let n = 0;
  let ok = 0;
  for (let y = 2; y < H - 2; y += 2) {
    for (let x = 2; x < W - 2; x += 2) {
      const i = y * W + x;
      const v = A[i];
      if (Math.abs(v - B[i]) < 10 || Math.abs(A[i + 1] - A[i - 1]) + Math.abs(A[i + W] - A[i - W]) < 16) continue;
      const qx = cx + sim.a * (x - cx) - sim.b * (y - cy) + sim.tx * k;
      const qy = cy + sim.b * (x - cx) + sim.a * (y - cy) + sim.ty * k;
      if (qx < 1 || qy < 1 || qx > W - 2 || qy > H - 2) continue;
      n++;
      const x0 = Math.floor(qx);
      const y0 = Math.floor(qy);
      const u = qx - x0;
      const w = qy - y0;
      const j = y0 * W + x0;
      if (Math.abs((1 - w) * ((1 - u) * B[j] + u * B[j + 1]) + w * ((1 - u) * B[j + W] + u * B[j + W + 1]) - v) < 8) ok++;
    }
  }
  return n ? ok / n : 0;
}

/** Guided second matching pass when fewer corners than this agree. */
const GUIDED_BELOW = 40;

export interface EgoOptions {
  /** Predicted motion (e.g. the previous step), used to centre the search. */
  predicted?: Similarity;
  /** Search radius around the prediction for the coarse stage, pixels. 0 = trust the prediction. */
  radiusPx?: number;
  tolPx?: number;
  /** Corners of image a (pass in to reuse). */
  corners?: { x: number; y: number }[];
  /** The camera is certainly moving (most textured pixels changed): patches that did not change are graphics
   *  or people followed by the camera, never background, so they are ignored. */
  moving?: boolean;
  /** Expected change of motion from the prediction, pixels (1σ). Unset = no preference. */
  priorSigmaPx?: number;
}

/** Corners of a followed into b from an expected motion, with a forward–backward check. */
function trackCorners(a: Pyramid, b: Pyramid, corners: readonly { x: number; y: number }[], g: Similarity, moving = false, fromLevel = a.levels.length - 1): PointMatch[] {
  const { width, height } = a.levels[0];
  const backLevel = Math.min(1, fromLevel);
  const out: PointMatch[] = [];
  for (const p of corners) {
    const q = applySimilarity(g, p.x, p.y, width / 2, height / 2);
    if (q.x < 4 || q.y < 4 || q.x > width - 5 || q.y > height - 5) continue;
    const t = trackPoint(a, b, p.x, p.y, q.x, q.y, fromLevel);
    if (!t || t.err > 18) continue;
    const back = trackPoint(b, a, t.x, t.y, p.x + (t.x - q.x), p.y + (t.y - q.y), backLevel);
    if (!back || Math.hypot(back.x - p.x, back.y - p.y) > 1) continue;
    if (moving && stationaryPatch(a.levels[0], b.levels[0], p.x, p.y, t.err)) continue;
    out.push({ x1: p.x, y1: p.y, x2: t.x, y2: t.y });
  }
  return out;
}

export function estimateEgoMotion(a: Pyramid, b: Pyramid, opts: EgoOptions = {}): EgoMotion {
  const A = a.levels[0];
  const cx = A.width / 2;
  const cy = A.height / 2;
  const corners = opts.corners ?? findCorners(A);
  const radius = opts.radiusPx ?? 0.12 * A.width;
  const tol = opts.tolPx ?? 2.0;
  let guess = opts.predicted ?? IDENTITY;
  if (radius > 0) {
    const c = coarseShift(a, b, { x: guess.tx, y: guess.ty }, radius, opts.moving);
    guess = { ...guess, tx: c.x, ty: c.y };
  }
  const run = (g: Similarity) => trackCorners(a, b, corners, g, opts.moving);
  const prior = opts.predicted && opts.priorSigmaPx ? { sim: opts.predicted, sigmaPx: opts.priorSigmaPx } : undefined;
  let m = run(guess);
  if (opts.predicted && Math.hypot(guess.tx - opts.predicted.tx, guess.ty - opts.predicted.ty) > 3) m = m.concat(run(opts.predicted));
  m = dedupe(m);
  let r = ransacSimilarity(m, cx, cy, tol, 600, prior);
  if (r && opts.moving) {
    // The largest group of agreeing corners may be the runners the camera is following. Compare it with the
    // next groups by how much of the *changed* picture each one accounts for.
    let bestScore = explains(a, b, r.sim) * priorWeight(r.sim, prior);
    let rest = m.filter((p) => !r!.inliers.includes(p));
    for (let k = 0; k < 2 && rest.length >= 12; k++) {
      const alt = ransacSimilarity(rest, cx, cy, tol, 400, prior);
      if (!alt || alt.inliers.length < 6) break;
      const s = explains(a, b, alt.sim) * priorWeight(alt.sim, prior);
      if (s > bestScore) {
        bestScore = s;
        r = { sim: alt.sim, inliers: m.filter((p) => residualOf(alt.sim, p, cx, cy) < tol) };
      }
      rest = rest.filter((p) => !alt.inliers.includes(p));
    }
  }
  if (r && r.inliers.length >= 6 && r.inliers.length < GUIDED_BELOW) {
    // Few points agree (motion blur, plain infield). Corners that were lost or drifted get a second try from
    // where this motion says they should be.
    const have = new Set(r.inliers.map((p) => p.x1 + A.width * p.y1));
    const again = trackCorners(a, b, corners.filter((p) => !have.has(p.x + A.width * p.y)), r.sim, opts.moving, Math.min(1, a.levels.length - 1));
    const fresh = again.filter((p) => residualOf(r!.sim, p, cx, cy) < tol);
    if (fresh.length) {
      // They support the motion but do not redefine it: they were looked for exactly where it predicts them.
      r = { sim: r.sim, inliers: r.inliers.concat(fresh) };
      m = m.concat(fresh);
    }
  }
  if (!r || r.inliers.length < 8) return { ok: false, matches: [], sim: guess, inlierRatio: 0, tracked: m.length, residualPx: Infinity, explained: 0 };
  const matches = growInliers(m, r.inliers, cx, cy, tol);
  const res = r.inliers.map((p) => {
    const q = applySimilarity(r.sim, p.x1, p.y1, cx, cy);
    return Math.hypot(q.x - p.x2, q.y - p.y2);
  });
  const ratio = matches.length / Math.max(1, m.length);
  // Enough agreeing points in enough different places. A ratio alone is misleading: with eight runners and a
  // score bar in view, most corners rightly disagree with the background.
  const cells = new Set(matches.map((p) => Math.floor((8 * p.x1) / A.width) + 8 * Math.floor((5 * p.y1) / A.height)));
  return { ok: matches.length >= 14 && cells.size >= 5, matches, sim: r.sim, inlierRatio: ratio, tracked: m.length, residualPx: median(res), explained: explains(a, b, r.sim) };
}

/** Spots to measure the final motion at: corners, plus the strongest edges (lane lines, kerbs) of every cell. */
export function findSites(im: GrayImage, corners: readonly { x: number; y: number }[], cols = 16, rows = 9, perCell = 3): { x: number; y: number }[] {
  const { width: W, height: H, data: d } = im;
  const cw = W / cols;
  const ch = H / rows;
  const b = WIN + 3;
  const out = corners.filter((p) => p.x >= b && p.y >= b && p.x < W - b && p.y < H - b).map((p) => ({ x: p.x, y: p.y }));
  const taken: { x: number; y: number }[][] = Array.from({ length: cols * rows }, () => []);
  const cellOf = (x: number, y: number) => Math.min(rows - 1, Math.floor(y / ch)) * cols + Math.min(cols - 1, Math.floor(x / cw));
  for (const p of out) taken[cellOf(p.x, p.y)].push(p);
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const near = taken[j * cols + i];
      const found: { x: number; y: number; g: number }[] = [];
      for (let y = Math.max(b, Math.ceil(j * ch)); y < Math.min(H - b, (j + 1) * ch); y += 2) {
        for (let x = Math.max(b, Math.ceil(i * cw)); x < Math.min(W - b, (i + 1) * cw); x += 2) {
          const o = y * W + x;
          const gx = d[o + 1] - d[o - 1];
          const gy = d[o + W] - d[o - W];
          const g = gx * gx + gy * gy;
          if (g > 144) found.push({ x, y, g });
        }
      }
      found.sort((p, q) => q.g - p.g);
      let n = 0;
      for (const p of found) {
        if (n >= perCell) break;
        if (near.some((q) => (q.x - p.x) ** 2 + (q.y - p.y) ** 2 < 64)) continue;
        near.push(p);
        out.push({ x: p.x, y: p.y });
        n++;
      }
    }
  }
  return out;
}

/** Pixel noise of compressed video (grey levels), how strongly neighbouring pixels share it, and how far a spot may
 *  sit off the model for reasons other than noise (blur, compression, height above the track), pixels. */
const NOISE = 2;
const SHARED = 6;
/** Squared gradient per pixel that says nothing: of plain noise, and as a share of the main edge in the patch. */
const SHAM_FLAT = 0.5;
const SHAM_EDGE = 0.03;
const SITE_PX = 0.12;
/** Pyramid level and the tolerance (as SITE_PX) of each round of the common fit, coarse to fine. */
const STAGES: readonly (readonly [number, readonly number[]])[] = [
  [1, [3, 2, 1.5, 1, 0.7]],
  [0, [0.4, 0.25, SITE_PX, SITE_PX, SITE_PX, SITE_PX, SITE_PX, SITE_PX]],
];
/** Pull of the two stretch terms to zero. */
const STRETCH_PULL = 25;

/** A spot of the first picture, ready to be looked for in the second (one pyramid level). */
interface Patch {
  x: number;
  y: number;
  /** Brightness minus its mean, and its gradients. */
  t: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
  xx: number;
  xy: number;
  yy: number;
  eps: number;
  /** Real gradient energy along and across the main direction (c², c·s). */
  strong: number;
  weak: number;
  c2: number;
  cs: number;
  /** Variance of the brightness. */
  contrast: number;
}

function preparePatches(im: GrayImage, sites: readonly { x: number; y: number }[], L: number): Patch[] {
  const P = SIDE + 2;
  const m = WIN + 2;
  const out: Patch[] = [];
  for (const { x, y } of sites) {
    const px = x / (1 << L);
    const py = y / (1 << L);
    if (!(px >= m && py >= m && px < im.width - m - 1 && py < im.height - m - 1)) continue;
    samplePatch(im, px, py, WIN + 1, patch);
    const t = new Float32Array(AREA);
    const gx = new Float32Array(AREA);
    const gy = new Float32Array(AREA);
    let xx = 0;
    let xy = 0;
    let yy = 0;
    let mean = 0;
    let sq = 0;
    for (let j = 1, n = 0; j <= SIDE; j++) {
      for (let c = 1; c <= SIDE; c++, n++) {
        const i = j * P + c;
        const g1 = 0.5 * (patch[i + 1] - patch[i - 1]);
        const g2 = 0.5 * (patch[i + P] - patch[i - P]);
        t[n] = patch[i];
        gx[n] = g1;
        gy[n] = g2;
        xx += g1 * g1;
        xy += g1 * g2;
        yy += g2 * g2;
        mean += patch[i];
        sq += patch[i] * patch[i];
      }
    }
    mean /= AREA;
    for (let n = 0; n < AREA; n++) t[n] -= mean;
    const trace = xx + yy;
    if (trace / AREA < 2) continue;
    // Noise and the jagged edge of a slanted line have gradients too. They would claim to know the motion along the
    // line, and always vote for the current guess, so that much is taken off.
    const root = Math.sqrt((xx - yy) ** 2 + 4 * xy * xy);
    const big = 0.5 * (trace + root);
    const sham = SHAM_FLAT * AREA + SHAM_EDGE * big;
    out.push({
      x,
      y,
      t,
      gx,
      gy,
      xx,
      xy,
      yy,
      eps: 0.01 * trace,
      strong: Math.max(0, big - sham),
      weak: Math.max(0, trace - big - sham),
      c2: root > 0 ? 0.5 * (1 + (xx - yy) / root) : 0.5,
      cs: root > 0 ? xy / root : 0,
      contrast: Math.max(20, sq / AREA - mean * mean),
    });
  }
  return out;
}

/** Binomial blur (1 2 1 both ways). */
function soften(im: GrayImage): GrayImage {
  const { width: W, height: H, data: d } = im;
  const t = new Float32Array(W * H);
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const o = y * W;
    t[o] = d[o];
    t[o + W - 1] = d[o + W - 1];
    for (let i = o + 1; i < o + W - 1; i++) t[i] = 0.25 * (d[i - 1] + d[i + 1]) + 0.5 * d[i];
  }
  out.set(t.subarray(0, W));
  out.set(t.subarray((H - 1) * W), (H - 1) * W);
  for (let i = W; i < (H - 1) * W; i++) out[i] = 0.25 * (t[i - W] + t[i + W]) + 0.5 * t[i];
  return { width: W, height: H, data: out };
}

const softCopies = new WeakMap<Pyramid, Pyramid>();
/** Lane lines are thinner than a pixel after downscaling: their jagged pattern does not move with the picture, and
 *  interpolating it favours whole-pixel shifts. Two slightly blurred levels are free of that. */
function softened(p: Pyramid): Pyramid {
  let s = softCopies.get(p);
  if (!s) {
    const fine = soften(p.levels[0]);
    s = { levels: [fine, soften(halve(fine))] };
    softCopies.set(p, s);
  }
  return s;
}

/**
 * Measures the motion between two frames once more, from all sites together, starting from matches that agree.
 *
 * Following each corner alone fails where a pan leaves only lane lines, blurred boards and runners: a patch on a line
 * slides along it and stays wherever it was first looked for, which reads as evidence for the guess. Here every patch only
 * says what it knows (its gradients weigh the directions) and one motion is fitted to the pixels of all of them.
 * Runners and moving objects do not line up at the common motion and lose their weight.
 */
export function refineMatches(rawA: Pyramid, rawB: Pyramid, sites: readonly { x: number; y: number }[], from: readonly PointMatch[]): PointMatch[] {
  const a = softened(rawA);
  const b = softened(rawB);
  const cx = a.levels[0].width / 2;
  const cy = a.levels[0].height / 2;
  const v = fitStretch(from, cx, cy);
  if (!v) return [];
  const row = new Float64Array(6);
  const col = new Float64Array(6);

  /** One round over all patches at the current motion: improves it, or (`out`) reports what every patch measured. */
  const round = (L: number, list: readonly Patch[], sitePx: number, out?: PointMatch[]): number | null => {
    const im = b.levels[L];
    const s = 1 << L;
    const m = WIN + 2;
    const M = Array.from({ length: 6 }, () => new Float64Array(7));
    let n = 0;
    for (const p of list) {
      const x = (p.x - cx) / cx;
      const y = (p.y - cy) / cx;
      const z = 1 + v[4] * x + v[5] * y;
      const X = (v[0] * x - v[1] * y + v[2]) / z;
      const Y = (v[1] * x + v[0] * y + v[3]) / z;
      const qx = (cx + X * cx) / s;
      const qy = (cy + Y * cx) / s;
      if (!(qx >= m && qy >= m && qx < im.width - m - 1 && qy < im.height - m - 1)) continue;
      samplePatch(im, qx, qy, WIN, warped);
      let mb = 0;
      for (let i = 0; i < AREA; i++) mb += warped[i];
      mb /= AREA;
      const { t, gx, gy, eps } = p;
      let bx = 0;
      let by = 0;
      let e = 0;
      for (let i = 0; i < AREA; i++) {
        const r = t[i] - warped[i] + mb;
        bx += r * gx[i];
        by += r * gy[i];
        e += r * r;
      }
      e /= AREA;
      if (e > 0.5 * p.contrast) continue; // something else is here now
      // Displacement still wanted by this patch (pixels), damped where it knows nothing, and its precision in the
      // two main directions: gradients against pixel noise, plus a floor for everything else.
      const det = (p.xx + eps) * (p.yy + eps) - p.xy * p.xy;
      const dx = (s * ((p.yy + eps) * bx - p.xy * by)) / det;
      const dy = (s * ((p.xx + eps) * by - p.xy * bx)) / det;
      const q2 = SHARED * s * s * (NOISE * NOISE + e);
      const i1 = p.strong / (q2 + sitePx * sitePx * p.strong);
      const i2 = p.weak / (q2 + sitePx * sitePx * p.weak);
      const ixx = i2 + (i1 - i2) * p.c2;
      const ixy = (i1 - i2) * p.cs;
      const iyy = i1 - (i1 - i2) * p.c2;
      const chi = dx * dx * ixx + 2 * dx * dy * ixy + dy * dy * iyy;
      if (out) {
        if (chi <= 16) out.push({ x1: p.x, y1: p.y, x2: cx + X * cx + dx, y2: cy + Y * cx + dy, info: [ixx, ixy, iyy] });
        continue;
      }
      n++;
      const w = 1 / (1 + chi / 4) ** 2;
      row.set([x / z, -y / z, 1 / z, 0, (-X * x) / z, (-X * y) / z]);
      col.set([y / z, x / z, 0, 1 / z, (-Y * x) / z, (-Y * y) / z]);
      for (let i = 0; i < 6; i++) {
        const rx = w * (row[i] * ixx + col[i] * ixy);
        const ry = w * (row[i] * ixy + col[i] * iyy);
        for (let j = 0; j < 6; j++) M[i][j] += rx * row[j] + ry * col[j];
        M[i][6] += (rx * dx + ry * dy) / cx;
      }
    }
    if (out) return 0;
    if (n < 12) return null;
    // The stretch is small and only weakly visible; a light pull keeps it from running off.
    for (const i of [4, 5]) {
      M[i][i] += STRETCH_PULL;
      M[i][6] -= STRETCH_PULL * v[i];
    }
    const d = solve6(M);
    if (!d) return null;
    let step = 0;
    for (let i = 0; i < 6; i++) {
      v[i] += d[i];
      step = Math.max(step, Math.abs(d[i]) * cx);
    }
    return step;
  };

  const fine = preparePatches(a.levels[0], sites, 0);
  // Tolerant first: the few boards and marks that show how far the camera turned along the lanes may start pixels off
  // and must not be outvoted as outliers by the many lane lines, which fit any such turn.
  for (const [L, tolerances] of STAGES) {
    const list = L ? preparePatches(a.levels[L], sites, L) : fine;
    for (const tolerance of tolerances) {
      const step = round(L, list, tolerance);
      if (step === null) return [];
      if (tolerance === SITE_PX && step < 0.01) break;
    }
  }
  const out: PointMatch[] = [];
  round(0, fine, SITE_PX, out);
  return out;
}

/**
 * How much of what changed between two frames a motion accounts for, 0–1: every spot that no longer looks the same is
 * compared with where the motion puts it. Spots that stayed the same (graphics, lane lines moving along themselves) have
 * no say. Unlike `explains` it works on softened patches: thin bright lines are a grey level or a hundred off at the
 * smallest shift.
 */
function accountsFor(rawA: Pyramid, rawB: Pyramid, sites: readonly { x: number; y: number }[], v: Float64Array): number {
  const im = softened(rawB).levels[0];
  const cx = im.width / 2;
  const cy = im.height / 2;
  const m = WIN + 1;
  const differs = (p: Patch, x: number, y: number) => {
    samplePatch(im, x, y, WIN, warped);
    let mean = 0;
    for (let i = 0; i < AREA; i++) mean += warped[i];
    mean /= AREA;
    let e = 0;
    for (let i = 0; i < AREA; i++) e += (p.t[i] - warped[i] + mean) ** 2;
    return e / AREA;
  };
  let sum = 0;
  let n = 0;
  for (const p of preparePatches(softened(rawA).levels[0], sites, 0)) {
    const before = differs(p, p.x, p.y);
    if (before < Math.max(4 * NOISE * NOISE, 0.1 * p.contrast)) continue;
    const x = (p.x - cx) / cx;
    const y = (p.y - cy) / cx;
    const z = 1 + v[4] * x + v[5] * y;
    const qx = cx + ((v[0] * x - v[1] * y + v[2]) / z) * cx;
    const qy = cy + ((v[1] * x + v[0] * y + v[3]) / z) * cx;
    if (!(qx >= m && qy >= m && qx < im.width - m - 1 && qy < im.height - m - 1)) continue;
    n++;
    sum += Math.max(0, 1 - (2 * differs(p, qx, qy)) / before);
  }
  return n ? sum / n : 0;
}

export interface SettledMotion {
  sim: Similarity;
  /** Points that agree with it, for the first stages of the camera solve. Empty when nothing could be measured. */
  matches: PointMatch[];
  /** The refined spots with their precision, for its last stage. */
  fine: PointMatch[];
}

/**
 * The final word on the motion between two frames: the first look (estimateEgoMotion, if it succeeded) refined.
 *
 * The first look follows corners one by one and may have settled on runners the camera follows, or on lane lines sliding
 * along themselves. So with `moving` the refinement is also started from the motions given (the camera carrying on as
 * before), and the result that accounts for most of what changed counts, with a mild preference for the usual motion of
 * the last frames. Where too few corners agreed (blur, bare track), these are the only starts; each spot says how much
 * it knows, so nothing is claimed along bare lane lines. `doubt`: the motions given are not confirmed by earlier frames.
 * The matches returned always fit the refined motion: a solve that starts at one the refined spots all contradict would
 * reject them as outliers and stop anywhere.
 */
export function settleMotion(a: Pyramid, b: Pyramid, sites: readonly { x: number; y: number }[], first: EgoMotion | null, others: readonly Similarity[], moving: boolean, tolPx: number, usual?: Similarity, doubt = false): SettledMotion {
  const { width, height } = a.levels[0];
  const cx = width / 2;
  const cy = height / 2;
  const tried: Similarity[] = [];
  type Settled = SettledMotion & { v: Float64Array };
  let best: Settled | null = null;
  let bestScore: number | null = null;
  let margin = 0;
  const scoreOf = (v: Float64Array, sim: Similarity) => accountsFor(a, b, sites, v) * (doubt ? 1 : priorWeight(sim, usual && { sim: usual, sigmaPx: 0.03 * width }));
  const attempt = (sim: Similarity, from: readonly PointMatch[]) => {
    tried.push(sim);
    const fine = refineMatches(a, b, sites, from);
    const v = fine.length >= 12 ? fitStretch(fine, cx, cy) : null;
    const refined = v && fitSimilarity(fine, cx, cy);
    if (!v || !refined) return;
    if (best) {
      if (Math.hypot(refined.tx - best.sim.tx, refined.ty - best.sim.ty) < 0.5) return;
      const score = scoreOf(v, refined);
      if (score <= (bestScore ??= scoreOf(best.v, best.sim)) + margin) return;
      bestScore = score;
    }
    const agree = first ? first.matches.filter((p) => stretchError(v, p, cx, cy) < tolPx) : [];
    best = { sim: refined, matches: first && agree.length > 0.6 * first.matches.length ? agree : fine.map(({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 })), fine, v };
  };
  const start = (s: Similarity) => {
    if (tried.some((q) => Math.hypot(q.tx - s.tx, q.ty - s.ty) < 0.003 * width)) return;
    attempt(s, sites.map((p) => {
      const q = applySimilarity(s, p.x, p.y, cx, cy);
      return { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
    }));
  };
  if (first) attempt(first.sim, first.matches);
  if (moving || !first) for (const s of others) start(s);
  // A false motion once believed (a fence looks the same one post further on) predicts itself again and again. So at the
  // start, see whether the camera is slow or still instead. Only there, and only if clearly better: later on, runners the
  // camera follows and lane lines speak for a still camera too.
  if (moving && doubt && best) {
    margin = 0.15;
    start(IDENTITY);
  }
  // Nothing fits at all: the camera was jolted out of reach. Look a little further to all sides.
  if (!best && others.length) for (const [i, j] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) start({ ...others[0], tx: others[0].tx + 0.017 * i * width, ty: others[0].ty + 0.017 * j * width });
  return best ?? { sim: first?.sim ?? others[0] ?? IDENTITY, matches: first?.matches ?? [], fine: [] };
}

/** Distinct motions present between two frames: every sizeable group of agreeing corners, from several coarse guesses. */
function motionHypotheses(a: Pyramid, b: Pyramid, corners: readonly { x: number; y: number }[]): Similarity[] {
  const { width, height } = a.levels[0];
  const cx = width / 2;
  const cy = height / 2;
  let m: PointMatch[] = [];
  for (const c of coarseShifts(a, b, { x: 0, y: 0 }, 0.09 * width, true, 3)) m = m.concat(trackCorners(a, b, corners, { ...IDENTITY, tx: c.x, ty: c.y }, true));
  m = dedupe(m);
  const out: Similarity[] = [];
  for (let k = 0; k < 4 && m.length >= 8; k++) {
    const r = ransacSimilarity(m, cx, cy, 1.2, 300);
    if (!r || r.inliers.length < 7) break;
    out.push(r.sim);
    m = m.filter((p) => !r.inliers.includes(p));
  }
  return out;
}

/**
 * Camera speed at a frame with no history (the tap may be in the middle of a fast pan). Every motion seen in
 * any neighbouring pair is a candidate. Each is followed through all the frames given, and scored by how much of the
 * picture still lines up ~5 frames apart: the background is rigid and passes, running bodies change shape and
 * do not, even when the camera follows them and they cover most of the texture. Give it 6–9 frames.
 */
export function bootstrapMotion(pyramids: readonly Pyramid[]): Similarity {
  const mask = new OverlayMask();
  const n = pyramids.length - 1;
  if (n < 1) return IDENTITY;
  const width = pyramids[0].levels[0].width;
  const changed: number[] = [];
  for (let i = 0; i < n; i++) changed.push(mask.update(pyramids[i].levels[0], pyramids[i + 1].levels[0]));
  const real = changed.filter((c) => c >= SAME_FRAME);
  if (!real.length || median(real) < MOVING) return IDENTITY; // camera (nearly) still
  const usable = (p: { x: number; y: number }) => mask.coverage() > 0.3 || !mask.has(p.x, p.y);
  const corners = pyramids.slice(0, n).map((p, i) => (changed[i] < SAME_FRAME ? [] : findCorners(p.levels[0]).filter(usable)));

  const groups: { sim: Similarity; votes: number }[] = [];
  for (let i = 0; i < n; i++) {
    if (changed[i] < SAME_FRAME) continue;
    for (const s of motionHypotheses(pyramids[i], pyramids[i + 1], corners[i])) {
      const g = groups.find((q) => Math.hypot(q.sim.tx - s.tx, q.sim.ty - s.ty) < 0.008 * width);
      if (g) g.votes++;
      else groups.push({ sim: s, votes: 1 });
    }
  }
  groups.sort((p, q) => q.votes - p.votes);

  const lag = Math.min(5, n);
  let best = IDENTITY;
  let bestScore = -1;
  for (const g of groups.slice(0, 6)) {
    const steps: Similarity[] = [];
    let s = g.sim;
    for (let i = 0; i < n; i++) {
      if (changed[i] < SAME_FRAME) {
        steps.push(IDENTITY);
        continue;
      }
      const m = trackCorners(pyramids[i], pyramids[i + 1], corners[i], s, true, Math.min(2, pyramids[i].levels.length - 1));
      const r = ransacSimilarity(m, width / 2, pyramids[i].levels[0].height / 2, 1.2, 200, { sim: s, sigmaPx: 0.00625 * width });
      if (r && r.inliers.length >= 8) s = r.sim;
      steps.push(s);
    }
    let score = 0;
    for (let i = 0; i + lag <= n; i++) {
      let c = IDENTITY;
      for (let j = i; j < i + lag; j++) c = composeSimilarity(steps[j], c);
      score += explains(pyramids[i], pyramids[i + lag], c);
    }
    if (score > bestScore) {
      bestScore = score;
      const moving = steps.filter((_, i) => changed[i] >= SAME_FRAME);
      // The step in the middle of the window, where the caller starts.
      best = moving[moving.length >> 1];
    }
  }
  return best;
}

/** Changed fraction of textured pixels below which two frames are the same picture, and above which the camera moves. */
const SAME_FRAME = 0.01;
const MOVING = 0.35;

// ---------------- On-screen graphics ----------------

/**
 * Finds logos, clocks and score bars burnt into broadcast footage: textured pixels that stay the same while
 * the rest of the picture moves. Evidence accumulates only while the scene is moving, so nothing is ever
 * masked on a tripod clip.
 */
export class OverlayMask {
  private score: Float32Array | null = null;
  private mask: Uint8Array | null = null;
  private state: Uint8Array | null = null;
  private covered = 0;
  private w = 0;
  private h = 0;
  private static readonly CELL = 4;

  /** Feed consecutive frames. Returns the fraction of textured pixels that changed, averaged over the picture (≈0: repeated frame or still camera). */
  update(a: GrayImage, b: GrayImage): number {
    const W = a.width;
    const H = a.height;
    if (!this.score) this.score = new Float32Array(W * H);
    const A = a.data;
    const B = b.data;
    // Counted per block of the picture, so eight runners or a dense score bar weigh by their area, not their detail.
    const bw = Math.ceil(W / 16);
    const bh = Math.ceil(H / 9);
    const textured = new Uint16Array(16 * 9);
    const changed = new Uint16Array(16 * 9);
    const state = (this.state ??= new Uint8Array(W * H)).fill(0); // 1 = textured & unchanged, 2 = changed
    for (let y = 1; y < H - 1; y++) {
      const row = Math.floor(y / bh) * 16;
      for (let x = 1, i = y * W + 1; x < W - 1; x++, i++) {
        if (Math.abs(B[i + 1] - B[i - 1]) + Math.abs(B[i + W] - B[i - W]) < 24) continue;
        const block = row + Math.floor(x / bw);
        textured[block]++;
        if (Math.abs(A[i] - B[i]) > 8) {
          changed[block]++;
          state[i] = 2;
        } else state[i] = 1;
      }
    }
    let sum = 0;
    let weight = 0;
    for (let k = 0; k < textured.length; k++) {
      const w = Math.min(1, textured[k] / (0.05 * bw * bh));
      if (!textured[k]) continue;
      sum += (w * changed[k]) / textured[k];
      weight += w;
    }
    const c = weight ? sum / weight : 0;
    if (c < MOVING) return c;
    const S = this.score;
    // Cells with several persistent pixels, dilated so changing digits inside a clock are covered too.
    const C = OverlayMask.CELL;
    this.w = Math.ceil(W / C);
    this.h = Math.ceil(H / C);
    const count = new Uint8Array(this.w * this.h);
    for (let y = 0, i = 0; y < H; y++) {
      const row = Math.floor(y / C) * this.w;
      for (let x = 0; x < W; x++, i++) {
        const s = state[i];
        if (s === 0 && S[i] === 0) continue;
        const v = s === 1 ? Math.min(12, S[i] + c) : s === 2 ? Math.max(0, S[i] - 3 * c) : S[i] < 0.01 ? 0 : S[i] * 0.97;
        S[i] = v;
        if (v > 3) count[row + (x >> 2)]++;
      }
    }
    const m = new Uint8Array(this.w * this.h);
    const r = 4;
    for (let y = 0; y < this.h; y++)
      for (let x = 0; x < this.w; x++)
        if (count[y * this.w + x] >= 3)
          for (let j = Math.max(0, y - r); j <= Math.min(this.h - 1, y + r); j++) for (let i = Math.max(0, x - r); i <= Math.min(this.w - 1, x + r); i++) m[j * this.w + i] = 1;
    this.covered = m.reduce((p, v) => p + v, 0) / m.length;
    this.mask = m;
    return c;
  }

  has(x: number, y: number): boolean {
    if (!this.mask) return false;
    const i = Math.floor(x / OverlayMask.CELL);
    const j = Math.floor(y / OverlayMask.CELL);
    return i >= 0 && j >= 0 && i < this.w && j < this.h && this.mask[j * this.w + i] === 1;
  }

  /** Fraction of the frame masked. */
  coverage(): number {
    return this.covered;
  }
}
