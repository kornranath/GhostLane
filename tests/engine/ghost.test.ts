import { describe, expect, it } from 'vitest';
import { gapAt, ghostStateAt, ghostTimeAtDistance, type Ghost } from '../../src/engine/ghost';
import { curveFromModel, modelD, modelTimeAtDistance } from '../../src/engine/sprintModel';

const pr = { vmax: 10.0, tau: 1.2, c: 0 };
const T = modelTimeAtDistance(pr, 'blocks', 60);
const ghost: Ghost = {
  id: 'g',
  label: 'PR',
  color: '#00E5FF',
  curve: curveFromModel(pr, 'blocks', T),
  distanceM: 60,
  finishTimeS: T,
  startType: 'blocks',
  heightM: 1.8,
};

describe('ghost sampling and sync', () => {
  it('holds the set position before t = 0 for a block start', () => {
    expect(ghostStateAt(ghost, -0.5)).toMatchObject({ d: 0, phase: 'set', opacity: 1 });
  });
  it('a fly ghost approaches at its entry speed before t = 0', () => {
    const fly: Ghost = { ...ghost, startType: 'flying', curve: curveFromModel({ vmax: 10.5, tau: 0, c: 0, vEntry: 10.5 }, 'flying', 30 / 10.5), distanceM: 30, finishTimeS: 30 / 10.5 };
    const s = ghostStateAt(fly, -1);
    expect(s.phase).toBe('approach');
    expect(s.d).toBeCloseTo(-10.5, 6);
  });
  it('follows the curve while running', () => {
    expect(ghostStateAt(ghost, 3).d).toBeCloseTo(modelD(pr, 'blocks', 3), 3);
  });
  it('keeps running past the finish, slowing, then fades out after ~2 s', () => {
    const a = ghostStateAt(ghost, T + 0.5);
    const b = ghostStateAt(ghost, T + 1.5);
    expect(a.d).toBeGreaterThan(60);
    expect(b.d).toBeGreaterThan(a.d);
    expect(b.v).toBeLessThan(a.v);
    expect(a.opacity).toBe(1);
    expect(b.opacity).toBeGreaterThan(0);
    expect(b.opacity).toBeLessThan(1);
    expect(ghostStateAt(ghost, T + 2.5)).toMatchObject({ opacity: 0, phase: 'gone' });
  });
  it('time at distance inverts position, including the coast', () => {
    for (const t of [1, 4, T + 0.8]) expect(ghostTimeAtDistance(ghost, ghostStateAt(ghost, t).d)).toBeCloseTo(t, 3);
  });
});

describe('gaps', () => {
  it('distance gap = d_ghost − d_runner; time gap = t_runner(d) − t_ghost(d)', () => {
    const runner = { vmax: 10.3, tau: 1.15, c: 0 }; // faster than the PR
    const t = 5;
    const dRun = modelD(runner, 'blocks', t);
    const g = gapAt(ghost, t, dRun);
    expect(g.distanceM).toBeCloseTo(modelD(pr, 'blocks', t) - dRun, 3);
    expect(g.timeS!).toBeCloseTo(t - modelTimeAtDistance(pr, 'blocks', dRun), 3);
    expect(g.runnerAhead).toBe(true);
    expect(g.distanceM).toBeLessThan(0);
  });
  it('a slower runner is behind on both gaps', () => {
    const runner = { vmax: 9.6, tau: 1.25, c: 0 };
    const g = gapAt(ghost, 4, modelD(runner, 'blocks', 4));
    expect(g.runnerAhead).toBe(false);
    expect(g.distanceM).toBeGreaterThan(0);
    expect(g.timeS!).toBeGreaterThan(0);
  });
});
