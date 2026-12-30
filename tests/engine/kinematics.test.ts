import { describe, expect, it } from 'vitest';
import {
  buildCurve,
  computeSplits,
  enforceMonotone,
  pchip,
  plausibilityFlags,
  resampleUniform,
  runStats,
  savitzkyGolay,
  splitDistances,
  timeAtDistance,
} from '../../src/engine/kinematics';
import { gaussian, mulberry32 } from '../../src/engine/numeric';
import { curveFromModel, modelD, modelTimeAtDistance, modelV } from '../../src/engine/sprintModel';

const truth = { vmax: 10.2, tau: 1.15, c: 0 };

describe('interpolation and clean-up', () => {
  it('PCHIP passes through the knots and stays monotone', () => {
    const xs = [0, 1, 2, 3, 4];
    const ys = [0, 1, 1, 5, 6];
    const f = pchip(xs, ys);
    xs.forEach((x, i) => expect(f(x)).toBeCloseTo(ys[i], 12));
    let prev = -Infinity;
    for (let x = 0; x <= 4; x += 0.01) {
      const y = f(x);
      expect(y).toBeGreaterThanOrEqual(prev - 1e-12);
      prev = y;
    }
    // Flat segment stays flat (no overshoot).
    for (let x = 1; x <= 2; x += 0.1) expect(f(x)).toBeCloseTo(1, 9);
  });

  it('enforces d(t) non-decreasing with a least-squares fit', () => {
    expect(enforceMonotone([0, 2, 1, 3])).toEqual([0, 1.5, 1.5, 3]);
    expect(enforceMonotone([1, 2, 3])).toEqual([1, 2, 3]);
  });

  it('resamples to a uniform 100 Hz grid', () => {
    const { t } = resampleUniform([0, 0.5, 1.003], [0, 1, 2], 100);
    expect(t[1] - t[0]).toBeCloseTo(0.01, 12);
    expect(t[t.length - 1]).toBeCloseTo(1.003, 12);
  });

  it('Savitzky–Golay is exact on polynomials up to its order, including the derivative', () => {
    const dt = 0.01;
    const ys = Array.from({ length: 101 }, (_, i) => 3 + 2 * (i * dt) + 0.5 * (i * dt) ** 2 - 0.2 * (i * dt) ** 3);
    const sm = savitzkyGolay(ys, 21, 3, 0, dt);
    const d1 = savitzkyGolay(ys, 21, 3, 1, dt);
    for (let i = 0; i < ys.length; i++) {
      const x = i * dt;
      expect(sm[i]).toBeCloseTo(ys[i], 9);
      expect(d1[i]).toBeCloseTo(2 + x - 0.6 * x * x, 6);
    }
  });

  it('builds a 100 Hz curve with velocity from noisy 15 Hz samples', () => {
    const rand = mulberry32(3);
    const ts: number[] = [];
    const ds: number[] = [];
    for (let t = 0; t <= 7; t += 1 / 15) {
      ts.push(t);
      ds.push(modelD(truth, 'blocks', t) + 0.03 * gaussian(rand));
    }
    const curve = buildCurve(ts, ds);
    expect(curve[1].t - curve[0].t).toBeCloseTo(0.01, 12);
    for (let i = 1; i < curve.length; i++) expect(curve[i].d).toBeGreaterThanOrEqual(curve[i - 1].d);
    const mid = curve.find((p) => Math.abs(p.t - 4) < 1e-6)!;
    expect(Math.abs(mid.v - modelV(truth, 'blocks', 4))).toBeLessThan(0.3);
  });
});

describe('splits and stats', () => {
  it('split distances: every 10 m to 100, every 50 m beyond, plus anchors', () => {
    expect(splitDistances(60)).toEqual([10, 20, 30, 40, 50, 60]);
    expect(splitDistances(200, [55])).toEqual([10, 20, 30, 40, 50, 55, 60, 70, 80, 90, 100, 150, 200]);
    expect(splitDistances(35)).toEqual([10, 20, 30, 35]);
  });

  it('computes cumulative times, segment speeds, peak and average speed', () => {
    const T = modelTimeAtDistance(truth, 'blocks', 60);
    const curve = curveFromModel(truth, 'blocks', T);
    const splits = computeSplits(curve, splitDistances(60), [60]);
    for (const s of splits) expect(s.timeS).toBeCloseTo(modelTimeAtDistance(truth, 'blocks', s.distanceM), 3);
    const s20 = splits.find((s) => s.distanceM === 20)!;
    const s10 = splits.find((s) => s.distanceM === 10)!;
    expect(s20.segmentSpeedMps).toBeCloseTo(10 / (s20.timeS - s10.timeS), 9);
    expect(splits.find((s) => s.distanceM === 60)!.direct).toBe(true);
    expect(s20.direct).toBe(false);

    const st = runStats(curve, 60, T);
    expect(st.avgSpeedMps).toBeCloseTo(60 / T, 9);
    expect(st.peakSpeedMps).toBeCloseTo(modelV(truth, 'blocks', T), 3); // no fatigue → peak at the end
    expect(st.peakAtS).toBeCloseTo(T, 1);
  });

  it('peak speed with fatigue is found mid-run', () => {
    const p = { vmax: 10, tau: 1.2, c: 0.15 };
    const T = modelTimeAtDistance(p, 'blocks', 100);
    const st = runStats(curveFromModel(p, 'blocks', T), 100, T);
    expect(st.peakAtS).toBeLessThan(T - 1);
    expect(timeAtDistance(curveFromModel(p, 'blocks', T), 100)).toBeCloseTo(T, 3);
  });

  it('flags physically implausible speeds and accelerations', () => {
    const curve = [
      { t: 0, d: 0, v: 0 },
      { t: 0.01, d: 0, v: 0.5 },
      { t: 0.02, d: 0.01, v: 13.5 },
    ];
    const flags = plausibilityFlags(curve);
    expect(flags.some((f) => f.kind === 'speed')).toBe(true);
    expect(flags.some((f) => f.kind === 'acceleration')).toBe(true);
    expect(plausibilityFlags(curveFromModel(truth, 'blocks', 6))).toHaveLength(0);
    // World class: 11-12 m/s² in the first steps is real; the same later in the race is not.
    const best = curveFromModel({ vmax: 12, tau: 1, c: 0 }, 'blocks', 6);
    expect(plausibilityFlags(best)).toHaveLength(0);
    expect(plausibilityFlags(best.map((p) => (p.t > 3 ? { ...p, v: p.v + 11.5 * Math.min(0.1, p.t - 3) } : p))).length).toBeGreaterThan(0);
  });
});
