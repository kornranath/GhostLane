import { captureTimes } from '../../src/engine/sampling';
import { describe, expect, it } from 'vitest';
import { iou, pickSeed, trackRunner, type FrameDetections } from '../../src/engine/tracker';
import { planSampling } from '../../src/engine/sampling';
import { buildTorsoSeries, mergeKeyframes } from '../../src/engine/keyframes';
import { panAt, suggestFirstMovement } from '../../src/engine/trackingPipeline';
import { SyntheticScene, makeSyntheticConfig } from '../../src/sources/syntheticScene';
import { syntheticDetections, REALISTIC_NOISE } from '../../src/sources/syntheticDetections';

const uniformPts = (n: number, fps: number) => Array.from({ length: n }, (_, i) => i / fps);

describe('tracker', () => {
  it('iou', () => {
    expect(iou({ x: 0, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: 10 })).toBeCloseTo(1);
    expect(iou({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 0, w: 10, h: 10 })).toBeCloseTo(50 / 150);
    expect(iou({ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 0, w: 10, h: 10 })).toBe(0);
  });

  it('pickSeed prefers the box containing the tap', () => {
    const dets = [
      { box: { x: 0, y: 0, w: 20, h: 40 }, score: 1 },
      { box: { x: 15, y: 0, w: 20, h: 40 }, score: 1 },
    ];
    expect(pickSeed(dets, { x: 30, y: 10 })).toBe(dets[1]);
    expect(pickSeed(dets, { x: 5, y: 10 })).toBe(dets[0]);
    expect(pickSeed([], { x: 0, y: 0 })).toBeNull();
  });

  it('keeps identity between two overlapping runners in different kit, through dropouts', () => {
    // Runner A (red) passes runner B (blue); A is missing in some frames.
    const red = [0.6, 0.1, 0.1, 0.2];
    const blue = [0.1, 0.1, 0.6, 0.2];
    const frames: FrameDetections[] = [];
    for (let f = 0; f < 60; f++) {
      const ax = 10 + 6 * f;
      const bx = 100 + 3 * f;
      const dets = [];
      if (f % 7 !== 3) dets.push({ box: { x: ax, y: 100, w: 20, h: 50 }, score: 0.9, hist: red });
      dets.push({ box: { x: bx, y: 102, w: 20, h: 48 }, score: 0.9, hist: blue });
      frames.push({ frame: f, t: f / 30, dets });
    }
    const pts = trackRunner(frames, 0, { x: 20, y: 120 });
    expect(pts.length).toBeGreaterThan(45);
    for (const p of pts) expect(p.box.x).toBeCloseTo(10 + 6 * p.frame, 5);
  });

  it('tracks both synthetic runners with at most two wrong frames (noise, dropouts, false positives)', () => {
    const scene = new SyntheticScene(makeSyntheticConfig('pan100', 60));
    for (const k of [0, 1]) {
      const R = scene.runners[k];
      const plan = planSampling(scene.pts, 1, [R.startFrame, R.finishFrame]);
      const fds = plan.frames.map((fr) => ({ frame: fr, t: scene.pts[fr], dets: syntheticDetections(scene, fr, REALISTIC_NOISE) }));
      const pts = trackRunner(fds, R.startFrame, scene.truthAt(R.startFrame)[k].torso);
      const wrong = pts.filter((p) => {
        const t = scene.truthAt(p.frame);
        return iou(p.box, t[k].box) < iou(p.box, t[1 - k].box);
      });
      expect(pts.length / plan.frames.length).toBeGreaterThan(0.85);
      expect(wrong.length).toBeLessThanOrEqual(2);
    }
  });
});

describe('sampling plan', () => {
  it('base rate across the run, every frame near events, margins either side', () => {
    const pts = uniformPts(900, 60); // 15 s at 60 fps
    const plan = planSampling(pts, 1, [120, 720]);
    const frames = new Set(plan.frames);
    for (let f = 105; f <= 135; f++) expect(frames.has(f)).toBe(true); // ±0.25 s of start
    for (let f = 705; f <= 735; f++) expect(frames.has(f)).toBe(true);
    expect(plan.frames[0]).toBe(60); // 1 s before the start
    expect(plan.frames[plan.frames.length - 1]).toBe(780);
    const mid = plan.frames.filter((f) => f > 200 && f < 600);
    const rate = mid.length / ((600 - 200) / 60);
    expect(rate).toBeGreaterThan(15);
    expect(rate).toBeLessThan(21);
  });

  it('slow-motion: rates are in real time', () => {
    const pts = uniformPts(4000, 240); // 240 fps file, 8× slow-mo capture
    const plan = planSampling(pts, 8, [400, 3000], { marginS: 0.1 });
    const mid = plan.frames.filter((f) => f > 1200 && f < 2400);
    const realSpan = (2400 - 1200) / 240 / 8;
    expect(mid.length / realSpan).toBeGreaterThan(15);
    expect(mid.length / realSpan).toBeLessThan(21);
  });
});

describe('keyframes', () => {
  const points = [0, 10, 20, 30].map((f) => ({ frame: f, t: f / 10, box: { x: f * 5, y: 0, w: 10, h: 40 }, torso: { x: f * 5 + 5, y: 17 }, footY: 40, source: 'detect' as const, cost: 0 }));

  it('manual keyframes replace tracked points; deleted frames are dropped; PCHIP fills gaps', () => {
    const merged = mergeKeyframes(points, { manual: [{ frame: 20, x: 120, y: 18 }, { frame: 15, x: 80, y: 17 }], deleted: [10] }, (f) => f / 10);
    expect(merged.map((s) => s.frame)).toEqual([0, 15, 20, 30]);
    expect(merged.find((s) => s.frame === 20)!.x).toBe(120);
    expect(merged.find((s) => s.frame === 20)!.manual).toBe(true);
    const series = buildTorsoSeries(merged)!;
    expect(series.x(1.5)).toBeCloseTo(80);
    expect(series.x(1.75)).toBeGreaterThan(80);
    expect(series.x(1.75)).toBeLessThan(120);
    expect(series.h(1.5)).toBeCloseTo(40); // box heights from tracked samples only
  });

  it('needs at least two samples', () => {
    expect(buildTorsoSeries(mergeKeyframes(points.slice(0, 1), { manual: [], deleted: [] }, (f) => f))).toBeNull();
  });
});

describe('pan interpolation and first movement', () => {
  it('panAt interpolates and clamps', () => {
    const pans = [
      { frame: 0, t: 0, pan: 0, pitch: 0 },
      { frame: 10, t: 1, pan: 0.2, pitch: 0.01 },
    ];
    expect(panAt(pans, 0.5).pan).toBeCloseTo(0.1);
    expect(panAt(pans, 2).pan).toBeCloseTo(0.2);
    expect(panAt(pans, -1).pan).toBe(0);
    expect(panAt([], 1)).toEqual({ pan: 0, pitch: 0 });
  });

  it('suggests the true first-movement frame on the synthetic clips', () => {
    for (const v of ['tripod60', 'pan100'] as const) {
      const scene = new SyntheticScene(makeSyntheticConfig(v, 60));
      for (const k of [0, 1]) {
        const R = scene.runners[k];
        const plan = planSampling(scene.pts, 1, [R.startFrame, R.finishFrame]);
        const fds = plan.frames.map((fr) => ({ frame: fr, t: scene.pts[fr], dets: syntheticDetections(scene, fr, REALISTIC_NOISE) }));
        const pts = trackRunner(fds, R.startFrame, scene.truthAt(R.startFrame)[k].torso);
        // The coach's rough mark can be a few frames off; the suggestion is the analysed frame of onset.
        const s = suggestFirstMovement(pts, scene.pts, R.startFrame + 4, 1);
        expect(s).not.toBeNull();
        expect(Math.abs(s! - R.startFrame)).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('capture times of footage with repeated frames', () => {
  const pts = Array.from({ length: 120 }, (_, i) => i / 30);
  const all = pts.map((_, i) => i);
  it('25 fps stored at 30 fps: distinct frames are 40 ms apart', () => {
    const rep = new Set(all.filter((f) => f % 6 === 5));
    const c = captureTimes(all, pts, rep);
    const t = [...c.values()];
    for (let i = 1; i < t.length; i++) expect(t[i] - t[i - 1]).toBeCloseTo(0.04, 2);
    for (const [f, v] of c) expect(Math.abs(v - pts[f])).toBeLessThan(1 / 30);
  });
  it('leaves ordinary footage and real pauses alone', () => {
    for (const rep of [new Set<number>(), new Set(all.filter((f) => f >= 40 && f < 60))])
      for (const [f, v] of captureTimes(all, pts, rep)) expect(v).toBe(pts[f]);
  });
});
