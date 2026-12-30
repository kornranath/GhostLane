import { describe, expect, it } from 'vitest';
import { startMarkEarly } from '../../src/engine/measure';
import { modelD } from '../../src/engine/sprintModel';

/** What tracking sees when the start is marked `early` seconds before the runner moves. */
function seen(vmax: number, tau: number, early: number, o: { waitsAt?: number; noise?: number; from?: number } = {}) {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  const out: { t: number; d: number }[] = [];
  for (let t = o.from ?? -0.5; t < 6; t += 1 / 30) {
    const d = (o.waitsAt ?? -0.2) + modelD({ vmax, tau, c: 0 }, 'blocks', Math.max(0, t - early));
    out.push({ t, d: d + (o.noise ?? 0) * rand() });
  }
  return out;
}

describe('start marked before the runner moves', () => {
  const runners: [string, number, number][] = [['world class', 12, 1.3], ['club', 9, 1.2], ['child', 5, 1]];

  it.each(runners)('stays quiet for a right or slightly early mark: %s', (_, vmax, tau) => {
    for (const early of [-0.2, 0, 0.1, 0.2]) expect(startMarkEarly(seen(vmax, tau, early, { noise: 0.2 })), `${early} s early`).toBeNull();
  });

  it.each(runners)('says how early a wrong mark is: %s', (_, vmax, tau) => {
    for (const early of [0.7, 1.2, 2]) {
      const s = startMarkEarly(seen(vmax, tau, early, { noise: 0.2 }));
      expect(s, `${early} s early`).not.toBeNull();
      expect(Math.abs(s! - early)).toBeLessThan(0.3);
    }
  });

  it('is not misled by a crouched runner placed too far down the track', () => {
    // Real clip: waiting in the blocks was measured at 1.4 m.
    expect(startMarkEarly(seen(11, 1.3, 1.2, { waitsAt: 1.4 }))).toBeGreaterThan(0.9);
    expect(startMarkEarly(seen(11, 1.3, 0, { waitsAt: 1.4 }))).toBeNull();
  });

  it('works when the runner is not seen in the blocks, and ignores a single bad box', () => {
    expect(startMarkEarly(seen(11, 1.3, 1.2, { from: 1.4 }))).toBeGreaterThan(0.9);
    const bad = seen(11, 1.3, 1.2);
    bad[bad.findIndex((p) => p.t > 0.5)].d = 11;
    expect(startMarkEarly(bad)).toBeGreaterThan(0.9);
  });

  it('says nothing when too little was tracked', () => {
    expect(startMarkEarly([])).toBeNull();
    expect(startMarkEarly(seen(11, 1.3, 1.2).filter((p) => p.t < 2))).toBeNull();
  });
});
