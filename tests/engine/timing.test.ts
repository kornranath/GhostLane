import { describe, expect, it } from 'vitest';
import {
  buildPtsTable,
  combineUncertainty,
  decimalsFor,
  detectSlowMo,
  elapsedBetweenFrames,
  estimatePtsOffset,
  findCrossing,
  formatTimeWithUncertainty,
  frameIndexAtTime,
  interpolateCrossing,
  isVariableFrameRate,
  markUncertaintyS,
  nominalFps,
  seekTimeForFrame,
  slowMoFactor,
  toRealTime,
} from '../../src/engine/timing';

const cfr = (n: number, dur: number, offset = 0) =>
  Array.from({ length: n }, (_, i) => ({ dts: i * dur, cts: i * dur + offset, duration: dur }));

describe('PTS table', () => {
  it('uses CTS / timescale when there is no edit list', () => {
    const pts = buildPtsTable(cfr(4, 1000), 30000);
    expect(pts).toEqual([0, 1 / 30, 2 / 30, 3 / 30]);
  });

  it('sorts B-frame reordered samples into presentation order', () => {
    const samples = [
      { dts: 0, cts: 0, duration: 1 },
      { dts: 1, cts: 3, duration: 1 },
      { dts: 2, cts: 1, duration: 1 },
      { dts: 3, cts: 2, duration: 1 },
    ];
    expect(buildPtsTable(samples, 10)).toEqual([0, 0.1, 0.2, 0.3]);
  });

  it('applies an edit list media_time trim (typical B-frame composition offset)', () => {
    // CTS starts at 2 frames (2000 / 30000 s); elst media_time = 2000 removes that delay.
    const pts = buildPtsTable(cfr(5, 1000, 2000), 30000, [{ segment_duration: 0, media_time: 2000, media_rate_integer: 1 }], 600);
    expect(pts[0]).toBeCloseTo(0, 12);
    expect(pts[4]).toBeCloseTo(4 / 30, 12);
  });

  it('applies an empty edit as a presentation delay', () => {
    const pts = buildPtsTable(cfr(3, 1000), 30000, [
      { segment_duration: 300, media_time: -1 }, // 0.5 s at movie timescale 600
      { segment_duration: 0, media_time: 0, media_rate_integer: 1 },
    ], 600);
    expect(pts[0]).toBeCloseTo(0.5, 12);
    expect(pts[2]).toBeCloseTo(0.5 + 2 / 30, 12);
  });

  it('drops frames trimmed off by the edit list', () => {
    const pts = buildPtsTable(cfr(10, 1000), 30000, [{ segment_duration: 600 * 0.1, media_time: 3000, media_rate_integer: 1 }], 600);
    // Window [0.1 s, 0.2 s) of media → frames 3,4,5 → PTS 0, 1/30, 2/30
    expect(pts).toHaveLength(3);
    expect(pts[0]).toBeCloseTo(0, 12);
  });
});

describe('variable frame rate', () => {
  it('times come from PTS, not frameIndex / fps', () => {
    // Phone VFR clip: ~30 fps with irregular durations (in a 90 kHz timescale).
    const durs = [3000, 3000, 3300, 2700, 6000, 3000, 3000, 2400, 3600, 3000, 4500, 3000];
    let t = 0;
    const samples = durs.map((d) => {
      const s = { dts: t, cts: t, duration: d };
      t += d;
      return s;
    });
    const pts = buildPtsTable(samples, 90000);
    expect(isVariableFrameRate(pts)).toBe(true);
    const fps = nominalFps(pts);
    expect(fps).toBeCloseTo(30, 0);
    const elapsed = elapsedBetweenFrames(pts, 2, 11, 1);
    const truth = durs.slice(2, 11).reduce((a, b) => a + b, 0) / 90000;
    expect(elapsed).toBeCloseTo(truth, 12);
    // The naive index / fps answer is measurably wrong here.
    expect(Math.abs((11 - 2) / fps - truth)).toBeGreaterThan(0.01);
  });

  it('seek target is the midpoint of PTS[n] and PTS[n+1] and maps back to frame n', () => {
    const pts = [0, 0.033, 0.07, 0.1, 0.2];
    for (let n = 0; n < pts.length; n++) {
      const s = seekTimeForFrame(pts, n);
      if (n < pts.length - 1) expect(s).toBeCloseTo((pts[n] + pts[n + 1]) / 2, 12);
      expect(frameIndexAtTime(pts, s)).toBe(n);
    }
  });

  it('frameIndexAtTime returns the frame on screen at an exact PTS', () => {
    const pts = [0, 1 / 30, 2 / 30];
    expect(frameIndexAtTime(pts, 1 / 30)).toBe(1);
    expect(frameIndexAtTime(pts, 1 / 30 - 1e-6)).toBe(0);
  });
});

describe('rVFC offset correction', () => {
  const pts = Array.from({ length: 100 }, (_, i) => i / 30);
  it('finds a constant sub-frame offset', () => {
    const media = pts.slice(0, 10).map((p) => p + 0.012);
    expect(estimatePtsOffset(pts, media)).toBeCloseTo(0.012, 6);
  });
  it('finds an offset larger than one frame when anchored on the first frame after load', () => {
    const media = pts.slice(0, 10).map((p) => p + 2 / 30 + 0.004);
    expect(estimatePtsOffset(pts, media, true)).toBeCloseTo(2 / 30 + 0.004, 6);
  });
  it('without the frame-0 anchor, whole-frame offsets are ambiguous: smallest consistent offset', () => {
    const media = pts.slice(5, 15).map((p) => p + 2 / 30 + 0.004);
    expect(estimatePtsOffset(pts, media)).toBeCloseTo(0.004, 6);
  });
  it('snaps to zero when aligned', () => {
    expect(estimatePtsOffset(pts, pts.slice(0, 8))).toBe(0);
  });
});

describe('slow motion', () => {
  it('converts video time to real time', () => {
    expect(slowMoFactor(240, 30)).toBe(8);
    expect(slowMoFactor(120, 30)).toBe(4);
    expect(toRealTime(8, 8)).toBe(1);
  });
  it('auto-detects real-time high-fps files and asks otherwise', () => {
    expect(detectSlowMo(240)).toEqual({ factor: 1, ask: false });
    expect(detectSlowMo(120)).toEqual({ factor: 1, ask: false });
    expect(detectSlowMo(59.94).ask).toBe(true);
    expect(detectSlowMo(30).ask).toBe(true);
  });
  it('per-mark uncertainty is one frame at the true capture rate', () => {
    // 240 fps captured, played at 30 fps: each video frame = 1/30 s of video = 1/240 s of real time.
    expect(markUncertaintyS(1 / 30, 8)).toBeCloseTo(1 / 240, 12);
  });
});

describe('uncertainty and display precision', () => {
  it('combines start and finish uncertainties by root-sum-square', () => {
    expect(combineUncertainty(0.03, 0.04)).toBeCloseTo(0.05, 12);
  });
  it('never displays more decimals than the measurement supports', () => {
    const u30 = combineUncertainty(1 / 30, 1 / 30); // 0.047
    expect(formatTimeWithUncertainty(10.468, u30).text).toBe('10.47 ±0.05');
    const u240 = combineUncertainty(1 / 240, 1 / 240); // 0.0059
    expect(formatTimeWithUncertainty(10.4683, u240).text).toBe('10.468 ±0.006');
    expect(formatTimeWithUncertainty(10.468, 0.12).text).toBe('10.5 ±0.2');
    expect(decimalsFor(1 / 30)).toBe(2);
    expect(decimalsFor(0.0001)).toBe(3); // capped at 3
  });
});

describe('sub-frame crossing interpolation', () => {
  it('interpolates linearly between the frames either side of the line', () => {
    // Torso 30 cm before the line at t = 1.000, 10 cm past it at t = 1.0333 → crosses 3/4 of the way.
    expect(interpolateCrossing(1, -0.3, 1 + 1 / 30, 0.1)).toBeCloseTo(1 + 0.75 / 30, 12);
  });
  it('finds the first crossing in a series', () => {
    const v = 9.5;
    const tCross = 0.4321;
    const series = Array.from({ length: 30 }, (_, i) => ({ t: i / 60, a: v * (i / 60 - tCross) }));
    expect(findCrossing(series)).toBeCloseTo(tCross, 10);
  });
});
