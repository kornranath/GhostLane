import { describe, expect, it } from 'vitest';
import { laneMarkAt, type GroundCamera } from '../../src/render/groundGhost';

describe('ghost upright', () => {
  // A view in which uprights lean: higher points appear further right. The painted lane lies 0.1 m to one side.
  const camera: GroundCamera = {
    project: (s, y, z) => ({ x: 100 + 10 * s + 20 * y + 8 * z, y: 500 - 30 * y - 100 * z }),
    groundAt: () => null,
    lane: { middleAt: () => 0.1, widthAt: () => 1.22 },
  };

  it('runs through every point above the measuring line at its distance', () => {
    const m = laneMarkAt(camera, 20, 0)!;
    for (const z of [0.6, 1, 1.3]) {
      const torso = camera.project(20, 0, z, 0)!;
      expect(m.base.x + m.lean! * (m.base.y - torso.y)).toBeCloseTo(torso.x, 9);
    }
  });

  it('keeps the line across the lane where the lane is', () => {
    const m = laneMarkAt(camera, 20, 0)!;
    expect((m.near.y + m.far.y) / 2).toBeCloseTo(camera.project(20, 0.1, 0, 0)!.y, 9);
  });
});
