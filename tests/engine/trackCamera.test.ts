// The 3D track camera on self-made geometry with known truth: stand heights and distances of real meets, long
// lenses that zoom, pan + tilt + roll, both running directions, noisy torso points and hand-tapped lines.

import { describe, expect, it } from 'vitest';
import { distort, expSO3, logSO3, mul, transpose, apply, type Mat3, type Vec3 } from '../../src/engine/cameraPath';
import { gaussian, mulberry32 } from '../../src/engine/numeric';
import { frameToTime, isStub, poseAt, solveTrackCamera, type TrackCameraPoint, type TrackCameraResult } from '../../src/engine/trackCamera';
import type { PoseSample } from '../../src/engine/trackingPipeline';
import type { CalibrationLine } from '../../src/types';

const W = 1280;
const H = 720;
const HEIGHT_M = 1.8;

interface Spec {
  s0: number;
  L: number;
  h: number;
  dir: 1 | -1;
  /** Horizontal field of view at the start and at the finish, degrees. */
  fov: [number, number];
  lines: number[];
  torsoPx: number;
  tapPx: number;
  seed: number;
}

/** Distance run after t seconds (0 → ~11.5 m/s). */
const dist = (t: number) => 11.6 * (t - 1.25 * (1 - Math.exp(-Math.max(0, t) / 1.25)));

function makeCase(o: Spec) {
  const rnd = mulberry32(o.seed);
  const g = () => gaussian(rnd);
  let T = 9;
  while (dist(T) < 100) T += 0.01;
  // World axes here: right along the track as seen, forward, up. Camera axes: right, down, forward.
  const base: Mat3 = [1, 0, 0, 0, 0, -1, 0, 1, 0];
  const poses: PoseSample[] = [];
  const world = (t: number): { M: Mat3; f: number } => {
    const u = o.dir * (dist(Math.max(0, Math.min(T, t - 0.1))) - o.s0) + 0.6 * Math.sin(1.7 * t);
    const yaw = Math.atan2(u, o.L);
    const range = Math.hypot(u, o.L);
    const tilt = Math.atan2(o.h - 1, range) + 0.004 * Math.sin(3 * t);
    const roll = 0.02 + 0.006 * Math.sin(1.3 * t);
    const fov = ((o.fov[0] + (o.fov[1] - o.fov[0]) * Math.min(1, Math.max(0, t / T))) * Math.PI) / 180;
    const M = mul(expSO3([0, 0, roll]), mul(expSO3([tilt, 0, 0]), mul(expSO3([0, -yaw, 0]), base)));
    return { M, f: W / 2 / Math.tan(fov / 2) };
  };
  const first = world(-0.5).M;
  for (let i = 0; i <= Math.round((T + 1) * 15); i++) {
    const t = -0.5 + i / 15;
    const { M, f } = world(t);
    poses.push({ frame: i * 2, t, R: mul(M, transpose(first)), f });
  }
  const project = (s: number, y: number, z: number, t: number) => {
    const { M, f } = world(t);
    const q = apply(M, [o.dir * (s - o.s0), y + o.L, z - o.h] as Vec3);
    return { x: W / 2 + (f * q[0]) / q[2], y: H / 2 + (f * q[1]) / q[2] };
  };
  const points: TrackCameraPoint[] = [];
  for (let i = 0; i <= Math.floor(T * 15); i++) {
    const t = i / 15;
    const s = dist(t);
    const crouch = 1 - 0.35 * Math.max(0, 1 - t / 1.5);
    const torso = project(s, 0, 0.63 * HEIGHT_M * crouch, t);
    const foot = project(s, 0, 0.04 + 0.08 * Math.abs(Math.sin(12 * t)), t);
    const top = project(s, 0, 0.98 * HEIGHT_M * crouch, t);
    const bad = rnd() < 0.04 ? 15 * g() : 0;
    points.push({
      t,
      tRel: t,
      torso: { x: torso.x + o.torsoPx * g() + bad, y: torso.y + o.torsoPx * g() },
      footY: foot.y + o.torsoPx * g(),
      boxTop: top.y + o.torsoPx * g(),
      h: foot.y - top.y,
    });
  }
  const lines: CalibrationLine[] = o.lines.map((d) => {
    let t = 0;
    while (dist(t) < d && t < T) t += 1 / 30;
    const p = (y: number) => {
      const q = project(d, y, 0, t);
      return { x: q.x + o.tapPx * g(), y: q.y + o.tapPx * g() };
    };
    return { role: d === 0 ? 'start' : d === 100 ? 'finish' : 'mid', distanceM: d, near: p(-1.8), far: p(2.4), frame: Math.round((t + 0.5) * 30) };
  });
  return { poses, points, lines, project, T };
}

/** Distance error of a noise-free torso, at 10 m steps, with the reported 1σ. */
function errors(c: ReturnType<typeof makeCase>, r: TrackCameraResult): { d: number; err: number; sigma: number }[] {
  const out: { d: number; err: number; sigma: number }[] = [];
  for (let d = 0; d <= 100; d += 10) {
    let t = 0;
    while (dist(t) < d && t < c.T) t += 0.002;
    const s = dist(t);
    const p = c.project(s, 0, 0.63 * HEIGHT_M, t);
    out.push({ d, err: r.camera.distanceOf(p.x, p.y, t, HEIGHT_M) - s, sigma: r.sigmaS(t, p.x, p.y) });
  }
  return out;
}

const solve = (c: ReturnType<typeof makeCase>, lines = c.lines) =>
  solveTrackCamera({ poses: c.poses, width: W, height: H, lines, points: c.points, athleteHeightM: HEIGHT_M, startM: 0, finishM: 100 });

const base: Spec = { s0: 60, L: 30, h: 12, dir: 1, fov: [12, 26], lines: [0, 100], torsoPx: 3, tapPx: 0.7, seed: 1 };

// [name, camera, worst error allowed with the 30 m and 60 m marks]. Looking almost straight down the track one
// centimetre of runner height is worth many of distance, so the oblique stands cannot do better near the start.
const STANDS: [string, Partial<Spec>, number][] = [
  ['low stand near the finish', { s0: 85, L: 18, h: 5, fov: [9, 40] }, 1],
  ['middle of the stand', { s0: 50, L: 30, h: 12, fov: [18, 24] }, 0.35],
  ['high stand, long lens', { s0: 75, L: 60, h: 20, fov: [8, 14] }, 0.35],
  ['past the finish', { s0: 110, L: 25, h: 9, fov: [7, 30] }, 0.7],
  ['near the start', { s0: 15, L: 40, h: 15, fov: [22, 9] }, 0.35],
];

// Each case solves several cameras; the default 5 s is not enough on a busy machine.
describe('solveTrackCamera', { timeout: 60_000 }, () => {
  for (const [name, part, marked] of STANDS) {
    for (const dir of [1, -1] as const) {
      const way = dir === 1 ? 'left to right' : 'right to left';
      for (const [what, lines, bound] of [['start and finish lines only', [0, 100], 1.6], ['with 30 m and 60 m marks', [0, 30, 60, 100], marked]] as const) {
        it(`${name}, ${way}: ${what}`, () => {
          for (const seed of [1, 2, 3]) {
            const c = makeCase({ ...base, ...part, dir, seed, lines: [...lines] });
            const r = solve(c)!;
            expect(r.lineRmsPx).toBeLessThan(1.5);
            for (const { err, sigma, d } of errors(c, r)) {
              expect(Math.abs(err), `${d} m, seed ${seed}`).toBeLessThan(bound);
              expect(Math.abs(err), `${d} m, seed ${seed}: against the reported ±`).toBeLessThan(2.5 * sigma + 0.1);
            }
          }
        });
      }
    }
  }

  it('recovers the camera position from clean data', () => {
    const c = makeCase({ ...base, torsoPx: 0.3, tapPx: 0.1, lines: [0, 30, 60, 100] });
    const r = solve(c)!;
    expect(Math.abs(r.s0 - 60)).toBeLessThan(1.5);
    expect(Math.abs(r.L / 30 - 1)).toBeLessThan(0.05);
    expect(Math.abs(r.cameraHeightM / 12 - 1)).toBeLessThan(0.05);
    expect(r.lineRmsPx).toBeLessThan(1);
  });

  it('projects and reads back ground points', () => {
    const c = makeCase(base);
    const r = solve(c)!;
    const p = r.camera.project(42, 1.5, 0, 5)!;
    const back = r.camera.groundAt(p.x, p.y, 5)!;
    expect(back.s).toBeCloseTo(42, 6);
    expect(back.y).toBeCloseTo(1.5, 6);
    const q = r.camera.project(42, 0, 1, 5)!;
    expect(r.camera.distanceOf(q.x, q.y, 5, HEIGHT_M)).toBeCloseTo(42, 6);
  });

  it('takes and gives real video pixels when the lens distortion is known', () => {
    const c = makeCase({ ...base, lines: [0, 30, 60, 100] });
    const k1 = -0.017;
    const bend = (p: { x: number; y: number }) => distort(p.x, p.y, k1, W, H);
    const lines = c.lines.map((l) => ({ ...l, near: bend(l.near), far: bend(l.far) }));
    const points = c.points.map((p) => ({ ...p, torso: bend(p.torso), footY: bend({ x: p.torso.x, y: p.footY! }).y, boxTop: bend({ x: p.torso.x, y: p.boxTop! }).y }));
    const r = solveTrackCamera({ poses: c.poses, width: W, height: H, k1, lines, points, athleteHeightM: HEIGHT_M, startM: 0, finishM: 100 })!;
    for (const t of [1, 4, 8]) {
      const s = dist(t);
      const seen = bend(c.project(s, 0, 0.63 * HEIGHT_M, t));
      expect(Math.abs(r.camera.distanceOf(seen.x, seen.y, t, HEIGHT_M) - s)).toBeLessThan(0.3);
      const p = r.camera.project(s + 3, 1, 0, t)!;
      const g = r.camera.groundAt(p.x, p.y, t)!;
      expect(g.s).toBeCloseTo(s + 3, 4);
      expect(g.y).toBeCloseTo(1, 4);
    }
  });

  it('is less uncertain with more lines', () => {
    const worst = (lines: number[]) => {
      const c = makeCase({ ...base, lines });
      return Math.max(...errors(c, solve(c)!).map((e) => e.sigma));
    };
    expect(worst([0, 30, 60, 100])).toBeLessThan(0.5 * worst([0, 100]));
  });

  it('sees through lens distortion that makes the measured focal length wrong', () => {
    // What a distortion-free path solve reports for a 1.2% barrel: angles 1/g of the truth's, focal length × 1/g.
    const c = makeCase({ ...base, lines: [0, 30, 60, 100] });
    const wrong = 1.5;
    const poses = c.poses.map((p) => ({ ...p }));
    for (let i = 1; i < poses.length; i++) {
      const w = logSO3(mul(c.poses[i].R, transpose(c.poses[i - 1].R)));
      poses[i].R = mul(expSO3([w[0] * wrong, w[1] * wrong, w[2]]), poses[i - 1].R);
    }
    for (const p of poses) p.f /= wrong;
    const r = solveTrackCamera({ poses, width: W, height: H, lines: c.lines, points: c.points, athleteHeightM: HEIGHT_M, startM: 0, finishM: 100 })!;
    expect(r.focalScale).toBeGreaterThan(1.2);
    expect(Math.max(...errors(c, r).map((e) => Math.abs(e.err)))).toBeLessThan(1.5);
  });

  it('the sprint-curve prior steadies two lines and barely touches four', () => {
    const run = (lines: number[], sprint: boolean) => {
      const c = makeCase({ ...base, seed: 2, lines });
      const r = solveTrackCamera({ poses: c.poses, width: W, height: H, lines: c.lines, points: c.points, athleteHeightM: HEIGHT_M, startM: 0, finishM: 100, sprintTimeS: sprint ? c.T : null })!;
      return errors(c, r);
    };
    const worst = (e: { sigma: number }[]) => Math.max(...e.map((x) => x.sigma));
    expect(worst(run([0, 100], true))).toBeLessThan(worst(run([0, 100], false)));
    const a = run([0, 30, 60, 100], true);
    const b = run([0, 30, 60, 100], false);
    a.forEach((e, i) => expect(Math.abs(e.err - b[i].err)).toBeLessThan(0.15));
  });

  it('undragged lines still give a usable but low-confidence result', () => {
    const c = makeCase({ ...base, lines: [0, 100] });
    const stubs = c.lines.map((l) => {
      const t = frameToTime(c.poses, l.frame);
      const p = c.project(l.distanceM, 0, 0, t); // tapped at the runner's lane
      return { ...l, near: p, far: { x: p.x, y: p.y - 40 } };
    });
    expect(stubs.every(isStub)).toBe(true);
    const r = solve(c, stubs)!;
    expect(r.confidence).toBe('low');
    expect(Math.max(...errors(c, r).map((e) => Math.abs(e.err)))).toBeLessThan(3);
  });

  it('needs two different lines', () => {
    const c = makeCase(base);
    expect(solve(c, c.lines.slice(0, 1))).toBeNull();
  });
});

describe('poseAt', () => {
  it('interpolates rotation and zoom, and clamps at the ends', () => {
    const R1 = expSO3([0.02, 0.1, 0]);
    const poses: PoseSample[] = [
      { frame: 0, t: 0, R: expSO3([0, 0, 0]), f: 1000 },
      { frame: 10, t: 1, R: R1, f: 4000 },
    ];
    expect(poseAt(poses, -1).f).toBe(1000);
    expect(poseAt(poses, 5).f).toBe(4000);
    const m = poseAt(poses, 0.5);
    expect(m.f).toBeCloseTo(2000, 6);
    expSO3([0.01, 0.05, 0]).forEach((v, i) => expect(m.R[i]).toBeCloseTo(v, 6));
  });
});
