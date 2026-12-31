import { describe, expect, it } from 'vitest';
import { secondLook, type SecondLookInput } from '../../src/engine/secondLook';
import type { Detection, TrackPoint } from '../../src/engine/tracker';

// A runner 100 px tall moving 10 px a frame at 30 fps, not found in frame 2.
const pts = [0, 1 / 30, 2 / 30, 3 / 30, 4 / 30];
const at = (frame: number, x: number): TrackPoint => ({ frame, t: pts[frame], box: { x: x - 20, y: 100, w: 40, h: 100 }, torso: { x, y: 136 }, footY: 200, source: 'detect', cost: 0 });
const points = [at(1, 110), at(3, 130)];
const det = (x: number, torso: boolean, h = 100): Detection => ({ box: { x: x - 20, y: 100, w: 40, h }, score: 1, ...(torso ? { torso: { x, y: 137 } } : {}) });
const look = (dets: Detection[], pack: TrackPoint[][] = [points], slowMo = 1) => {
  const input: SecondLookInput = { points, pack, frames: [0, 1, 2, 3, 4], race: [0, 1, 2, 3, 4], pts, slowMo, warp: () => (p) => p, detections: async () => dets };
  return secondLook(input);
};

describe('second look', () => {
  it('fills only the hole, with the reading where the runner must be', async () => {
    const found = await look([det(175, true), det(121, true)]);
    expect(found.map((p) => [p.frame, p.torso.x, p.boxOnly])).toEqual([[2, 121, undefined]]);
  });

  it('places the torso in a box without body points as the neighbours have it, and marks it', async () => {
    const [p] = await look([det(122, false)]);
    expect(p.torso).toEqual({ x: 122, y: 136 });
    expect(p.boxOnly).toBe(true);
  });

  it('carries on past the last reading, with body points only', async () => {
    const after = async (torso: boolean) => (await look([det(140, torso)], [points], 0.5)).filter((p) => p.frame === 4).map((p) => p.torso.x);
    expect(await after(true)).toEqual([140]);
    expect(await after(false)).toEqual([]);
  });

  it('tries more window sizes only while too little of the race is read', async () => {
    const sizes = async (race: number[]) => {
      const seen: number[] = [];
      await secondLook({ points, pack: [points], frames: [2], race, pts, slowMo: 1, warp: () => (p) => p, detections: async (_, w) => (seen.push(Math.round(w.w / 40)), []) });
      return seen.length;
    };
    expect(await sizes([1, 2, 3])).toBe(6);
    expect(await sizes(Array.from({ length: 20 }, () => 1))).toBe(3);
  });

  it('leaves the hole when nobody fits, or the reading is a neighbour’s', async () => {
    expect(await look([det(150, true), det(120, false, 40)])).toEqual([]);
    expect(await look([det(128, true)], [points, [at(2, 129)]])).toEqual([]);
  });
});
