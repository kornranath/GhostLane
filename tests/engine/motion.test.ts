import { describe, expect, it } from 'vitest';
import {
  estimatePan,
  matchBlocks,
  panFromMatches,
  panFromMatchesRawPixels,
  snapTripod,
  solvePanGraph,
  type GrayImage,
} from '../../src/engine/motion';

/** Smooth deterministic value noise on the sphere of directions (azimuth, elevation). */
function hash(i: number, j: number): number {
  let h = (i * 374761393 + j * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function noise(u: number, v: number): number {
  const i = Math.floor(u);
  const j = Math.floor(v);
  const fu = u - i;
  const fv = v - j;
  const s = (t: number) => t * t * (3 - 2 * t);
  const a = hash(i, j);
  const b = hash(i + 1, j);
  const c = hash(i, j + 1);
  const d = hash(i + 1, j + 1);
  return a + (b - a) * s(fu) + (c - a) * s(fv) + (a - b - c + d) * s(fu) * s(fv);
}

/** Render what a pure-rotation pinhole camera sees: texture painted on the sphere of directions. */
function render(width: number, height: number, f: number, yaw: number, pitch = 0): GrayImage {
  const data = new Float32Array(width * height);
  const cx = width / 2;
  const cy = height / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Ray in camera coords, rotate by pitch (about x) then yaw (about y).
      const rx = x - cx;
      let ry = y - cy;
      let rz = f;
      const cp = Math.cos(pitch);
      const sp = Math.sin(pitch);
      [ry, rz] = [ry * cp + rz * sp, -ry * sp + rz * cp];
      const az = yaw + Math.atan2(rx, rz);
      const el = Math.atan2(ry, Math.hypot(rx, rz));
      const u = az / 0.012;
      const v = el / 0.012;
      data[y * width + x] = 255 * (0.65 * noise(u, v) + 0.35 * noise(u * 2.3 + 17, v * 2.3 + 5));
    }
  }
  return { width, height, data };
}

const W = 480;
const Hh = 270;
const f = W / 2 / Math.tan((67 * Math.PI) / 360); // ≈ 364 px

describe('pan estimation', () => {
  it('angle-based pan is unbiased for blocks near the frame edge; a raw pixel median is biased', () => {
    const dTrue = (2 * Math.PI) / 180;
    const a = render(W, Hh, f, 0);
    const b = render(W, Hh, f, dTrue);
    // Only use blocks near the right edge (|α| ≈ 25–33°).
    const edge = [{ x: W - 90, y: 0, w: 90, h: Hh }];
    const matches = matchBlocks(a, b, { f, regions: edge, searchX: 24, searchY: 4, maxBlocks: 40 });
    expect(matches.length).toBeGreaterThan(5);
    const est = panFromMatches(matches, f, W / 2, Hh / 2);
    expect(est.ok).toBe(true);
    expect(Math.abs(est.dTheta / dTrue - 1)).toBeLessThan(0.03);
    const raw = panFromMatchesRawPixels(matches, f);
    expect(raw / dTrue - 1).toBeGreaterThan(0.2); // sec²(≈29°) ≈ 1.3 → ~30% over-estimate
  });

  it('whole-frame estimate recovers pan and pitch, ignoring masked runner boxes', () => {
    const a = render(W, Hh, f, 0.3, 0);
    const b = render(W, Hh, f, 0.3 - 0.025, 0.008);
    // A "runner" pasted at different places in each frame must be ignored via masks.
    for (const [img, x0] of [[a, 200], [b, 230]] as const) {
      for (let y = 100; y < 220; y++) for (let x = x0; x < x0 + 30; x++) img.data[y * W + x] = (x * 37 + y * 11) % 255;
    }
    const est = estimatePan(a, b, { f, masks: [{ x: 190, y: 95, w: 80, h: 130 }], searchX: 20, searchY: 6 });
    expect(est.ok).toBe(true);
    expect(est.dTheta).toBeCloseTo(-0.025, 3);
    expect(est.dPitch).toBeCloseTo(0.008, 3);
  });

  it('a static tripod shot estimates zero and snaps to exactly zero', () => {
    const a = render(W, Hh, f, 0.1);
    const est = estimatePan(a, a, { f });
    expect(Math.abs(est.dTheta)).toBeLessThan(1e-4);
    expect(snapTripod([0, 0.0003, -0.0002]).pans).toEqual([0, 0, 0]);
    expect(snapTripod([0, 0.05]).tripod).toBe(false);
  });

  it('pose-graph accumulation uses reference pairs to limit drift', () => {
    const truth = [0, 0.01, 0.02, 0.03, 0.04, 0.05];
    // Consecutive measurements each biased by +0.001; references to keyframe 0 are unbiased.
    const meas = [];
    for (let i = 1; i < truth.length; i++) meas.push({ from: i - 1, to: i, dTheta: truth[i] - truth[i - 1] + 0.001, weight: 1 });
    const chained = solvePanGraph(truth.length, meas);
    for (let i = 2; i < truth.length; i++) meas.push({ from: 0, to: i, dTheta: truth[i], weight: 1 });
    const fused = solvePanGraph(truth.length, meas);
    const err = (xs: number[]) => Math.abs(xs[xs.length - 1] - truth[truth.length - 1]);
    expect(err(chained)).toBeCloseTo(0.005, 9);
    expect(err(fused)).toBeLessThan(err(chained) / 2);
  });
});
