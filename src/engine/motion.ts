// Background pan estimation (brief §4.4 "Estimating the pan"). Pure TS on grayscale buffers so it runs
// in a Worker and in tests. Every block match is converted to an angle BEFORE combining: near the frame
// edge one degree of pan moves the image ~sec²(α) more pixels than at the centre, so a median of raw
// pixel shifts is biased.

import { mad, median, solveLinear } from './numeric';

export interface GrayImage {
  width: number;
  height: number;
  data: Float32Array;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** RGBA → grayscale, box-downscaled by an integer factor. */
export function toGray(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, downscale = 1): GrayImage {
  const s = Math.max(1, Math.floor(downscale));
  const w = Math.floor(width / s);
  const h = Math.floor(height / s);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let dy = 0; dy < s; dy++) {
        for (let dx = 0; dx < s; dx++) {
          const i = ((y * s + dy) * width + (x * s + dx)) * 4;
          acc += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
        }
      }
      out[y * w + x] = acc / (s * s);
    }
  }
  return { width: w, height: h, data: out };
}

export interface PanEstimateOptions {
  /** Focal length in pixels at this image's resolution. */
  f: number;
  cx?: number;
  cy?: number;
  /** Regions to ignore (runner boxes), in this image's pixels. */
  masks?: Box[];
  /** Only use blocks whose centres fall inside these regions (default: whole frame). */
  regions?: Box[];
  blockSize?: number;
  /** Block grid step (default = blockSize). */
  step?: number;
  /** Horizontal / vertical search radius in pixels. */
  searchX?: number;
  searchY?: number;
  /** Minimum mean |∂I/∂x| in a block (rejects flat sky and horizontal lane lines). */
  minHorizontalTexture?: number;
  /** Use at most this many of the most textured blocks (default 48). */
  maxBlocks?: number;
  /** Centre of the search window (predicted image shift, pixels). */
  offsetX?: number;
  offsetY?: number;
}

export interface BlockMatch {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  score: number;
}

export interface PanEstimate {
  /** Camera pan from image 1 to image 2, radians (positive = camera turned towards +x). */
  dTheta: number;
  /** Camera pitch change, radians (positive = camera tilted towards +y). */
  dPitch: number;
  /** Robust spread (MAD-σ) of the per-block angles, radians. */
  spread: number;
  blocks: number;
  ok: boolean;
  matches: BlockMatch[];
}

/** Find block correspondences between two frames by exhaustive SAD search with sub-pixel refinement. */
export function matchBlocks(a: GrayImage, b: GrayImage, opts: PanEstimateOptions): BlockMatch[] {
  const bs = opts.blockSize ?? 16;
  const step = opts.step ?? bs;
  const rx = opts.searchX ?? 24;
  const ry = opts.searchY ?? 6;
  const minTex = opts.minHorizontalTexture ?? 4;
  const maxBlocks = opts.maxBlocks ?? 48;
  const ox = Math.round(opts.offsetX ?? 0);
  const oy = Math.round(opts.offsetY ?? 0);
  const W = a.width;
  const Hh = a.height;
  const inside = (px: number, py: number, r: Box) => px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h;
  const overlapsMask = (bx: number, by: number) =>
    (opts.masks ?? []).some((m) => bx < m.x + m.w + rx && bx + bs > m.x - rx && by < m.y + m.h && by + bs > m.y);

  // 1. Candidate blocks, ranked by horizontal texture. Lane lines are horizontal and carry no
  //    horizontal-motion information, so |∂I/∂x| (not overall variance) is the criterion.
  const candidates: { bx: number; by: number; tex: number }[] = [];
  for (let by = Math.max(0, ry - oy); by + bs + ry + oy <= Hh; by += step) {
    if (by + oy - ry < 0) continue;
    for (let bx = Math.max(0, rx - ox); bx + bs + rx + ox <= W; bx += step) {
      if (bx + ox - rx < 0) continue;
      if (opts.regions && !opts.regions.some((r) => inside(bx + bs / 2, by + bs / 2, r))) continue;
      if (overlapsMask(bx, by)) continue;
      let tex = 0;
      for (let y = by; y < by + bs; y++) {
        const row = y * W;
        for (let x = bx + 1; x < bx + bs; x++) tex += Math.abs(a.data[row + x] - a.data[row + x - 1]);
      }
      tex /= bs * (bs - 1);
      if (tex >= minTex) candidates.push({ bx, by, tex });
    }
  }
  candidates.sort((p, q) => q.tex - p.tex);

  // 2. Exhaustive SAD search on the most textured blocks.
  const out: BlockMatch[] = [];
  for (const { bx, by } of candidates.slice(0, maxBlocks)) {
    const costs: number[][] = [];
    let best = Infinity;
    let bi = 0;
    let bj = 0;
    for (let dy = -ry; dy <= ry; dy++) {
      const rowCosts: number[] = [];
      for (let dx = -rx; dx <= rx; dx++) {
        let sad = 0;
        for (let y = 0; y < bs; y++) {
          const ra = (by + y) * W + bx;
          const rb = (by + y + dy + oy) * W + bx + dx + ox;
          for (let x = 0; x < bs; x++) sad += Math.abs(a.data[ra + x] - b.data[rb + x]);
        }
        rowCosts.push(sad);
        if (sad < best) {
          best = sad;
          bi = dx + rx;
          bj = dy + ry;
        }
      }
      costs.push(rowCosts);
    }
    // Reject matches at the edge of the search window (likely out of range).
    if (bi === 0 || bi === 2 * rx || bj === 0 || bj === 2 * ry) continue;
    // Uniqueness: clearly better than the best match outside its own neighbourhood.
    let second = Infinity;
    for (let j = 0; j < costs.length; j++)
      for (let i = 0; i < costs[j].length; i++)
        if ((Math.abs(i - bi) > 2 || Math.abs(j - bj) > 2) && costs[j][i] < second) second = costs[j][i];
    if (second < best * 1.15 + 1e-9) continue;
    const subx = parabolic(costs[bj][bi - 1], best, costs[bj][bi + 1]);
    const suby = parabolic(costs[bj - 1][bi], best, costs[bj + 1][bi]);
    const ccx = bx + bs / 2;
    const ccy = by + bs / 2;
    out.push({ x1: ccx, y1: ccy, x2: ccx + ox + bi - rx + subx, y2: ccy + oy + bj - ry + suby, score: best / (bs * bs) });
  }
  return out;
}

function parabolic(cm: number, c0: number, cp: number): number {

  if (!Number.isFinite(cm) || !Number.isFinite(cp)) return 0;
  const den = cm - 2 * c0 + cp;
  if (den <= 0) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (cm - cp)) / den));
}

/** Convert matches to camera rotation angles; robust median. */
export function panFromMatches(matches: readonly BlockMatch[], f: number, cx: number, cy: number): PanEstimate {
  if (matches.length < 3) return { dTheta: 0, dPitch: 0, spread: Infinity, blocks: matches.length, ok: false, matches: [...matches] };
  // Image motion angle is atan((x2−cx)/f) − atan((x1−cx)/f); the camera pan is its negative.
  const yaw = matches.map((m) => -(Math.atan((m.x2 - cx) / f) - Math.atan((m.x1 - cx) / f)));
  const pitch = matches.map((m) => -(Math.atan((m.y2 - cy) / f) - Math.atan((m.y1 - cy) / f)));
  // Two-pass robust median: drop > 3σ outliers (e.g. a second runner) and re-median.
  const m0 = median(yaw);
  const s0 = Math.max(mad(yaw), 1e-5);
  const keep = yaw.map((v) => Math.abs(v - m0) <= 3 * s0);
  const yawK = yaw.filter((_, i) => keep[i]);
  const pitchK = pitch.filter((_, i) => keep[i]);
  const dTheta = median(yawK);
  return {
    dTheta,
    dPitch: median(pitchK),
    spread: mad(yawK),
    blocks: yawK.length,
    ok: yawK.length >= 3,
    matches: matches.filter((_, i) => keep[i]),
  };
}

/** Biased comparison method: median of raw pixel shifts converted with a single focal length. */
export function panFromMatchesRawPixels(matches: readonly BlockMatch[], f: number): number {
  return -median(matches.map((m) => m.x2 - m.x1)) / f;
}

export function estimatePan(a: GrayImage, b: GrayImage, opts: PanEstimateOptions): PanEstimate {
  const cx = opts.cx ?? a.width / 2;
  const cy = opts.cy ?? a.height / 2;
  return panFromMatches(matchBlocks(a, b, opts), opts.f, cx, cy);
}

// ---------------- Accumulating pan over a clip ----------------

export interface PanMeasurement {
  from: number;
  to: number;
  dTheta: number;
  /** Inverse variance weight. */
  weight: number;
}

/**
 * Least-squares accumulation of relative pans between keyframes (consecutive pairs plus older
 * reference pairs while they overlap). θ(0) = 0. Limits drift compared with summing consecutive pairs.
 */
export function solvePanGraph(nKeyframes: number, meas: readonly PanMeasurement[]): number[] {
  if (nKeyframes <= 1) return [0];
  const n = nKeyframes - 1; // unknowns θ1..θ(n)
  const A = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const b = new Array<number>(n).fill(0);
  for (const m of meas) {
    const i = m.from - 1;
    const j = m.to - 1;
    const w = m.weight;
    // residual θ_to − θ_from − d
    if (j >= 0) {
      A[j][j] += w;
      b[j] += w * m.dTheta;
    }
    if (i >= 0) {
      A[i][i] += w;
      b[i] -= w * m.dTheta;
    }
    if (i >= 0 && j >= 0) {
      A[i][j] -= w;
      A[j][i] -= w;
    }
  }
  for (let k = 0; k < n; k++) if (A[k][k] === 0) A[k][k] = 1e-9;
  const x = solveLinear(A, b) ?? new Array<number>(n).fill(0);
  return [0, ...x];
}

/** Tripod detection: if every accumulated pan stays within the threshold, snap to exactly zero. */
export function snapTripod(pans: readonly number[], thresholdRad = 0.002): { pans: number[]; tripod: boolean } {
  const tripod = pans.every((p) => Math.abs(p) < thresholdRad);
  return { pans: tripod ? pans.map(() => 0) : [...pans], tripod };
}
