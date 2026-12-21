import { describe, expect, it } from 'vitest';
import { gaussian, mulberry32 } from '../../src/engine/numeric';
import {
  curveFromModel,
  fitSprintModel,
  modelD,
  modelTimeAtDistance,
  modelV,
  solveTargetModel,
  tauFromHistory,
  timeScaleCurve,
} from '../../src/engine/sprintModel';
import { timeAtDistance } from '../../src/engine/kinematics';

describe('model formulas', () => {
  it('d(t) is the integral of v(t)', () => {
    const p = { vmax: 10.2, tau: 1.15, c: 0.05 };
    const dt = 1e-4;
    for (const t of [0.5, 2, 5, 9]) {
      const num = (modelD(p, 'blocks', t + dt) - modelD(p, 'blocks', t - dt)) / (2 * dt);
      expect(num).toBeCloseTo(modelV(p, 'blocks', t), 6);
    }
  });
  it('flying model: approaches at entry speed before t = 0', () => {
    const p = { vmax: 10.5, tau: 0.8, c: 0, vEntry: 9.8 };
    expect(modelD(p, 'flying', -1)).toBeCloseTo(-9.8, 12);
    expect(modelV(p, 'flying', 0)).toBeCloseTo(9.8, 12);
    const dt = 1e-4;
    const t = 1.3;
    expect((modelD(p, 'flying', t + dt) - modelD(p, 'flying', t - dt)) / (2 * dt)).toBeCloseTo(modelV(p, 'flying', t), 6);
  });
});

describe('model fitting', () => {
  it('recovers vmax and τ from noisy samples to within 2%', () => {
    const truth = { vmax: 10.2, tau: 1.15, c: 0 };
    const rand = mulberry32(42);
    const pts = [];
    for (let t = 0.2; t <= 6.5; t += 1 / 15) pts.push({ t, d: modelD(truth, 'blocks', t) + 0.08 * gaussian(rand) });
    const fit = fitSprintModel(pts, 'blocks', { fatigue: false });
    expect(Math.abs(fit.params.vmax / truth.vmax - 1)).toBeLessThan(0.02);
    expect(Math.abs(fit.params.tau / truth.tau - 1)).toBeLessThan(0.02);
  });

  it('recovers a slower athlete with fatigue enabled on a long run (c ≥ 0)', () => {
    const truth = { vmax: 9.1, tau: 1.3, c: 0.06 };
    const rand = mulberry32(7);
    const pts = [];
    for (let t = 0.2; t <= 12; t += 1 / 15) pts.push({ t, d: modelD(truth, 'standing', t) + 0.08 * gaussian(rand) });
    const fit = fitSprintModel(pts, 'standing');
    expect(fit.usedFatigue).toBe(true);
    expect(Math.abs(fit.params.vmax / truth.vmax - 1)).toBeLessThan(0.02);
    expect(Math.abs(fit.params.tau / truth.tau - 1)).toBeLessThan(0.02);
    expect(fit.params.c).toBeGreaterThanOrEqual(0);
  });

  it('does not use the fatigue term on short runs', () => {
    const truth = { vmax: 10, tau: 1.2, c: 0 };
    const pts = [];
    for (let t = 0.1; t <= 4; t += 0.1) pts.push({ t, d: modelD(truth, 'blocks', t) });
    expect(fitSprintModel(pts, 'blocks').params.c).toBe(0);
  });
});

describe('target-time solver', () => {
  it('hits D at T to within 1 mm', () => {
    for (const [D, T, tau, c] of [
      [100, 10.95, 1.2, 0],
      [60, 7.1, 1.05, 0],
      [200, 22.5, 1.3, 0.04],
      [40, 5.3, 0.9, 0],
    ] as const) {
      const sol = solveTargetModel(D, T, 'blocks', tau, c);
      expect(Math.abs(modelD(sol.params, 'blocks', T) - D)).toBeLessThan(0.001);
      expect(Math.abs(modelTimeAtDistance(sol.params, 'blocks', D) - T)).toBeLessThan(1e-4);
    }
  });
  it('warns when the implied top speed is unrealistic', () => {
    const sol = solveTargetModel(100, 8.5, 'blocks');
    expect(sol.unrealistic).toBe(true);
    expect(sol.warning).toMatch(/faster than any recorded/);
    expect(solveTargetModel(100, 11.5, 'blocks').unrealistic).toBe(false);
  });
  it('flying target is constant velocity D / T', () => {
    const sol = solveTargetModel(30, 2.9, 'flying');
    expect(modelD(sol.params, 'flying', 2.9)).toBeCloseTo(30, 9);
  });
});

describe('PR time-scaling', () => {
  it('time-scaled PR curves hit the target time exactly', () => {
    const pr = curveFromModel({ vmax: 10.0, tau: 1.2, c: 0 }, 'blocks', modelTimeAtDistance({ vmax: 10.0, tau: 1.2, c: 0 }, 'blocks', 60));
    const tPR = timeAtDistance(pr, 60)!;
    const target = 7.05;
    const scaled = timeScaleCurve(pr, tPR, target);
    expect(timeAtDistance(scaled, 60)).toBeCloseTo(target, 9);
    // Same shape: the fraction of the race at each distance is preserved.
    expect(timeAtDistance(scaled, 30)! / target).toBeCloseTo(timeAtDistance(pr, 30)! / tPR, 9);
  });
  it('τ from history is the median, with a 1.2 s default', () => {
    expect(tauFromHistory([])).toBe(1.2);
    expect(tauFromHistory([1.0, 1.4, 1.1])).toBe(1.1);
  });
});
