import { describe, expect, it } from 'vitest';
import { compareSplits, gapAlong, gunTime, racePhases, stepsFromContacts, stepsFromCount } from '../../src/engine/compare';
import { curveFromModel, modelTimeAtDistance } from '../../src/engine/sprintModel';
import { timeAtDistance } from '../../src/engine/kinematics';

const run = (vmax: number, tau: number, c = 0.02) => curveFromModel({ vmax, tau, c }, 'blocks', modelTimeAtDistance({ vmax, tau, c }, 'blocks', 100));

describe('comparing two runs', () => {
  const fast = run(11.5, 1.3);
  const quickStart = run(11, 1.0);

  it('says where time was won and lost, and the changes add up to the final gap', () => {
    const s = compareSplits(fast, quickStart, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(s).toHaveLength(10);
    expect(s[0].gapS).toBeGreaterThan(0); // slower away
    expect(s[9].changeS).toBeLessThan(0); // faster at the end
    expect(s.reduce((a, x) => a + x.changeS, 0)).toBeCloseTo(s[9].gapS, 9);
    expect(s[4].timeS - s[4].otherS).toBeCloseTo(s[4].gapS, 9);
  });

  it('is zero all along against itself', () => {
    const g = gapAlong(fast, fast, 100, 5);
    expect(g).toHaveLength(21);
    for (const p of g) expect(p.gapS).toBeCloseTo(0, 9);
    expect(gapAlong(fast, quickStart, 100).at(-1)!.gapS).toBeCloseTo(timeAtDistance(fast, 100)! - timeAtDistance(quickStart, 100)!, 9);
  });

  it('finds the phases of a race', () => {
    const p = racePhases(fast, 100)!;
    expect(p.to30S).toBeCloseTo(timeAtDistance(fast, 30)!, 9);
    expect(p.nearPeakFromM).toBeLessThan(p.peakAtM);
    expect(p.nearPeakToM).toBeGreaterThan(p.peakAtM);
    expect(p.fadeShare).toBeGreaterThan(0);
    expect(p.fadeShare).toBeLessThan(0.2);
    expect(racePhases(run(8, 1), 20)!.to30S).toBeNull();
    expect(racePhases([], 100)).toBeNull();
  });
});

describe('gun time', () => {
  it('adds the reaction time, and says when it was assumed', () => {
    const known = gunTime(9.434, 0.057, 0.146);
    expect(known.timeS).toBeCloseTo(9.58, 6);
    expect(known).toMatchObject({ assumed: false, uncertaintyS: 0.057 });
    const guess = gunTime(9.434, 0.057);
    expect(guess.assumed).toBe(true);
    expect(guess.uncertaintyS).toBeGreaterThan(0.057);
    expect(Math.abs(guess.timeS - 9.58)).toBeLessThan(guess.uncertaintyS);
  });
});

describe('steps', () => {
  it('from a count over the whole distance', () => {
    const s = stepsFromCount(41, 100, 9.43, 1.95)!;
    expect(s.lengthM).toBeCloseTo(2.439, 3);
    expect(s.ratePerS).toBeCloseTo(4.348, 3);
    expect(s.lengthPerHeight).toBeCloseTo(1.251, 3);
    expect(stepsFromCount(0, 100, 10, 1.8)).toBeNull();
  });

  it('from marked ground contacts, in any order and without the ones outside the race', () => {
    const curve = Array.from({ length: 1001 }, (_, i) => ({ t: i / 100, d: i / 10, v: 10 }));
    const s = stepsFromContacts([5.5, 5, 5.25, 5.75, 6, -0.3, 40, 5.25], curve, 1.8)!;
    expect(s.steps).toBe(4);
    expect(s.ratePerS).toBeCloseTo(4, 6);
    expect(s.lengthM).toBeCloseTo(2.5, 6);
    expect([s.fromM, s.toM]).toEqual([50, 60]);
    expect(stepsFromContacts([5, 5.25], curve, 1.8)).toBeNull();
  });
});
