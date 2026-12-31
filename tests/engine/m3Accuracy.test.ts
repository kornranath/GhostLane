import { sampleCurve } from '../../src/engine/kinematics';
// M3 end-to-end accuracy targets (brief §11) on synthetic clips: ground-truth boxes with injected noise,
// jitter, dropouts and false positives stand in for detection; pan is estimated from real rendered pixels.

import { describe, expect, it } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import type { CalibrationLine, ClipSetup } from '../../src/types';
import { SyntheticScene, makeSyntheticConfig, LANE_WIDTH_M, type SyntheticFps, type SyntheticVariantId } from '../../src/sources/syntheticScene';
import { renderSyntheticFrame } from '../../src/sources/syntheticRender';
import { syntheticDetections, REALISTIC_NOISE } from '../../src/sources/syntheticDetections';
import { toGray } from '../../src/engine/motion';
import { runTracking, type TrackingData } from '../../src/engine/trackingPipeline';
import { measureRun, type MeasuredRun } from '../../src/engine/measure';
import { modelTimeAtDistance, modelV } from '../../src/engine/sprintModel';

/** Camera motion is measured at 640 px, as in the app. */
const GRAY_DOWNSCALE = 2;

interface Outcome {
  scene: SyntheticScene;
  tracking: TrackingData;
  run: MeasuredRun;
  markedAt: (finish: number, start?: number, finishByMark?: boolean) => MeasuredRun | null;
}

async function analyse(variant: SyntheticVariantId, fps: SyntheticFps, lineDistances: number[]): Promise<Outcome> {
  const scene = new SyntheticScene(makeSyntheticConfig(variant, fps));
  const { width, height, f, L, distanceM } = scene.cfg;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d') as unknown as CanvasRenderingContext2D;
  const A = scene.runners[0];
  const cameraKind = variant === 'tripod60' ? 'tripod' : 'pan';
  const setup: ClipSetup = { event: { distanceM, startType: 'blocks' }, slowMoFactor: 1, captureFps: fps, cameraPosition: 'middle', cameraKind, slowMoAnswered: true };
  // The coach marks first movement and the finish frame, and taps runner A at the start.
  const startFrame = A.startFrame;
  const finishFrame = A.finishFrame;
  const torso = scene.truthAt(startFrame)[0].torso;
  const tracking = await runTracking({
    pts: scene.pts,
    slowMo: 1,
    startFrame,
    finishFrame,
    anchorFrames: [],
    seed: { frame: startFrame, x: torso.x, y: torso.y },
    provider: {
      detections: async (fr) => syntheticDetections(scene, fr, REALISTIC_NOISE),
      gray: async (fr) => {
        renderSyntheticFrame(ctx, scene, fr);
        return toGray(ctx.getImageData(0, 0, width, height).data, width, height, GRAY_DOWNSCALE);
      },
    },
    fFull: f,
    widthFull: width,
    heightFull: height,
    singleLook: true,
    grayDownscale: GRAY_DOWNSCALE,
    cameraKind,
    startType: 'blocks',
  });
  // Lines placed by tapping where each painted line meets runner A's lane, on the frame A crosses it.
  const lines: CalibrationLine[] = lineDistances.map((d) => {
    const frame = scene.firstFrameAtOrAfter(A.startVideoS + modelTimeAtDistance(A.model, 'blocks', d));
    const tv = scene.pts[frame];
    const near = scene.project(d, L - LANE_WIDTH_M / 2, 0, tv);
    const far = scene.project(d, L + LANE_WIDTH_M / 2, 0, tv);
    return { role: d === 0 ? 'start' : d === distanceM ? 'finish' : 'mid', distanceM: d, near: { x: near.x, y: near.y }, far: { x: far.x, y: far.y }, frame };
  });
  const input: Parameters<typeof measureRun>[0] = {
    pts: scene.pts,
    frameTime: (n) => scene.pts[n],
    setup,
    tracking,
    edits: { manual: [], deleted: [] },
    startFrame,
    finishFrame,
    anchors: [],
    lines,
    athleteHeightM: A.heightM,
    f,
    cx: width / 2,
    height,
  };
  const run = measureRun(input);
  if (!run) throw new Error('measureRun returned null');
  return { scene, tracking, run, markedAt: (finish: number, start = startFrame, finishByMark = false) => measureRun({ ...input, startFrame: start, finishFrame: finish, finishByMark }) };
}

const truthSplit = (sc: SyntheticScene, d: number) => modelTimeAtDistance(sc.runners[0].model, 'blocks', d);

describe('M3 targets: tripod 60 m @ 60 fps', () => {
  it('total time within 1 frame of the truth (start and finish lines only)', async () => {
    const { scene, tracking, run } = await analyse('tripod60', 60, [0, 60]);
    const A = scene.runners[0];
    expect(tracking.panStatus).toBe('tripod');
    expect(run.mapping).toBe('camera-tripod');
    expect(Math.abs(run.totalTimeS - A.totalTimeS)).toBeLessThanOrEqual(1 / 60);
    expect(run.finishSubFrame).toBe(true);
  }, 120_000);

  it('three lines: perspective-correct mapping, total within 1 frame and good splits', async () => {
    const { scene, run } = await analyse('tripod60', 60, [0, 30, 60]);
    expect(run.mapping).toBe('projective-lines');
    expect(Math.abs(run.totalTimeS - scene.runners[0].totalTimeS)).toBeLessThanOrEqual(1 / 60);
    for (const s of run.splits) expect(Math.abs(s.timeS - truthSplit(scene, s.distanceM))).toBeLessThan(0.05);
  }, 120_000);
});

// The pan clip has painted lines at 0, 30, 60 and 100 m; the coach taps each as it passes (that is the
// workflow the camera model is designed for). With start and finish only, the camera distance rests on
// runner box heights, which swing ±7% with the stride: see the last block.
describe('M3 targets: panning 100 m @ 60 fps (lines at 0, 30, 60, 100 m)', () => {
  let out: Outcome;
  it('estimates the pan from pixels and solves the camera', async () => {
    out = await analyse('pan100', 60, [0, 30, 60, 100]);
    expect(out.tracking.panStatus).toBe('pan');
    expect(out.run.mapping).toBe('camera-pan');
    expect(out.run.confidence).toBe('high');
  }, 180_000);

  it('total time within 1 frame', () => {
    expect(Math.abs(out.run.totalTimeS - out.scene.runners[0].totalTimeS)).toBeLessThanOrEqual(1 / 60);
  });

  it('says so when the finish mark is on the wrong frame', () => {
    const wrong = /At the marked finish frame the runner is about [\d.]+ m before the finish line/;
    expect(out.run.warnings.join(' ')).not.toMatch(/marked finish frame/);
    // One second early: about 10 m short of the line, with nobody seen crossing near the mark.
    expect(out.markedAt(out.scene.runners[0].finishFrame - 60)?.warnings.join(' ')).toMatch(wrong);
  });

  it('says so when the start is marked before the runner moves', () => {
    const A = out.scene.runners[0];
    expect(out.run.startMarkEarlyS).toBeNull();
    const early = out.markedAt(A.finishFrame, A.startFrame - 48)!; // 0.8 s
    expect(early.startMarkEarlyS).toBeGreaterThan(0.5);
    expect(early.startMarkEarlyS).toBeLessThan(1.1);
    expect(early.warnings[0]).toMatch(/only starts moving about [\d.]+ s after the marked start, near #\d+/);
  });

  it('says so when the start is marked well after the runner moves', () => {
    const A = out.scene.runners[0];
    expect(out.run.warnings.join(' ')).not.toMatch(/looks late/);
    expect(out.markedAt(A.finishFrame, A.startFrame + 48)!.warnings.join(' ')).toMatch(/first 10 m come out in [\d.]+ s.*looks late/);
  });

  it('times a correct finish mark the same whether the coach insists on it or not', () => {
    const A = out.scene.runners[0];
    expect(out.run.finishMarkOffS).toBeNull();
    const forced = out.markedAt(A.finishFrame, A.startFrame, true)!;
    expect(forced.finishSubFrame).toBe(false);
    expect(Math.abs(forced.totalTimeS - out.run.totalTimeS)).toBeLessThanOrEqual(1 / 60);
  });

  it('says how far the drawn ghost has to be moved to stay on its runner', () => {
    // The torso is where the curve plus the shift says, at the start; a finish time is not touched by it.
    expect(out.run.startShiftM).toBeGreaterThanOrEqual(0);
    expect(out.run.startShiftM).toBeLessThan(1);
  });

  it('keeps the split at a marked line and the curve in agreement', () => {
    for (const s of out.run.splits.filter((q) => q.distanceM === 30 || q.distanceM === 60)) expect(Math.abs(sampleCurve(out.run.curve, s.timeS).d - s.distanceM)).toBeLessThan(0.3);
  });

  it('10 m splits within 0.05 s', () => {
    const errs = out.run.splits.filter((s) => s.distanceM % 10 === 0).map((s) => ({ d: s.distanceM, err: s.timeS - truthSplit(out.scene, s.distanceM) }));
    expect(errs.length).toBe(10);
    for (const e of errs) expect(Math.abs(e.err), `split ${e.d} m off by ${e.err.toFixed(3)} s`).toBeLessThan(0.05);
  });

  it('peak speed within 3%', () => {
    const A = out.scene.runners[0];
    const truePeak = modelV(A.model, 'blocks', A.totalTimeS); // no fatigue: peak at the finish
    expect(Math.abs(out.run.stats.peakSpeedMps / truePeak - 1)).toBeLessThan(0.03);
  });

  it('speed starts at 0 and the curve is physically plausible', () => {
    expect(out.run.curve[0].v).toBeLessThan(0.3);
    expect(out.run.warnings.filter((w) => w.includes('implausible'))).toEqual([]);
  });
});

describe('panning 100 m, start and finish lines only (honest labelling, not a brief target)', () => {
  it('total time still within 1 frame; distances flagged low confidence with a large ±', async () => {
    const { scene, run } = await analyse('pan100', 60, [0, 100]);
    expect(Math.abs(run.totalTimeS - scene.runners[0].totalTimeS)).toBeLessThanOrEqual(1 / 60);
    expect(run.confidence).toBe('low');
    expect(run.distanceSigmaM).toBeGreaterThan(0.5);
  }, 180_000);
});
