import { describe, expect, it } from 'vitest';
import { firstMovement, type StillFrame } from '../../src/engine/firstMovement';
import { carriedOn } from '../../src/engine/measure';
import { gaussian, mulberry32 } from '../../src/engine/numeric';

const W = 160;
const H = 90;
const BOX = { x: 60, y: 30, w: 40, h: 40 };

/** A textured body on a textured track: grey noise, a slowly panning camera, and a body that leaves at frame `go`. */
function clip(o: { go: number | null; setAt?: number; flashAt?: number; noise?: number; pan?: number; n?: number }): StillFrame[] {
  const rnd = mulberry32(5);
  const tex = Array.from({ length: 400 * 200 }, () => 60 + 120 * rnd());
  const at = (x: number, y: number) => {
    const i = Math.floor(x);
    const j = Math.floor(y);
    const u = x - i;
    const v = y - j;
    const q = (a: number, b: number) => tex[(((b % 200) + 200) % 200) * 400 + (((a % 400) + 400) % 400)];
    return (q(i, j) * (1 - u) + q(i + 1, j) * u) * (1 - v) + (q(i, j + 1) * (1 - u) + q(i + 1, j + 1) * u) * v;
  };
  return Array.from({ length: o.n ?? 40 }, (_, f) => {
    const t = f / 30;
    const cam = (o.pan ?? 0) * f;
    const since = o.go === null ? 0 : Math.max(0, f - o.go + 1) / 30;
    const rise = o.setAt === undefined ? 0 : 5 * Math.min(1, Math.max(0, f - o.setAt + 1) / 6);
    const dx = 45 * since * since + 12 * since;
    const data = new Float32Array(W * H);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const bx = x + cam - dx;
        const by = y + rise + 8 * since;
        const body = Math.hypot((bx - 80) / 17, (by - 50) / 17) < 1;
        data[y * W + x] = (body ? 0.6 * at(bx / 3 + 200, by / 3) : 40 + 0.5 * at((x + cam) / 3, y / 3 + 90)) + (f === o.flashAt ? 25 : 0) + (o.noise ?? 2) * gaussian(rnd);
      }
    return { frame: 100 + f, t, gray: { width: W, height: H, data }, map: (x, y) => ({ x: x - cam, y }) };
  });
}

describe('first movement from the pictures', () => {
  it('finds the frame, also from a moving camera and with a rough box', () => {
    for (const [name, frames] of [['still camera', clip({ go: 20 })], ['panning', clip({ go: 20, pan: 0.7 })], ['noisy', clip({ go: 20, noise: 6 })]] as const)
      for (const box of [BOX, { x: 66, y: 26, w: 36, h: 46 }]) {
        const f = firstMovement(frames, box);
        expect(f, name).not.toBeNull();
        expect(Math.abs(f! - 120), `${name}: ${f}`).toBeLessThanOrEqual(1);
      }
  });

  it('takes the start, not the rise to the set position or a flash', () => {
    expect(Math.abs(firstMovement(clip({ go: 38, setAt: 10, n: 55 }), BOX)! - 138)).toBeLessThanOrEqual(1);
    expect(Math.abs(firstMovement(clip({ go: 25, flashAt: 12 }), BOX)! - 125)).toBeLessThanOrEqual(1);
  });

  it('says nothing when nobody moves or there is too little to see', () => {
    expect(firstMovement(clip({ go: null }), BOX)).toBeNull();
    expect(firstMovement(clip({ go: 2 }).slice(0, 5), BOX)).toBeNull();
    expect(firstMovement(clip({ go: 20 }), { x: 150, y: 80, w: 60, h: 60 })).toBeNull();
  });
});

describe('a runner lost just before the line', () => {
  const run = (until: number, v = 11, noise = 0.05) => {
    const rnd = mulberry32(3);
    return Array.from({ length: 20 }, (_, i) => until - 0.6 + i * 0.0316).map((t) => ({ t, d: 100 + v * (t - 0.02) + noise * gaussian(rnd) }));
  };
  it('is carried on at the speed they had', () => {
    for (const until of [-0.05, -0.15, -0.25]) {
      const c = carriedOn(run(until), 100)!;
      expect(c, `last seen ${until}`).not.toBeNull();
      expect(Math.abs(c.t - 0.02)).toBeLessThan(0.02);
      expect(c.unseenS).toBeCloseTo(0.02 - until, 1);
    }
  });
  it('but not for long, not far from the mark, and not once they are past the line', () => {
    expect(carriedOn(run(-0.45), 100)).toBeNull();
    expect(carriedOn(run(-0.1).map((p) => ({ ...p, t: p.t - 0.6 })), 100)).toBeNull();
    expect(carriedOn(run(0.2), 100)).toBeNull();
    expect(carriedOn(run(-0.1, 0.3), 100)).toBeNull();
    expect(carriedOn([], 100)).toBeNull();
  });
});
