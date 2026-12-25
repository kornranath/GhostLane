import { describe, expect, it } from 'vitest';
import { findStripes } from '../../src/engine/laneLines';
import { mulberry32 } from '../../src/engine/numeric';

const W = 320;
const H = 180;

/** Grey track with soft bright lines (distance to the line in pixels → brightness) and a little noise. */
function picture(lines: { x: number; y: number; a: number; half: number }[]) {
  const rnd = mulberry32(3);
  const data = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = 90 + 4 * (rnd() - 0.5);
      for (const l of lines) {
        const d = Math.abs(-Math.sin(l.a) * (x - l.x) + Math.cos(l.a) * (y - l.y));
        v += 70 * Math.max(0, Math.min(1, l.half + 0.5 - d));
      }
      data[y * W + x] = Math.min(255, v);
    }
  }
  return { data, width: W, height: H };
}

describe('findStripes', () => {
  it.each([0, 0.3, -0.6, 1.2, -1.4])('finds a painted line at %f rad, to a fraction of a pixel', (a) => {
    const line = { x: 160, y: 90, a, half: 0.7 };
    const found = findStripes(picture([line]), 2);
    expect(found.length).toBeGreaterThan(8);
    for (const p of found) {
      // Full-resolution pixels: the middle of small pixel i is at 2i + 0.5.
      const [dx, dy] = [(p.x - 0.5) / 2 - line.x, (p.y - 0.5) / 2 - line.y];
      expect(Math.abs(-Math.sin(a) * dx + Math.cos(a) * dy)).toBeLessThan(0.35);
      expect(Math.abs(Math.sin(p.a - a))).toBeLessThan(0.08);
    }
  });

  it('ignores wide bands and plain ground', () => {
    expect(findStripes(picture([{ x: 160, y: 90, a: 0.2, half: 9 }]), 2)).toHaveLength(0);
    expect(findStripes(picture([]), 2)).toHaveLength(0);
  });
});
