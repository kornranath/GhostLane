// Pure parts of the panning-clip workflow: two-ended lines, the ghost through a moving camera, honest gaps,
// and the tracking cache version check.
import { describe, expect, it } from 'vitest';
import { laneMarkAt, placeGhost, type GroundCamera, type Rect } from '../../src/render/groundGhost';
import { trackGaps } from '../../src/render/trackOverlay';
import { hasFar, lineShownOn, lineState, measurementLines, nextStep, placeLineTap, projectLines, type Placing } from '../../src/state/lines';
import { isCurrentTrack, trackFitsClip } from '../../src/storage/trackCache';
import { regridDraft } from '../../src/state/regrid';
import type { TrackingData } from '../../src/engine/trackingPipeline';
import { TRACKING_VERSION } from '../../src/engine/trackingPipeline';
import type { TrackPoint } from '../../src/engine/tracker';
import type { CalibrationLine, ClipSetup, RunnerDraft } from '../../src/types';

/** Camera 30 m from the lane, 8 m up, level, at s = 50 m; turns from the start towards the finish over 10 s. */
const W = 1280;
const H = 720;
const F = 1800;
const theta = (t: number) => -0.9 + 0.18 * t;
const cam: GroundCamera = {
  project(s, y, z, t) {
    const c = Math.cos(theta(t));
    const n = Math.sin(theta(t));
    const depth = (30 + y) * c + (s - 50) * n;
    if (depth < 0.5) return null;
    return { x: W / 2 + (F * ((s - 50) * c - (30 + y) * n)) / depth, y: H / 2 + (F * (8 - z)) / depth };
  },
  groundAt(x, y, t) {
    const v = (y - H / 2) / F;
    if (v <= 0) return null;
    const depth = 8 / v;
    const side = ((x - W / 2) / F) * depth;
    const c = Math.cos(theta(t));
    const n = Math.sin(theta(t));
    return { s: 50 + side * c + depth * n, y: depth * c - side * n - 30 };
  },
};
const frameRect: Rect = { x0: 0, y0: 0, x1: W, y1: H };
/** Distance in the middle of the picture at time t. */
const centreS = (t: number) => 50 + 30 * Math.tan(theta(t));

describe('ghost through a moving camera', () => {
  it('stays on its spot on the track while the camera turns', () => {
    const s = 40;
    const seen = [3, 3.4, 3.8].map((t) => ({ t, p: placeGhost(cam, s, t, 1.8, frameRect, centreS(t), 20) }));
    const xs = seen.map(({ t, p }) => {
      if (p.kind !== 'mark') throw new Error(`not in shot at ${t}`);
      expect(cam.groundAt(p.at.base.x, p.at.base.y, t)!.s).toBeCloseTo(s, 6);
      expect(p.at.near.y).toBeGreaterThan(p.at.far.y); // near edge of the lane is lower in the picture
      return p.at.base.x;
    });
    expect(xs[0]).toBeGreaterThan(xs[1]); // camera turns right: the spot moves left
    expect(xs[1]).toBeGreaterThan(xs[2]);
  });

  it('scale: one metre up is pxPerM pixels', () => {
    const m = laneMarkAt(cam, 50, 5)!;
    expect(m.pxPerM).toBeCloseTo(F / 30, 6);
  });

  it('out of shot: an arrow on the correct side, inside the picture', () => {
    const t = 5; // looking at 50 m
    const ahead = placeGhost(cam, 85, t, 1.8, frameRect, 50, 20);
    const behind = placeGhost(cam, 15, t, 1.8, frameRect, 50, 20);
    expect(ahead).toMatchObject({ kind: 'edge', x: W - 20 });
    expect(behind).toMatchObject({ kind: 'edge', x: 20 });
    for (const e of [ahead, behind]) if (e.kind === 'edge') expect(e.y > 0 && e.y < H).toBe(true);
  });

  it('behind the camera: the direction comes from the runner, or nothing is drawn', () => {
    const t = 0;
    expect(cam.project(100, 0, 0, t)).toBeNull();
    expect(placeGhost(cam, 100, t, 1.8, frameRect, centreS(t), 20)).toMatchObject({ kind: 'edge', x: W - 20 });
    expect(placeGhost(cam, 100, t, 1.8, frameRect, null, 20)).toEqual({ kind: 'none' });
  });

  it('zoomed in: a ghost outside the visible part becomes an arrow at the visible edge', () => {
    const p = cam.project(52, 0, 0, 5)!;
    const shown = { x0: p.x - 400, y0: p.y - 100, x1: p.x - 200, y1: p.y + 50 };
    expect(placeGhost(cam, 52, 5, 1.8, shown, 50, 5)).toMatchObject({ kind: 'edge', x: shown.x1 - 5 });
  });
});

const blank = (role: CalibrationLine['role'], distanceM: number): CalibrationLine => ({ role, distanceM, near: { x: NaN, y: NaN }, far: { x: NaN, y: NaN } });
const setup: ClipSetup = { event: { distanceM: 100, startType: 'blocks' }, slowMoFactor: 1, captureFps: 30, cameraPosition: 'middle', cameraKind: 'pan', slowMoAnswered: true };

describe('two-ended track lines', () => {
  const ctx = { pan: true, frame: 62, height: H };
  const first: Placing = { line: 0, end: 'near' };

  it('panning: the first tap leaves the line waiting for its second end', () => {
    const a = placeLineTap([blank('start', 0)], first, { x: 300, y: 400 }, ctx);
    expect(a.next).toEqual({ line: 0, end: 'far' });
    expect(lineState(a.lines[0], true)).toBe('needs-second-end');
    const b = placeLineTap(a.lines, a.next!, { x: 260, y: 520 }, ctx);
    expect(b.next).toBeNull();
    expect(lineState(b.lines[0], true)).toBe('placed');
    // Lower in the picture = nearer the camera, whichever end was tapped first.
    expect(b.lines[0]).toMatchObject({ near: { x: 260, y: 520 }, far: { x: 300, y: 400 }, frame: 62 });
  });

  it('panning: a second tap on another frame starts the line again there', () => {
    const a = placeLineTap([blank('start', 0)], first, { x: 300, y: 400 }, ctx);
    const b = placeLineTap(a.lines, a.next!, { x: 200, y: 300 }, { ...ctx, frame: 70 });
    expect(b.next).toEqual({ line: 0, end: 'far' });
    expect(b.lines[0]).toMatchObject({ near: { x: 200, y: 300 }, frame: 70 });
    expect(hasFar(b.lines[0])).toBe(false);
  });

  it('a double tap does not make a zero-length line', () => {
    const a = placeLineTap([blank('start', 0)], first, { x: 300, y: 400 }, ctx);
    const b = placeLineTap(a.lines, a.next!, { x: 302, y: 401 }, ctx);
    expect(b.next).toEqual(a.next);
    expect(hasFar(b.lines[0])).toBe(false);
  });

  it('tripod: one tap still gives a usable line', () => {
    const a = placeLineTap([blank('start', 0)], first, { x: 300, y: 400 }, { ...ctx, pan: false });
    expect(lineState(a.lines[0], false)).toBe('placed');
    expect(Number.isFinite(a.lines[0].far.x)).toBe(true);
  });

  it('a made-up second end never reaches the measurement of a panning clip', () => {
    const old: CalibrationLine = { ...blank('finish', 60), near: { x: 500, y: 400 }, far: { x: 500, y: 357 }, frame: 300 };
    const [m] = measurementLines([old], setup);
    expect(Number.isNaN(m.far.x)).toBe(true);
    expect(m.distanceM).toBe(100); // finish follows the event
    expect(measurementLines([{ ...old, farPlaced: true }], setup)[0].far).toEqual({ x: 500, y: 357 });
    expect(measurementLines([old], { ...setup, cameraKind: 'tripod' })[0].far).toEqual({ x: 500, y: 357 });
  });

  it('taps are drawn only on their own frame; the solved camera places the line elsewhere', () => {
    const near = cam.project(40, -3, 0, 3)!;
    const far = cam.project(40, 4, 0, 3)!;
    const l: CalibrationLine = { role: 'mid', distanceM: 40, near, far, farPlaced: true, frame: 90 };
    expect(lineShownOn(l, 90, true, null)).toBe(true);
    expect(lineShownOn(l, 91, true, null)).toBe(false);
    expect(lineShownOn(l, 91, false, null)).toBe(true);
    // While playing, the handles must not flash up for that one picture: the camera places the line all along.
    expect(lineShownOn(l, 90, true, null, true)).toBe(false);
    expect(lineShownOn(l, 90, false, null, true)).toBe(true);
    const [p] = projectLines([l], cam, () => 3, 3.6, { width: 1280, height: 720 });
    const want = cam.project(40, -3, 0, 3.6)!;
    expect(p.near.x).toBeCloseTo(want.x, 4);
    expect(p.near.y).toBeCloseTo(want.y, 4);
  });

  it('a line the camera looks past is not drawn across the picture', () => {
    const l: CalibrationLine = { role: 'start', distanceM: 0, near: { x: 600, y: 500 }, far: { x: 640, y: 300 }, farPlaced: true, frame: 0 };
    const at = (near: { x: number; y: number }, far: { x: number; y: number }) =>
      projectLines([l], { project: (_s, y) => (y < 0 ? near : far), groundAt: (_x, y) => ({ s: 0, y: y > 400 ? -3 : 4 }) }, () => 0, 1, { width: 1280, height: 720 });
    expect(at({ x: 600, y: 500 }, { x: 640, y: 300 })).toHaveLength(1);
    expect(at({ x: -300, y: 800 }, { x: 200, y: 300 })).toHaveLength(1);
    expect(at({ x: -9743, y: -900 }, { x: 33822, y: 4000 })).toHaveLength(0);
    expect(at({ x: 600, y: 500 }, { x: 33822, y: 4000 })).toHaveLength(0);
  });

  it('next step walks through the whole job in order', () => {
    const r: RunnerDraft = { id: 'r', athleteId: null, startFrame: null, finishFrame: null, anchors: [] };
    const marked = { ...r, startFrame: 62, finishFrame: 340 };
    const seeded = { ...marked, seed: { frame: 180, x: 1, y: 1 } };
    const half = placeLineTap([blank('start', 0)], first, { x: 300, y: 400 }, ctx).lines;
    const whole = (role: 'start' | 'finish') => ({ ...blank(role, 0), near: { x: 1, y: 9 }, far: { x: 5, y: 1 }, farPlaced: true });
    expect(nextStep({ ...setup, cameraAnswered: false }, r, [], false)).toMatch(/Panning/);
    expect(nextStep(setup, r, [], false)).toMatch(/mark the start/);
    expect(nextStep(setup, marked, [], false)).toMatch(/tap them/);
    expect(nextStep(setup, seeded, [], false)).toMatch(/Place the start line/);
    expect(nextStep(setup, seeded, half, false)).toMatch(/other end of the start line/);
    expect(nextStep(setup, seeded, [whole('start')], false)).toMatch(/Place the finish line/);
    expect(nextStep(setup, seeded, [whole('start'), whole('finish')], false)).toBe('Track the runner.');
    expect(nextStep(setup, seeded, [], true)).toBeNull();
  });
});

describe('what the tracking overlay claims', () => {
  const pt = (frame: number): TrackPoint => ({ frame, t: frame / 30, box: { x: frame * 10, y: 100, w: 20, h: 60 }, torso: { x: 0, y: 0 }, footY: 160, source: 'detect', cost: 0 });
  it('reports every stretch between the marks where the runner was not seen, in real seconds', () => {
    const seen = [10, 12, 30, 31, 32].map(pt);
    const g = trackGaps(seen, 9, 60, (n) => n / 30, 1);
    expect(g.map((x) => [x.from, x.to])).toEqual([[12, 30], [32, 60]]);
    expect(g[0].seconds).toBeCloseTo(0.6, 6);
    expect(trackGaps(seen, 9, 33, (n) => n / 30, 8)).toEqual([]); // 8× slow motion: short in real time
    expect(trackGaps([], 0, 30, (n) => n / 30, 1)).toHaveLength(1);
  });
});

describe('a clip whose frame table is now read exactly', () => {
  const pts = Array.from({ length: 1146 }, (_, i) => i / 25);
  it('moves old marks to the frame shown at the same moment and asks for a check', () => {
    const d = regridDraft(
      {
        fingerprint: 'f', fileName: 'f', setup, step: 'mark', updatedAt: 0,
        calibration: [{ ...blank('finish', 100), frame: 341 }],
        runners: [{ id: 'r', athleteId: null, startFrame: 55, finishFrame: 337, anchors: [{ distanceM: 50, frame: 180 }], seed: { frame: 180, x: 1, y: 2 } }],
      },
      pts,
    );
    expect(d.runners[0]).toMatchObject({ startFrame: 46, finishFrame: 281, anchors: [{ frame: 150 }], seed: { frame: 150, x: 1, y: 2 }, suggested: true });
    expect(d.calibration[0].frame).toBe(284);
    expect(d.frameCount).toBe(1146);
  });
  it('rejects tracking made on the old frames', () => {
    const at = (frame: number, t: number) => ({ points: [{ frame, t }] }) as unknown as TrackingData;
    expect(trackFitsClip(at(150, 6), pts.length, (n) => pts[n])).toBe(true);
    expect(trackFitsClip(at(180, 6), pts.length, (n) => pts[n])).toBe(false);
    expect(trackFitsClip(at(2000, 80), pts.length, (n) => pts[n])).toBe(false);
  });
});

describe('tracking cache', () => {
  const ok = { version: TRACKING_VERSION, seed: { frame: 0, x: 0, y: 0 }, points: [], framesAnalysed: [], repeated: [], pans: [], poses: [] };
  it('accepts the current version only, and only when complete', () => {
    expect(isCurrentTrack(ok)).toBe(true);
    expect(isCurrentTrack({ ...ok, version: 1 })).toBe(false);
    const { version: _v, ...unversioned } = ok;
    expect(isCurrentTrack(unversioned)).toBe(false);
    expect(isCurrentTrack({ ...ok, repeated: undefined })).toBe(false);
    for (const x of [null, undefined, 'x', 3]) expect(isCurrentTrack(x)).toBe(false);
  });
});
