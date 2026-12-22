import { describe, expect, it } from 'vitest';
import { SyntheticScene, makeSyntheticConfig } from '../../src/sources/syntheticScene';
import { fitProjective1D, screenXFromS } from '../../src/engine/cameraModel';
import { elapsedBetweenFrames } from '../../src/engine/timing';

describe('synthetic demo ground truth', () => {
  for (const fps of [30, 60, 240] as const) {
    it(`tripod 60 m @ ${fps} fps: frame-marked time is within one frame of the truth`, () => {
      const sc = new SyntheticScene(makeSyntheticConfig('tripod60', fps));
      for (const r of sc.runners) {
        const t = elapsedBetweenFrames(sc.pts, r.startFrame, r.finishFrame, 1);
        expect(Math.abs(t - r.totalTimeS)).toBeLessThanOrEqual(1 / fps + 1e-9);
      }
      expect(sc.runners[0].totalTimeS).toBeLessThan(sc.runners[1].totalTimeS);
    });
  }

  it('scene projection agrees with the engine camera model (tripod, along the lane)', () => {
    const sc = new SyntheticScene(makeSyntheticConfig('tripod60', 60));
    const cam = sc.cameraParams();
    for (const s of [0, 15, 30, 45, 60]) {
      const p = sc.project(s, cam.L, 1.0, 0);
      // Small camera pitch shifts x by < 0.1 px.
      expect(Math.abs(p.x - screenXFromS(cam, s, 0))).toBeLessThan(0.5);
    }
  });

  it('calibration lines give a perspective-correct map along the runner lane', () => {
    const sc = new SyntheticScene(makeSyntheticConfig('tripod60', 60));
    const lines = sc.calibrationLines();
    expect(lines.map((l) => l.distanceM)).toEqual([0, 30, 60]);
    const near = fitProjective1D(lines.map((l) => ({ s: l.distanceM, x: l.near.x })));
    const w = sc.cfg.L - 0.61;
    for (const s of [7, 22, 51]) expect(Math.abs(near.toX(s) - sc.project(s, w, 0, 0).x)).toBeLessThan(0.5);
  });

  it('exposes per-frame ground-truth boxes and torso points', () => {
    const sc = new SyntheticScene(makeSyntheticConfig('pan100', 60));
    const truth = sc.truthAt(sc.runners[0].startFrame + 120);
    expect(truth).toHaveLength(2);
    for (const t of truth) {
      expect(t.box.h).toBeGreaterThan(20);
      expect(t.torso.x).toBeGreaterThan(t.box.x);
      expect(t.torso.x).toBeLessThan(t.box.x + t.box.w);
    }
  });
});
