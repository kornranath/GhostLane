import { describe, expect, it } from 'vitest';
import { followView } from '../../src/render/followView';

describe('followView', () => {
  const at = (v: { k: number; tx: number; ty: number }, x: number, y: number) => ({ x: v.tx + v.k * x, y: v.ty + v.k * y });

  it('zooms in on a runner and keeps them on the stage', () => {
    const v = followView([{ x: 640, y: 420, h: 100 }], 800, 700, 1280, 720)!;
    expect(v.k * 100).toBeCloseTo(0.32 * 700, 0);
    const p = at(v, 640, 370); // the middle of the body
    expect(p.x).toBeCloseTo(400, 0);
    expect(p.y).toBeCloseTo(350, 0);
  });

  it('keeps both the runner and a ghost well behind in view', () => {
    const who = [{ x: 300, y: 420, h: 40 }, { x: 900, y: 420, h: 40 }];
    const v = followView(who, 800, 700, 1280, 720)!;
    for (const p of who) {
      expect(at(v, p.x, p.y).x).toBeGreaterThan(0);
      expect(at(v, p.x, p.y).x).toBeLessThan(800);
    }
  });

  it('does not show past the edge of the picture', () => {
    const v = followView([{ x: 10, y: 420, h: 40 }], 800, 700, 1280, 720)!;
    expect(v.tx).toBe(0);
  });

  it('stops at eight times the size that fits', () => {
    expect(followView([{ x: 640, y: 420, h: 10 }], 800, 700, 1280, 720)!.k).toBeCloseTo(8 * 0.625);
  });

  it('shows the whole picture when there is nobody to follow', () => {
    expect(followView([], 800, 700, 1280, 720)).toBeNull();
  });
});
