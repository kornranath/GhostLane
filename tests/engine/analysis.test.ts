import { describe, expect, it } from 'vitest';
import { buildRun, comparePR, computeRunnerResult, runnerDistanceAt } from '../../src/state/analysis';
import { buildPaceLineGeometry } from '../../src/render/paceLineGeometry';
import { SyntheticScene, makeSyntheticConfig } from '../../src/sources/syntheticScene';
import type { ClipSetup, Run, RunnerDraft } from '../../src/types';
import { modelD } from '../../src/engine/sprintModel';

const scene = new SyntheticScene(makeSyntheticConfig('tripod60', 60));
const setup: ClipSetup = {
  event: { distanceM: 60, startType: 'blocks' },
  slowMoFactor: 1,
  captureFps: 60,
  cameraPosition: 'middle',
  cameraKind: 'tripod',
  slowMoAnswered: true,
};
const A = scene.runners[0];
const runnerA: RunnerDraft = { id: 'r', athleteId: 'a', startFrame: A.startFrame, finishFrame: A.finishFrame, anchors: [] };
const frameTime = (n: number) => scene.pts[n];

describe('runner results from marks (M2, no tracking)', () => {
  it('total time from PTS is within one frame of the truth, with honest precision', () => {
    const r = computeRunnerResult({ pts: scene.pts, frameTime, runner: runnerA, setup, historyTaus: [] })!;
    expect(Math.abs(r.totalTimeS - A.totalTimeS)).toBeLessThanOrEqual(1 / 60 + 1e-9);
    expect(r.uncertaintyS).toBeCloseTo(Math.SQRT2 / 60, 9);
    expect(r.formatted.decimals).toBe(2);
    expect(r.method).toBe('model-from-total');
    expect(r.confidence).toBe('low');
    expect(r.tauSource).toBe('default');
    expect(r.splits.at(-1)!.timeS).toBeCloseTo(r.totalTimeS, 9);
    expect(r.splits.at(-1)!.direct).toBe(true);
    expect(r.splits[0].direct).toBe(false);
  });

  it('slow-motion clips are converted to real time', () => {
    const slow = { ...setup, slowMoFactor: 8, captureFps: 480 };
    const r = computeRunnerResult({ pts: scene.pts, frameTime, runner: runnerA, setup: slow, historyTaus: [] })!;
    expect(r.totalTimeS).toBeCloseTo((scene.pts[A.finishFrame] - scene.pts[A.startFrame]) / 8, 9);
  });

  it('an intermediate anchor lets both vmax and τ be fitted', () => {
    const tTrue30 = A.startVideoS + timeAt(30);
    const f30 = scene.firstFrameAtOrAfter(tTrue30);
    const r = computeRunnerResult({ pts: scene.pts, frameTime, runner: { ...runnerA, anchors: [{ distanceM: 30, frame: f30 }] }, setup, historyTaus: [] })!;
    expect(r.method).toBe('model-from-anchors');
    expect(r.tauSource).toBe('fitted');
    expect(Math.abs(r.model.vmax / A.model.vmax - 1)).toBeLessThan(0.05);
    expect(r.splits.find((s) => s.distanceM === 30)!.direct).toBe(true);
  });

  it('returns null until both marks exist and are ordered', () => {
    expect(computeRunnerResult({ pts: scene.pts, frameTime, runner: { ...runnerA, finishFrame: null }, setup, historyTaus: [] })).toBeNull();
    expect(computeRunnerResult({ pts: scene.pts, frameTime, runner: { ...runnerA, finishFrame: A.startFrame }, setup, historyTaus: [] })).toBeNull();
  });

  it('the runner model passes through the finish', () => {
    const r = computeRunnerResult({ pts: scene.pts, frameTime, runner: runnerA, setup, historyTaus: [1.1] })!;
    expect(runnerDistanceAt(r, setup, r.totalTimeS)).toBeCloseTo(60, 3);
    expect(runnerDistanceAt(r, setup, -0.2)).toBe(0);
  });

  it('the live gap ends on the result also when the anchors do not quite fit one curve', () => {
    const near = (d: number, off: number) => ({ distanceM: d, frame: scene.firstFrameAtOrAfter(A.startVideoS + timeAt(d)) + off });
    const r = computeRunnerResult({ pts: scene.pts, frameTime, runner: { ...runnerA, anchors: [near(20, 2), near(40, -3)] }, setup, historyTaus: [] })!;
    expect(r.method).toBe('model-from-anchors');
    expect(Math.abs(modelD(r.model, 'blocks', r.totalTimeS) - 60)).toBeGreaterThan(0.03); // the model itself misses the line
    expect(runnerDistanceAt(r, setup, r.totalTimeS)).toBeCloseTo(60, 6);
  });
});

function timeAt(d: number): number {
  let lo = 0;
  let hi = 20;
  for (let i = 0; i < 80; i++) {
    const m = (lo + hi) / 2;
    if (modelD(A.model, 'blocks', m) < d) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}

describe('records', () => {
  it('a saved run is camera-agnostic: curve + metadata, no pixel coordinates', () => {
    const r = computeRunnerResult({ pts: scene.pts, frameTime, runner: runnerA, setup, historyTaus: [] })!;
    const run = buildRun('id1', 'a', r, setup, { fileName: 'x.mp4', fingerprint: 'fp', fileFps: 60, isDemo: false });
    const json = JSON.stringify(run);
    expect(json).not.toMatch(/"(x|y|near|far|px|pixel|screen\w*)":/i);
    expect(run.curve[1].t - run.curve[0].t).toBeCloseTo(0.01, 9);
  });

  it('PR comparison: first PR, beating, slower', () => {
    const pr = { totalTimeS: 7.42, uncertaintyS: 0.012 } as Run;
    expect(comparePR(7.3, 0.024, null)).toMatchObject({ isNewPR: true, firstPR: true });
    const better = comparePR(7.24, 0.024, pr);
    expect(better.isNewPR).toBe(true);
    expect(better.text).toBe('−0.18 s vs 7.42');
    expect(better.withinUncertainty).toBe(false);
    expect(comparePR(7.5, 0.024, pr).isNewPR).toBe(false);
    // 0.02 s better but the combined uncertainty is ±0.027 s: flagged, still the coach's call.
    const marginal = comparePR(7.40, 0.024, pr);
    expect(marginal.isNewPR).toBe(true);
    expect(marginal.withinUncertainty).toBe(true);
  });
});

describe('pace-line geometry from calibration lines', () => {
  it('places the pace line where the scene projects that distance (3 lines: perspective-correct)', () => {
    const g = buildPaceLineGeometry(scene.calibrationLines())!;
    expect(g.kind).toBe('projective');
    const w = scene.cfg.L;
    for (const s of [5, 18, 44, 58]) {
      const p = g.at(s);
      const near = scene.project(s, w - 0.61, 0, 0);
      expect(Math.abs(p.near.x - near.x)).toBeLessThan(0.5);
      expect(Math.abs(p.near.y - near.y)).toBeLessThan(0.5);
    }
  });
  it('needs at least two distinct lines', () => {
    expect(buildPaceLineGeometry(scene.calibrationLines().slice(0, 1))).toBeNull();
  });
});
