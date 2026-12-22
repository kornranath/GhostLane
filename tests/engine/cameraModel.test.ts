import { describe, expect, it } from 'vitest';
import {
  depthAtS,
  fitProjective1D,
  focalFromHfov,
  pixelHeightAtS,
  rangeAtS,
  runnerRelativeDistance,
  screenXFromS,
  sFromScreenX,
  solveCamera,
  type CameraParams,
  type HeightObservation,
} from '../../src/engine/cameraModel';
import { gaussian, mulberry32 } from '../../src/engine/numeric';
import { modelD, modelTimeAtDistance } from '../../src/engine/sprintModel';

const W = 1920;
const f = focalFromHfov(W, 67);
const cx = W / 2;

describe('projection', () => {
  const cams: CameraParams[] = [
    { f, cx, L: 25, s0: 50, theta0: 0.1, k: 1, dir: 1 },
    { f, cx, L: 12, s0: 20, theta0: -0.3, k: 1.04, dir: -1 },
  ];
  it('round-trips s → screen x → s to within 1 cm', () => {
    for (const cam of cams) {
      for (const pan of [0, 0.2, -0.15]) {
        for (let s = -10; s <= 110; s += 0.7) {
          const x = screenXFromS(cam, s, pan);
          if (!Number.isFinite(x)) continue;
          expect(Math.abs(sFromScreenX(cam, x, pan) - s)).toBeLessThan(0.01);
        }
      }
    }
  });
  it('R→L: distance increases towards the left of the screen when dir = −1', () => {
    const cam = cams[1];
    expect(screenXFromS(cam, 25, 0)).toBeLessThan(screenXFromS(cam, 15, 0));
  });
  it('pixel height uses optical-axis depth (equals range only on the optical axis)', () => {
    const cam: CameraParams = { f, cx, L: 20, s0: 0, theta0: 0, k: 1, dir: 1 };
    expect(depthAtS(cam, 0, 0)).toBeCloseTo(rangeAtS(cam, 0), 9);
    // A point at the frame edge: depth is L (perpendicular), range is longer.
    const sEdge = 20 * Math.tan((33 * Math.PI) / 180);
    expect(depthAtS(cam, sEdge, 0)).toBeCloseTo(20, 9);
    expect(pixelHeightAtS(cam, sEdge, 0, 1.8)).toBeCloseTo((f * 1.8 * 0.9) / 20, 6);
  });
});

/** Synthetic panning clip: runner follows a sprint model, the camera follows the runner. */
function synthPan(truth: CameraParams, opts: { tripod: boolean; heightNoise: number; seed: number }) {
  const rand = mulberry32(opts.seed);
  const model = { vmax: 10.2, tau: 1.15, c: 0 };
  const D = 100;
  const T = modelTimeAtDistance(model, 'blocks', D);
  const H = 1.8;
  const samples: { t: number; s: number; pan: number; x: number; hPx: number }[] = [];
  for (let t = 0; t <= T + 1e-9; t += 1 / 60) {
    const s = modelD(model, 'blocks', t);
    // Camera heading lags the runner a little and wobbles (hand jitter); pan measured relative to t=0.
    const phiRunner = Math.atan((truth.dir * (s - truth.s0)) / truth.L);
    const phi0 = Math.atan((truth.dir * (0 - truth.s0)) / truth.L);
    const headingTrue = opts.tripod ? truth.theta0 : phiRunner - 0.04 + 0.01 * Math.sin(7 * t);
    const heading0 = opts.tripod ? truth.theta0 : phi0 - 0.04;
    const pan = opts.tripod ? 0 : (headingTrue - truth.theta0) / truth.k;
    void heading0;
    const x = screenXFromS(truth, s, pan);
    const hPx = pixelHeightAtS(truth, s, pan, H) * (1 + opts.heightNoise * gaussian(rand));
    samples.push({ t, s, pan, x, hPx });
  }
  return { samples, T, D, H };
}

describe('camera solver', () => {
  it('recovers L, s0, θ0 and k for a panning clip from anchors, upright heights and the prior', () => {
    const truth: CameraParams = { f, cx, L: 22, s0: 55, theta0: -1.0, k: 1.03, dir: 1 };
    // θ0 is the heading at pan = 0; make it the heading at t = 0 so pan(0) = 0.
    const phi0 = Math.atan((0 - truth.s0) / truth.L);
    truth.theta0 = phi0 - 0.04;
    const { samples, T, D, H } = synthPan(truth, { tripod: false, heightNoise: 0.02, seed: 11 });
    const first = samples[0];
    const last = samples[samples.length - 1];
    const heights: HeightObservation[] = samples.filter((p) => p.t >= 2).map((p) => ({ pan: p.pan, x: p.x, hPx: p.hPx }));
    const res = solveCamera({
      f,
      cx,
      anchors: [
        { pan: first.pan, x: first.x, distanceM: 0 },
        { pan: last.pan, x: screenXFromS(truth, D, last.pan), distanceM: D },
      ],
      heights,
      athleteHeightM: H,
      mode: 'pan',
      cameraPosition: 'middle',
      segmentStartM: 0,
      segmentEndM: D,
    });
    expect(T).toBeGreaterThan(9);
    expect(Math.abs(res.cam.L / truth.L - 1)).toBeLessThan(0.02);
    expect(Math.abs(res.cam.s0 - truth.s0)).toBeLessThan(1);
    expect(Math.abs(res.cam.theta0 - truth.theta0)).toBeLessThan((0.5 * Math.PI) / 180);
    expect(Math.abs(res.cam.k - truth.k)).toBeLessThan(0.01);
    expect(res.cam.dir).toBe(1);
    expect(res.anchorRmsM).toBeLessThan(0.05);
  });

  it('tripod: fixes k = 1 and recovers L, s0, θ0 (R→L clip)', () => {
    const truth: CameraParams = { f, cx, L: 35, s0: 30, theta0: 0.05, k: 1, dir: -1 };
    const model = { vmax: 10.2, tau: 1.15, c: 0 };
    const rand = mulberry32(5);
    const heights: HeightObservation[] = [];
    for (let t = 2; t <= modelTimeAtDistance(model, 'blocks', 60); t += 1 / 60) {
      const s = modelD(model, 'blocks', t);
      heights.push({ pan: 0, x: screenXFromS(truth, s, 0), hPx: pixelHeightAtS(truth, s, 0, 1.75) * (1 + 0.02 * gaussian(rand)) });
    }
    const res = solveCamera({
      f,
      cx,
      anchors: [
        { pan: 0, x: screenXFromS(truth, 0, 0), distanceM: 0 },
        { pan: 0, x: screenXFromS(truth, 60, 0), distanceM: 60 },
      ],
      heights,
      athleteHeightM: 1.75,
      mode: 'tripod',
      cameraPosition: 'middle',
      segmentStartM: 0,
      segmentEndM: 60,
    });
    expect(res.cam.k).toBe(1);
    expect(res.cam.dir).toBe(-1);
    expect(Math.abs(res.cam.L / truth.L - 1)).toBeLessThan(0.02);
    expect(Math.abs(res.cam.s0 - truth.s0)).toBeLessThan(1);
    expect(Math.abs(res.cam.theta0 - truth.theta0)).toBeLessThan((0.5 * Math.PI) / 180);
  });
});

describe('1D projective mapping (M2 tripod calibration)', () => {
  const cam: CameraParams = { f, cx, L: 18, s0: 25, theta0: 0.2, k: 1, dir: 1 };
  const lines = [0, 30, 60].map((s) => ({ s, x: screenXFromS(cam, s, 0) }));
  it('is exact (perspective-correct) with three lines', () => {
    const m = fitProjective1D(lines);
    expect(m.kind).toBe('projective');
    for (let s = 0; s <= 60; s += 2.5) {
      expect(Math.abs(m.toX(s) - screenXFromS(cam, s, 0))).toBeLessThan(0.01);
      expect(Math.abs(m.toS(m.toX(s)) - s)).toBeLessThan(0.01);
    }
  });
  it('is the linear approximation with two lines (hits both lines exactly)', () => {
    const m = fitProjective1D([lines[0], lines[2]]);
    expect(m.kind).toBe('linear');
    expect(m.toX(0)).toBeCloseTo(lines[0].x, 6);
    expect(m.toX(60)).toBeCloseTo(lines[2].x, 6);
  });
  it('pxPerM matches the numerical derivative', () => {
    const m = fitProjective1D(lines);
    const h = 1e-4;
    expect(m.pxPerM(40)).toBeCloseTo(Math.abs((m.toX(40 + h) - m.toX(40 - h)) / (2 * h)), 4);
  });
});

describe('runner-relative fallback', () => {
  it('hits every anchor exactly and follows the runner in between', () => {
    const cam: CameraParams = { f, cx, L: 30, s0: 30, theta0: 0, k: 1, dir: 1 };
    const model = { vmax: 10, tau: 1.2, c: 0 };
    const frames = [];
    for (let t = 0; t <= 7; t += 1 / 30) {
      const s = modelD(model, 'blocks', t);
      frames.push({ t, x: screenXFromS(cam, s, 0), hPx: pixelHeightAtS(cam, s, 0, 1.8) });
    }
    const tA = modelTimeAtDistance(model, 'blocks', 20);
    const tB = modelTimeAtDistance(model, 'blocks', 50);
    const out = runnerRelativeDistance(frames, [{ t: 0, distanceM: 0 }, { t: tA, distanceM: 20 }, { t: tB, distanceM: 50 }], 1.8, 1);
    const at = (t: number) => out.reduce((best, p) => (Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best));
    expect(out[0].d).toBeCloseTo(0, 6);
    for (const p of out) expect(Math.abs(p.d - modelD(model, 'blocks', p.t))).toBeLessThan(1.0);
    expect(Math.abs(at(4).d - modelD(model, 'blocks', 4))).toBeLessThan(1.0);
  });
});
