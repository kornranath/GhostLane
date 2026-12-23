import { describe, expect, it } from 'vitest';
import { apply, distort, expSO3, logSO3, mul, solveCameraPath, transpose, undistort, type CameraPathInput, type CameraPathResult, type CameraPose, type PairMatches } from '../../src/engine/cameraPath';

const W = 640;
const H = 360;
const focal = (hfovDeg: number) => W / 2 / Math.tan((hfovDeg * Math.PI) / 360);
const START = focal(67); // a phone lens, whatever the clip was really shot with
const STARTS = [START, 2.2 * START, 5 * START];

function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

/** A pan of `pxPerStep` screen pixels per keyframe that speeds up, slows down, tilts and rolls slightly. */
function truth(n: number, f: (i: number) => number, pxPerStep = 14): CameraPose[] {
  const poses: CameraPose[] = [{ R: [1, 0, 0, 0, 1, 0, 0, 0, 1], f: f(0) }];
  for (let i = 1; i < n; i++) {
    const v = (pxPerStep * (1 + 0.4 * Math.sin(i / 9))) / f(i);
    poses.push({ R: mul(expSO3([0.06 * v * Math.sin(i / 7), -v, 0.03 * v * Math.cos(i / 5)]), poses[i - 1].R), f: f(i) });
  }
  return poses;
}

interface Opts {
  noise?: number;
  outliers?: number;
  k1?: number;
  drop?: (from: number, to: number) => boolean;
}
/** Matches as the pipeline makes them: neighbours, plus longer links every third keyframe. */
function observe(poses: CameraPose[], { noise = 0.15, outliers = 0.08, k1 = 0, drop }: Opts = {}): PairMatches[] {
  const r = rng(42);
  const pairs: PairMatches[] = [];
  const link = (from: number, to: number) => {
    if (from < 0 || drop?.(from, to)) return;
    const R = mul(poses[to].R, transpose(poses[from].R));
    const matches = [];
    for (let k = 0; k < 60; k++) {
      const x1 = r() * W;
      const y1 = r() * H;
      const u = undistort(x1, y1, k1, W, H);
      const q = apply(R, [(u.x - W / 2) / poses[from].f, (u.y - H / 2) / poses[from].f, 1]);
      const d = distort(W / 2 + (poses[to].f * q[0]) / q[2], H / 2 + (poses[to].f * q[1]) / q[2], k1, W, H);
      if (q[2] <= 0 || d.x < 0 || d.y < 0 || d.x > W || d.y > H) continue;
      const bad = r() < outliers ? 4 : 0;
      matches.push({ x1, y1, x2: d.x + (r() + r() - 1) * 2 * noise + bad, y2: d.y + (r() + r() - 1) * 2 * noise });
    }
    pairs.push({ from, to, matches });
  };
  for (let i = 1; i < poses.length; i++) {
    link(i - 1, i);
    if (i % 3 === 0) for (const lag of [6, 15]) link(i - lag, i);
  }
  return pairs;
}
const solve = (poses: CameraPose[], o: Opts = {}, extra: Partial<CameraPathInput> = {}) =>
  solveCameraPath({ n: poses.length, pairs: observe(poses, o), width: W, height: H, zoom: poses.map((p) => p.f / poses[0].f), fStarts: STARTS, fPrior: START, ...extra });

const focalError = (r: CameraPathResult, t: CameraPose[]) => Math.max(...r.poses.map((p, i) => Math.abs(Math.log(p.f / t[i].f))));
/** Worst orientation error as a fraction of the total turn. */
const turnError = (r: CameraPathResult, t: CameraPose[]) => {
  const total = t.slice(1).reduce((a, p, i) => a + Math.hypot(...logSO3(mul(p.R, transpose(t[i].R)))), 0);
  return Math.max(...r.poses.map((p, i) => Math.hypot(...logSO3(mul(p.R, transpose(t[i].R)))))) / total;
};

describe('camera path', () => {
  it.each([8, 20, 40, 60])('finds a %i° lens and every orientation, starting from a 67° guess', (hfov) => {
    const t = truth(70, () => focal(hfov));
    const r = solve(t);
    expect(focalError(r, t)).toBeLessThan(hfov < 10 ? 0.05 : 0.02);
    expect(turnError(r, t)).toBeLessThan(hfov < 10 ? 0.05 : 0.02);
    expect(r.residualPx).toBeLessThan(0.3);
    expect(r.k1).toBe(0);
  });

  it('follows a zoom from 12° to 32° during the pan', () => {
    const t = truth(80, (i) => focal(12 + 20 / (1 + Math.exp(-(i - 40) / 8))));
    const r = solve(t);
    expect(focalError(r, t)).toBeLessThan(0.03);
    expect(turnError(r, t)).toBeLessThan(0.03);
  });

  it('measures lens distortion when asked, instead of blaming the focal length', () => {
    const t = truth(90, () => focal(20));
    const plain = solve(t, { k1: -0.015 });
    const r = solve(t, { k1: -0.015 }, { distortion: true });
    expect(focalError(plain, t)).toBeGreaterThan(0.15);
    expect(r.k1).toBeCloseTo(-0.015, 2);
    expect(Math.abs(r.k1 + 0.015)).toBeLessThan(0.002);
    expect(focalError(r, t)).toBeLessThan(0.05);
    // Harmless on a lens that has none.
    const none = solve(t, {}, { distortion: true });
    expect(Math.abs(none.k1)).toBeLessThan(0.002);
    expect(focalError(none, t)).toBeLessThan(0.05);
  });

  it('distort and undistort are inverses', () => {
    for (const k1 of [-0.03, 0.03]) {
      const u = undistort(620, 15, k1, W, H);
      const d = distort(u.x, u.y, k1, W, H);
      expect(d.x).toBeCloseTo(620, 4);
      expect(d.y).toBeCloseTo(15, 4);
    }
  });

  it('bridges keyframes that have no match to a neighbour', () => {
    const t = truth(70, () => focal(25));
    // One gap spanned by longer links, one that nothing spans.
    const drop = (a: number, b: number) => (b === a + 1 && (a === 20 || a === 21)) || (a <= 45 && b > 45);
    const r = solve(t, { drop });
    expect(r.poses.every((p) => Number.isFinite(p.f) && p.R.every(Number.isFinite))).toBe(true);
    expect(focalError(r, t)).toBeLessThan(0.03);
    // Across the open gap the turn carries on at the neighbouring speed: within 3 px of the 14–20 px step.
    const step = (p: CameraPose[], i: number) => logSO3(mul(p[i + 1].R, transpose(p[i].R)));
    const [a, b] = [step(r.poses, 45), step(t, 45)];
    expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * focal(25)).toBeLessThan(3);
    expect(turnError(r, t)).toBeLessThan(0.03);
  });

  it('says so when the clip barely pans, and stays near the prior', () => {
    const t = truth(40, () => focal(20), 0.04); // 1.6 px in all
    const r = solve(t);
    expect(r.poses.every((p) => p.f > START / 8 && p.f < START * 8)).toBe(true);
    expect(r.sigmaLogF).toBeGreaterThan(0.1);
    // On screen the path is still right, whatever the focal length.
    const shift = (p: CameraPose[]) => {
      const q = apply(p[39].R, [0, 0, 1]);
      return (p[39].f * q[0]) / q[2];
    };
    expect(Math.abs(shift(r.poses) - shift(t))).toBeLessThan(0.5);
    expect(solve(truth(70, () => focal(20))).sigmaLogF).toBeLessThan(0.03);
  });

  it('keeps a still camera still', () => {
    const t = truth(30, () => START, 0);
    const r = solve(t);
    for (const p of r.poses) expect(Math.hypot(...logSO3(p.R)) * p.f).toBeLessThan(0.3);
  });
});
