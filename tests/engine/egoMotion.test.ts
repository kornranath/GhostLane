import { describe, expect, it } from 'vitest';
import { apply, expSO3, type Mat3 } from '../../src/engine/cameraPath';
import { applySimilarity, bootstrapMotion, buildPyramid, estimateEgoMotion, findCorners, findSites, IDENTITY, OverlayMask, refineMatches, trackPoint, type Pyramid, type Similarity } from '../../src/engine/egoMotion';
import type { GrayImage } from '../../src/engine/motion';

// A textured world seen by a turning, zooming camera, with optional runners and score graphics drawn on top.
const W = 640;
const H = 360;
const F0 = 900;

function rng(seed: number) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

/** Smooth random texture, tiled. */
function texture(size: number, seed: number): Float32Array {
  const r = rng(seed);
  const out = new Float32Array(size * size).fill(120);
  for (const [cell, amp] of [[32, 50], [12, 80], [6, 110]] as const) {
    const n = Math.ceil(size / cell);
    const g = Array.from({ length: n * n }, () => (r() - 0.5) * amp);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = (x / size) * n;
        const v = (y / size) * n;
        const i = Math.floor(u);
        const j = Math.floor(v);
        const a = u - i;
        const b = v - j;
        const at = (p: number, q: number) => g[(q % n) * n + (p % n)];
        out[y * size + x] += (1 - b) * ((1 - a) * at(i, j) + a * at(i + 1, j)) + b * ((1 - a) * at(i, j + 1) + a * at(i + 1, j + 1));
      }
    }
  }
  return out;
}
const SIZE = 768;
const WORLD = texture(SIZE, 7);
const KIT = texture(SIZE, 99);
const lookup = (t: Float32Array, u: number, v: number) => {
  const x = ((u % SIZE) + SIZE) % SIZE;
  const y = ((v % SIZE) + SIZE) % SIZE;
  const i = Math.floor(x);
  const j = Math.floor(y);
  const a = x - i;
  const b = y - j;
  const i1 = (i + 1) % SIZE;
  const j1 = (j + 1) % SIZE;
  return (1 - b) * ((1 - a) * t[j * SIZE + i] + a * t[j * SIZE + i1]) + b * ((1 - a) * t[j1 * SIZE + i] + a * t[j1 * SIZE + i1]);
};

interface Cam {
  yaw: number;
  pitch?: number;
  roll?: number;
  f?: number;
}
/** Camera → world rotation. */
const worldFrom = (c: Cam): Mat3 => {
  const [a, b, r] = [expSO3([0, c.yaw, 0]), expSO3([c.pitch ?? 0, 0, 0]), expSO3([0, 0, c.roll ?? 0])];
  const m = (p: Mat3, q: Mat3) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => p[3 * i] * q[j] + p[3 * i + 1] * q[3 + j] + p[3 * i + 2] * q[6 + j])) as Mat3;
  return m(a, m(b, r));
};

interface Extra {
  /** Runners: screen x of the group and stride phase. */
  runners?: { x: number; phase: number; count?: number };
  graphics?: boolean;
}
function render(c: Cam, extra: Extra = {}): GrayImage {
  const R = worldFrom(c);
  const f = c.f ?? F0;
  const data = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = apply(R, [(x - W / 2) / f, (y - H / 2) / f, 1]);
      data[y * W + x] = lookup(WORLD, F0 * Math.atan2(d[0], d[2]), (F0 * d[1]) / Math.hypot(d[0], d[2]));
    }
  }
  const box = (x0: number, y0: number, w: number, h: number, v: (x: number, y: number) => number) => {
    for (let y = Math.max(0, Math.round(y0)); y < Math.min(H, y0 + h); y++) for (let x = Math.max(0, Math.round(x0)); x < Math.min(W, x0 + w); x++) data[y * W + x] = v(x, y);
  };
  if (extra.runners) {
    const { x: gx, phase, count = 8 } = extra.runners;
    for (let k = 0; k < count; k++) {
      const x0 = gx + k * 52;
      const y0 = 110 + ((k * 37) % 60);
      const kit = (x: number, y: number) => lookup(KIT, x - x0 + 90 * k, y - y0);
      box(x0, y0, 30, 50, kit);
      for (const leg of [0, Math.PI]) box(x0 + 9 + 14 * Math.sin(phase + k + leg), y0 + 50, 11, 44, kit);
    }
  }
  if (extra.graphics) {
    box(120, 290, 200, 36, (x, y) => ((x >> 3) + (y >> 3)) % 2 ? 235 : 30);
    box(40, 24, 110, 24, (x, y) => ((x >> 2) + (y >> 3)) % 2 ? 240 : 90);
  }
  return { width: W, height: H, data };
}

/** Where a pixel of camera a appears in camera b. */
function project(a: Cam, b: Cam, x: number, y: number) {
  const d = apply(worldFrom(a), [(x - W / 2) / (a.f ?? F0), (y - H / 2) / (a.f ?? F0), 1]);
  const R = worldFrom(b);
  const q = [0, 1, 2].map((i) => R[i] * d[0] + R[3 + i] * d[1] + R[6 + i] * d[2]);
  return { x: W / 2 + ((b.f ?? F0) * q[0]) / q[2], y: H / 2 + ((b.f ?? F0) * q[1]) / q[2] };
}
const centreError = (s: Similarity, a: Cam, b: Cam) => {
  const p = applySimilarity(s, W / 2, H / 2, W / 2, H / 2);
  const q = project(a, b, W / 2, H / 2);
  return Math.hypot(p.x - q.x, p.y - q.y);
};
const pyr = (c: Cam, e?: Extra): Pyramid => buildPyramid(render(c, e));
const PAN = 20 / F0; // 20 px per frame

describe('camera motion between two frames', () => {
  it('recovers pan + tilt + roll + zoom to a fraction of a pixel', () => {
    const a: Cam = { yaw: 0.2, pitch: 0.03, roll: 0.01 };
    const b: Cam = { yaw: 0.2 + 0.021, pitch: 0.03 - 0.006, roll: 0.018, f: F0 * 1.02 };
    const e = estimateEgoMotion(pyr(a), pyr(b));
    expect(e.ok).toBe(true);
    expect(e.matches.length).toBeGreaterThan(150);
    const err = e.matches.map((m) => {
      const q = project(a, b, m.x1, m.y1);
      return Math.hypot(q.x - m.x2, q.y - m.y2);
    });
    err.sort((p, q) => p - q);
    expect(err[err.length >> 1]).toBeLessThan(0.1);
    expect(err[Math.floor(0.95 * err.length)]).toBeLessThan(0.3);
    // The similarity cannot follow the perspective stretch exactly; it only selects points and predicts.
    expect(centreError(e.sim, a, b)).toBeLessThan(1);
    expect(Math.hypot(e.sim.a, e.sim.b)).toBeCloseTo(1.02, 2);
  });

  it('keeps matches at the picture edges on a wide phone lens in a fast pan', () => {
    const f = W / 2 / Math.tan((67 * Math.PI) / 360);
    const a: Cam = { yaw: 0, f };
    const b: Cam = { yaw: 24 / f, f };
    const e = estimateEgoMotion(pyr(a), pyr(b), { tolPx: 1.2 });
    expect(e.ok).toBe(true);
    const edge = e.matches.filter((m) => Math.abs(m.x1 - W / 2) > 0.36 * W);
    expect(edge.length).toBeGreaterThan(25);
    for (const m of e.matches) {
      const q = project(a, b, m.x1, m.y1);
      expect(Math.hypot(q.x - m.x2, q.y - m.y2)).toBeLessThan(1.5);
    }
  });

  it('tracks a single point to sub-pixel accuracy from a guess several pixels off', () => {
    const a: Cam = { yaw: 0 };
    const b: Cam = { yaw: 0.0123 };
    const [A, B] = [pyr(a), pyr(b)];
    const c = findCorners(A.levels[0]).find((p) => Math.abs(p.x - 330) < 40 && Math.abs(p.y - 180) < 40)!;
    const q = project(a, b, c.x, c.y);
    const t = trackPoint(A, B, c.x, c.y, q.x + 6, q.y - 5)!;
    expect(Math.hypot(t.x - q.x, t.y - q.y)).toBeLessThan(0.1);
  });

  it('spreads corners over the whole frame and keeps them apart', () => {
    const c = findCorners(render({ yaw: 1 }), 16, 9, 2);
    expect(c.length).toBeGreaterThan(180); // 144 cells × 2, minus the border
    expect(new Set(c.map((p) => Math.floor(p.x / 160) + 4 * Math.floor(p.y / 120))).size).toBe(12);
    for (const p of c) expect(c.filter((q) => q !== p && Math.floor(q.x / 40) === Math.floor(p.x / 40) && Math.floor(q.y / 40) === Math.floor(p.y / 40)).every((q) => Math.hypot(p.x - q.x, p.y - q.y) >= 6)).toBe(true);
  });
});

describe('a pan that follows the runners', () => {
  // Runners drift slowly on screen and graphics never move, while the background streams past.
  const frame = (i: number) => pyr({ yaw: i * PAN, pitch: 0.002 * i }, { runners: { x: 110 + 2 * i, phase: 0.7 * i }, graphics: true });
  const cam = (i: number): Cam => ({ yaw: i * PAN, pitch: 0.002 * i });

  it('follows the background, not the runners or the score graphics, from a cold start', () => {
    const p = Array.from({ length: 9 }, (_, i) => frame(i));
    let step = bootstrapMotion(p.slice(0, 6));
    expect(centreError(step, cam(2), cam(3))).toBeLessThan(1);
    const mask = new OverlayMask();
    for (let i = 0; i + 1 < p.length; i++) {
      const changed = mask.update(p[i].levels[0], p[i + 1].levels[0]);
      expect(changed).toBeGreaterThan(0.35);
      const corners = findCorners(p[i].levels[0]).filter((c) => !mask.has(c.x, c.y));
      const e = estimateEgoMotion(p[i], p[i + 1], { predicted: step, corners, moving: true, priorSigmaPx: 8, tolPx: 1.2, radiusPx: 24 });
      expect(e.ok).toBe(true);
      expect(centreError(e.sim, cam(i), cam(i + 1))).toBeLessThan(1);
      // The matches handed to the camera solve are background points, to sub-pixel accuracy.
      const err = e.matches.map((m) => {
        const q = project(cam(i), cam(i + 1), m.x1, m.y1);
        return Math.hypot(q.x - m.x2, q.y - m.y2);
      }).sort((a, b) => a - b);
      expect(err[err.length >> 1]).toBeLessThan(0.1);
      expect(err[Math.floor(0.95 * err.length)]).toBeLessThan(0.5);
      step = e.sim;
    }
    // The graphics are learnt; open background is not masked.
    expect(mask.has(220, 308)).toBe(true);
    expect(mask.has(90, 36)).toBe(true);
    expect(mask.has(560, 60)).toBe(false);
    expect(mask.coverage()).toBeLessThan(0.2);
  });

  it('copes with repeated frames (25 fps footage in a 30 fps file)', () => {
    const real = [0, 1, 2, 2, 3, 4];
    const p = real.map(frame);
    const mask = new OverlayMask();
    const changed = p.slice(1).map((q, i) => mask.update(p[i].levels[0], q.levels[0]));
    changed.forEach((c, i) => (real[i] === real[i + 1] ? expect(c).toBeLessThan(0.01) : expect(c).toBeGreaterThan(0.35)));
    expect(centreError(bootstrapMotion(p), cam(1), cam(2))).toBeLessThan(1);
    const same = estimateEgoMotion(p[2], p[3], { predicted: IDENTITY, radiusPx: 0 });
    expect(same.ok).toBe(true);
    expect(Math.hypot(same.sim.tx, same.sim.ty)).toBeLessThan(0.01);
  });
});

describe('a still camera', () => {
  it('stays still while runners cross, and never masks anything', () => {
    const p = Array.from({ length: 7 }, (_, i) => pyr({ yaw: 0.4 }, { runners: { x: 40 + 14 * i, phase: 0.7 * i } }));
    expect(bootstrapMotion(p)).toEqual(IDENTITY);
    const mask = new OverlayMask();
    let step = IDENTITY;
    for (let i = 0; i + 1 < p.length; i++) {
      const changed = mask.update(p[i].levels[0], p[i + 1].levels[0]);
      expect(changed).toBeLessThan(0.35);
      const e = estimateEgoMotion(p[i], p[i + 1], { predicted: step, moving: false, priorSigmaPx: 8, tolPx: 1.2, radiusPx: 24 });
      expect(e.ok).toBe(true);
      expect(Math.hypot(e.sim.tx, e.sim.ty)).toBeLessThan(0.02);
      expect(Math.hypot(e.sim.a - 1, e.sim.b)).toBeLessThan(1e-4);
      step = e.sim;
    }
    expect(mask.coverage()).toBe(0);
  });
});

describe('refineMatches', () => {
  // A long lens on a track: thin slanted lane lines everywhere, and only three soft boards that show the turn along them.
  const scene = (x: number, y: number) => {
    let v = 70;
    const q = (y - 0.25 * x) / 26;
    if (Math.abs(q - Math.round(q)) * 26 < 0.8 && y - 0.25 * x > -40) v = 200;
    for (const [bx, by] of [[90, 40], [330, 60], [560, 90]]) {
      const inside = (x < bx ? 0 : 1) * (x > bx + 44 ? 0 : 1) * (y < by ? 0 : 1) * (y > by + 16 ? 0 : 1);
      if (inside) v = 130 + 40 * Math.sin((x - bx) / 3.5);
    }
    return v;
  };
  /** Rendered at twice the size and averaged down, as the app does; the content is moved by (dx, dy) and zoomed by z. */
  const shot = (dx: number, dy: number, z: number): GrayImage => {
    const data = new Float32Array(W * H);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        let sum = 0;
        for (const j of [-0.25, 0.25]) for (const i of [-0.25, 0.25]) sum += scene((x + i - W / 2 - dx) / z + W / 2, (y + j - H / 2 - dy) / z + H / 2);
        data[y * W + x] = sum / 4;
      }
    return { width: W, height: H, data };
  };

  it('finds the turn along the lane lines from a start that slid along them', () => {
    const a = buildPyramid(shot(0, 0, 1));
    for (const [dx, dy, z] of [[-14.3, -3.4, 0.995], [-17.6, -4.1, 0.99], [-20.45, -4.7, 1.004]]) {
      const b = buildPyramid(shot(dx, dy, z));
      const move = (x: number, y: number, slide: number) => ({ x: W / 2 + z * (x - W / 2) + dx + slide, y: H / 2 + z * (y - H / 2) + dy + 0.25 * slide });
      const start = findCorners(a.levels[0]).map((p) => {
        const q = move(p.x, p.y, 2.5);
        return { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
      });
      const m = refineMatches(a, b, findSites(a.levels[0], findCorners(a.levels[0])), start);
      expect(m.length).toBeGreaterThan(100);
      // Weighted error along x of everything that claims to know it.
      let e = 0;
      let w = 0;
      for (const p of m) {
        const [xx, xy, yy] = p.info!;
        const own = xx - (xy * xy) / yy; // precision along x when y is free: next to nothing on a lane line
        e += own * (p.x2 - move(p.x1, p.y1, 0).x);
        w += own;
      }
      expect(Math.abs(e / w)).toBeLessThan(0.1);
    }
  });
});
