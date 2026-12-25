// The camera path of a whole (drawn) clip on pictures that are not like the two clips it was tuned on.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPyramid, findCorners, findSites, settleMotion, type EgoMotion } from '../../src/engine/egoMotion';
import type { GrayImage } from '../../src/engine/motion';
import { backgroundWarp, measureCamera, type TrackingInput } from '../../src/engine/trackingPipeline';

/** Lets a test reject the corner match between two neighbouring frames, as happens in blur (counted from 1; 0 = none). */
const refuse = vi.hoisted(() => ({ pair: 0, seen: 0 }));
vi.mock('../../src/engine/egoMotion', async (original) => {
  const real = await original<typeof import('../../src/engine/egoMotion')>();
  return {
    ...real,
    estimateEgoMotion: (...args: Parameters<typeof real.estimateEgoMotion>) => {
      const e = real.estimateEgoMotion(...args);
      // Links over several frames are searched without a coarse radius.
      if (args[2]?.radiusPx === 0 || ++refuse.seen !== refuse.pair) return e;
      return { ...e, ok: false, matches: [] };
    },
  };
});
afterEach(() => {
  refuse.pair = 0;
  refuse.seen = 0;
});

const W = 640;
const H = 360;
/** Slope of the lane lines on the picture. */
const LANE = 0.25;

/** A track through a long lens: thin slanted lane lines everywhere, now and then a board or a mark that shows the turn along them. */
function ground(x: number, y: number): number {
  let v = 70;
  const q = (y - LANE * x) / 26;
  if (Math.abs(q - Math.round(q)) * 26 < 0.9) v = 190;
  const k = Math.floor(x / 95);
  const u = x - 95 * k;
  const top = LANE * x + 40 + 71 * (((k % 4) + 4) % 4);
  if (u < 46 && y > top && y < top + 17) v = 120 + 45 * Math.sin(u / 3.5 + k) + 25 * Math.cos(y / 2.5);
  return v;
}

/** Spectators, trees, buildings: detail of several sizes everywhere. */
function crowd(x: number, y: number): number {
  let v = 110;
  for (const [cell, amp] of [[34, 60], [11, 80]]) {
    const i = Math.floor(x / cell);
    const j = Math.floor(y / cell);
    const at = (p: number, q: number) => {
      const h = Math.sin(p * 127.1 + q * 311.7 + cell) * 43758.5453;
      return h - Math.floor(h) - 0.5;
    };
    const u = x / cell - i;
    const w = y / cell - j;
    v += amp * ((1 - w) * ((1 - u) * at(i, j) + u * at(i + 1, j)) + w * ((1 - u) * at(i, j + 1) + u * at(i + 1, j + 1)));
  }
  return v;
}

interface Look {
  scene?: (x: number, y: number) => number;
  /** Picture content moved by (x, y) since the first frame. */
  x: number;
  y: number;
  /** Brightness of the scene; the graphics keep theirs. */
  light?: number;
  graphics?: boolean;
}

function shot({ x: dx, y: dy, light = 1, graphics = false, scene = ground }: Look): GrayImage {
  const data = new Float32Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let sum = 0;
      for (const j of [-0.25, 0.25]) for (const i of [-0.25, 0.25]) sum += scene(x + i - dx, y + j - dy);
      data[y * W + x] = Math.round((sum / 4) * light);
    }
  const box = (x0: number, y0: number, w: number, h: number) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) data[y * W + x] = ((x >> 3) + (y >> 3)) % 2 ? 235 : 30;
  };
  if (graphics) {
    box(120, 290, 200, 36);
    box(420, 296, 88, 30);
    box(40, 24, 110, 24);
  }
  return { width: W, height: H, data };
}

/** Largest error of the path between neighbouring frames in the middle of the picture, pixels. */
async function worstStep(looks: Look[], pts: number[], missing: number[] = []): Promise<number> {
  const input: TrackingInput = {
    pts,
    slowMo: 1,
    startFrame: 0,
    finishFrame: pts.length - 1,
    anchorFrames: [],
    seed: { frame: 0, x: 0, y: 0 },
    provider: { detections: async () => [], gray: async (f) => shot(looks[f]), unavailable: (f) => missing.includes(f) },
    fFull: 3000,
    widthFull: W,
    heightFull: H,
    grayDownscale: 1,
    cameraKind: 'pan',
    startType: 'blocks',
  };
  const path = await measureCamera(input, pts.map((_, i) => i), () => undefined);
  expect(path.status).toBe('pan');
  const seen = pts.map((_, i) => i).filter((i) => !missing.includes(i));
  let worst = 0;
  for (let n = 1; n < seen.length; n++) {
    const [a, b] = [seen[n - 1], seen[n]];
    const p = backgroundWarp(path.poses, path.k1, W / 2, H / 2, pts[a], pts[b]).map(W / 2, H / 2);
    worst = Math.max(worst, Math.hypot(p.x - W / 2 - (looks[b].x - looks[a].x), p.y - H / 2 - (looks[b].y - looks[a].y)));
  }
  return worst;
}
const pan = (n: number, speed: number): Look[] => Array.from({ length: n }, (_, i) => ({ x: -speed * i, y: -0.2 * speed * i }));
const times = (n: number) => Array.from({ length: n }, (_, i) => i / 25);

describe('camera path of a clip', () => {
  it('follows a dim scene under bright on-screen graphics that stand still', async () => {
    const looks = pan(16, 12.3).map((q) => ({ ...q, scene: crowd, light: 0.4, graphics: true }));
    expect(await worstStep(looks, times(16))).toBeLessThan(0.3);
  }, 60_000);

  it('carries on across a frame that is missing in a fast pan', async () => {
    expect(await worstStep(pan(16, 29.4).map((q) => ({ ...q, scene: crowd })), times(16), [9])).toBeLessThan(0.3);
  }, 60_000);

  // On the broadcast clip the corners of one blurred pair were rejected or not depending on a grey level of noise. The
  // pair was then left out of the solve, which put a zoom of 2 % and a slip of 2 px there.
  it('still measures a pair of frames whose corners were rejected', async () => {
    refuse.pair = 14;
    // The last pair, so that no link over several frames stands in for it.
    const jerk = pan(15, 12.3).map((q, i) => ({ ...q, scene: crowd, x: q.x + (i >= 14 ? 4 : 0), y: q.y + (i >= 14 ? 3 : 0) }));
    expect(await worstStep(jerk, times(15))).toBeLessThan(0.3);
    expect(refuse.seen).toBeGreaterThanOrEqual(14);
  }, 60_000);
});

describe('settleMotion', () => {
  const a = buildPyramid(shot({ x: 0, y: 0 }));
  const move = { x: -14.4, y: -3.1 };
  const b = buildPyramid(shot(move));
  const corners = findCorners(a.levels[0]);
  const sites = findSites(a.levels[0], corners);
  const shifted = (tx: number, ty: number) => ({ a: 1, b: 0, tx, ty });
  /** A first look in which every corner agrees on a motion, right or wrong. */
  const look = (tx: number, ty: number): EgoMotion => ({
    ok: true,
    sim: shifted(tx, ty),
    matches: corners.map((p) => ({ x1: p.x, y1: p.y, x2: p.x + tx, y2: p.y + ty })),
    inlierRatio: 1,
    tracked: corners.length,
    residualPx: 0.1,
    explained: 0.5,
  });
  const typicalMove = (m: { x1: number; x2: number }[]) => m.map((p) => p.x2 - p.x1).sort((p, q) => p - q)[m.length >> 1];

  it('hands on matches that fit the refined motion when the first look had slid along the lane lines', () => {
    const slid = look(move.x + 3.5, move.y + 3.5 * LANE);
    const m = settleMotion(a, b, sites, slid, [], true, 1.2);
    expect(Math.hypot(m.sim.tx - move.x, m.sim.ty - move.y)).toBeLessThan(0.2);
    expect(Math.abs(typicalMove(m.matches) - move.x)).toBeLessThan(0.3);
  });

  it('keeps the tracked corners when they were right', () => {
    const right = look(move.x, move.y);
    expect(settleMotion(a, b, sites, right, [], true, 1.2).matches).toEqual(right.matches);
  });

  it('lets the camera carry on when the first look settled on something that stands still', () => {
    const still = look(0, 0);
    expect(Math.abs(settleMotion(a, b, sites, still, [], true, 1.2).sim.tx - move.x)).toBeGreaterThan(5); // the trap is real
    const before = shifted(move.x + 2, move.y - 1);
    expect(settleMotion(a, b, sites, still, [before], true, 1.2, before).sim.tx).toBeCloseTo(move.x, 0);
  });

  it('measures the motion from the expected one when no corners agreed', () => {
    const m = settleMotion(a, b, sites, null, [shifted(move.x - 3, move.y + 1)], true, 1.2);
    expect(Math.hypot(m.sim.tx - move.x, m.sim.ty - move.y)).toBeLessThan(0.2);
    expect(m.fine.length).toBeGreaterThan(50);
  });
});
