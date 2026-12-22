// From tracking data to a measured run (brief §4.3–§4.5). Pure TS.
//
// Distance mapping, best first:
//   1. tripod + ≥3 placed lines  → exact 1D projective map along the runner's lane
//   2. tripod or pan             → camera model least squares (anchors hard, upright heights soft, priors)
//   3. pan estimation failed     → runner-relative fallback, rescaled through every anchor
// Event times: first movement = midpoint of the frame interval before the first moving frame (unbiased);
// line crossings are sub-frame interpolated from the torso's mapped position.

import type { CalibrationLine, ClipSetup, Confidence, CurvePoint, SprintModelParams } from '../types';
import { fitProjective1D, runnerRelativeDistance, sFromScreenX, solveCamera, type AnchorObservation, type CameraParams, type CameraSolveResult, type HeightObservation } from './cameraModel';
import { buildTorsoSeries, mergeKeyframes, type KeyframeEdits, type TorsoSeries } from './keyframes';
import { computeSplits, enforceMonotone, pchip, plausibilityFlags, runStats, sampleCurve, savitzkyGolay, splitDistances, type RunStats, type Split } from './kinematics';
import { fitSprintModel, modelV } from './sprintModel';
import { combineUncertainty, findCrossing, formatTimeWithUncertainty, localFrameInterval, type FormattedTime } from './timing';
import { panAt, type TrackingData } from './trackingPipeline';

export type MappingKind = 'projective-lines' | 'camera-tripod' | 'camera-pan' | 'runner-relative';

export interface MeasureInput {
  pts: readonly number[];
  frameTime: (n: number) => number;
  setup: ClipSetup;
  tracking: TrackingData;
  edits: KeyframeEdits;
  startFrame: number;
  finishFrame: number;
  anchors: { distanceM: number; frame: number }[];
  /** Placed calibration lines with distances already resolved (start = 0, finish = D). */
  lines: CalibrationLine[];
  athleteHeightM: number;
  f: number;
  cx: number;
  /** Upright box height ÷ standing height (default 0.9). */
  postureFactor?: number;
}

export interface MeasuredRun {
  method: 'tracked';
  mapping: MappingKind;
  cameraMode: 'tripod' | 'pan' | 'fallback';
  totalTimeS: number;
  uncertaintyS: number;
  formatted: FormattedTime;
  /** Real time (s) of t = 0 in the video's timeline, and of the finish crossing. */
  t0VideoS: number;
  finishVideoS: number;
  finishSubFrame: boolean;
  /** Suggested finish frame: first frame after the measured crossing. */
  finishSuggestion: number | null;
  curve: CurvePoint[];
  /** Raw mapped samples (t since start, d), for the chart. */
  samples: { t: number; d: number }[];
  model: SprintModelParams;
  splits: Split[];
  stats: RunStats;
  anchorTimes: { distanceM: number; tS: number }[];
  confidence: Confidence;
  camera: CameraParams | null;
  solve: Pick<CameraSolveResult, 'anchorRmsM' | 'heightRmsRel'> | null;
  trackCoverage: number;
  /** Largest 1σ distance uncertainty along the run from the camera solve (0 for exact line maps). */
  distanceSigmaM: number;
  warnings: string[];
}

const lineX = (l: CalibrationLine) => (Number.isFinite(l.far.x) ? 0.5 * (l.near.x + l.far.x) : l.near.x);

export function measureRun(inp: MeasureInput): MeasuredRun | null {
  const { setup, tracking, pts } = inp;
  const slow = setup.slowMoFactor;
  const D = setup.event.distanceM;
  const st = setup.event.startType;
  const warnings: string[] = [];
  const merged = mergeKeyframes(tracking.points, inp.edits, inp.frameTime);
  const series = buildTorsoSeries(merged);
  if (!series) return null;
  const vt = (f: number) => inp.frameTime(f);
  const frameMid = (f: number) => 0.5 * (vt(Math.max(0, f - 1)) + vt(f));
  const panOf = (tVideo: number) => (tracking.panStatus === 'tripod' ? 0 : panAt(tracking.pans, tVideo).pan);

  // ---------- Anchors ----------
  const lines = inp.lines.filter((l) => Number.isFinite(l.near.x));
  const lineFor = (d: number) => lines.find((l) => Math.abs(l.distanceM - d) < 1e-6);
  const anchorObs: AnchorObservation[] = [];
  const anchorDistances = new Set<number>();
  const addLine = (l: CalibrationLine) => {
    anchorObs.push({ pan: panOf(vt(l.frame ?? inp.startFrame)), x: lineX(l), distanceM: l.distanceM });
    anchorDistances.add(l.distanceM);
  };
  lines.forEach(addLine);
  const torsoAnchor = (frame: number, distanceM: number) => {
    const t = frameMid(frame);
    anchorObs.push({ pan: panOf(t), x: series.x(t), distanceM });
    anchorDistances.add(distanceM);
  };
  if (!lineFor(0)) {
    torsoAnchor(inp.startFrame, 0);
    if (st !== 'flying') warnings.push('Start line not placed: assuming the torso is on the line at first movement (can be ~0.4 m out).');
  }
  if (!lineFor(D)) torsoAnchor(inp.finishFrame, D);
  for (const a of inp.anchors) if (!lineFor(a.distanceM) && a.distanceM > 0 && a.distanceM < D) torsoAnchor(a.frame, a.distanceM);

  // ---------- Distance mapping ----------
  let mapping: MappingKind;
  let sOf: (tVideo: number) => number;
  let camera: CameraParams | null = null;
  let solve: MeasuredRun['solve'] = null;
  let solveConfidence: Confidence = 'high';
  let sigmaS: ((x: number, pan: number) => number) | null = null;
  const t0Guess = frameMid(inp.startFrame);
  const distinctLines = new Set(lines.map((l) => l.distanceM));

  if (tracking.panStatus === 'tripod' && distinctLines.size >= 3) {
    mapping = 'projective-lines';
    const map = fitProjective1D(lines.map((l) => ({ s: l.distanceM, x: lineX(l) })));
    sOf = (t) => map.toS(series.x(t));
  } else if (tracking.panStatus !== 'failed') {
    const heights: HeightObservation[] = [];
    for (const s of merged) {
      if (s.manual || s.h === null) continue;
      const tr = (s.t - t0Guess) / slow;
      if (st !== 'flying' && tr < 2.0) continue; // drive phase: crouched, looks too far away
      heights.push({ pan: panOf(s.t), x: s.x, hPx: s.h, t: s.t / slow });
    }
    try {
      const res = solveCamera({
        f: inp.f,
        cx: inp.cx,
        anchors: anchorObs,
        heights,
        athleteHeightM: inp.athleteHeightM,
        postureFactor: inp.postureFactor,
        mode: tracking.panStatus === 'tripod' ? 'tripod' : 'pan',
        cameraPosition: setup.cameraPosition,
        segmentStartM: 0,
        segmentEndM: D,
      });
      camera = res.cam;
      solve = { anchorRmsM: res.anchorRmsM, heightRmsRel: res.heightRmsRel };
      solveConfidence = res.confidence;
      sigmaS = res.sigmaS;
      mapping = tracking.panStatus === 'tripod' ? 'camera-tripod' : 'camera-pan';
      const cam = res.cam;
      sOf = (t) => sFromScreenX(cam, series.x(t), panOf(t));
    } catch (e) {
      warnings.push(`Camera solve failed (${e instanceof Error ? e.message : e}); using the runner-relative fallback.`);
      mapping = 'runner-relative';
      sOf = runnerRelative(inp, series, merged, t0Guess, warnings);
    }
  } else {
    mapping = 'runner-relative';
    warnings.push('Camera motion could not be estimated (low texture, shaky, or the camera moved alongside). Distances come from the runner’s apparent motion, rescaled through the marked lines.');
    sOf = runnerRelative(inp, series, merged, t0Guess, warnings);
  }

  // ---------- Events ----------
  const analysed = merged.map((s) => s.t);
  const crossingTime = (distanceM: number, nearFrame: number): number | null => {
    const tn = vt(nearFrame);
    const near = analysed.filter((t) => Math.abs(t - tn) <= 0.35 * slow);
    if (near.length < 2) return null;
    return findCrossing(near.map((t) => ({ t, a: sOf(t) - distanceM })));
  };
  let t0: number;
  if (st === 'flying') {
    const c = crossingTime(0, inp.startFrame);
    t0 = c ?? t0Guess;
  } else t0 = t0Guess;
  const cF = crossingTime(D, inp.finishFrame);
  const finishSubFrame = cF !== null && !!lineFor(D);
  const tF = cF ?? frameMid(inp.finishFrame);
  const T = (tF - t0) / slow;
  if (!(T > 0)) return null;
  const finishSuggestion = cF !== null ? pts.findIndex((p) => p >= cF) : null;

  const anchorTimes: { distanceM: number; tS: number }[] = [];
  for (const d of [...anchorDistances].filter((d) => d > 0 && d < D)) {
    const nearF = inp.anchors.find((a) => Math.abs(a.distanceM - d) < 1e-6)?.frame ?? lineFor(d)?.frame ?? null;
    const guess = nearF ?? estimateFrameAt(sOf, analysed, d, pts);
    if (guess === null) continue;
    const c = crossingTime(d, guess);
    if (c !== null) anchorTimes.push({ distanceM: d, tS: (c - t0) / slow });
  }

  // ---------- Curve ----------
  // Use everything tracked around the run (sampling keeps ~1 s either side) so the smoothed velocity at
  // the start and finish is an interior estimate, not a noisy filter edge.
  const lo = t0 - 1.0 * slow;
  const hi = tF + 1.0 * slow;
  const raw = merged.filter((s) => s.t >= lo && s.t <= hi).map((s) => ({ t: (s.t - t0) / slow, d: sOf(s.t) }));
  if (raw.length < 4) return null;
  const curveSm = smoothCurve(raw, T, D);
  const fitPts = raw.filter((p) => p.t >= 0 && p.t <= T);
  const d0 = curveSm[0].d;
  let model: SprintModelParams;
  try {
    model = fitSprintModel(fitPts.map((p) => ({ t: p.t, d: p.d - d0 })), st).params;
  } catch {
    model = { vmax: D / T, tau: 1.2, c: 0 };
  }
  // Drive phase (blocks/standing): a 1 s smoothing window cannot follow 0 → 6 m/s in the first second, so
  // the speed there blends from the sprint model fitted to these measured distances (v = 0 at t = 0) into
  // the smoothed measurement by t = 1.5 s. Distances are untouched.
  const BLEND_S = 1.5;
  const curve = st === 'flying' ? curveSm : curveSm.map((p) => {
    if (p.t >= BLEND_S) return p;
    const w = 0.5 * (1 + Math.cos((Math.PI * Math.max(0, p.t)) / BLEND_S));
    return { ...p, v: w * modelV(model, st, p.t) + (1 - w) * p.v };
  });
  const direct = [...anchorTimes.map((a) => a.distanceM), D];
  const splits = computeSplits(curve, splitDistances(D, anchorTimes.map((a) => a.distanceM)), direct);
  for (const s of splits) {
    const a = anchorTimes.find((x) => Math.abs(x.distanceM - s.distanceM) < 1e-6);
    if (a) s.timeS = a.tS;
    if (Math.abs(s.distanceM - D) < 1e-6) s.timeS = T;
  }
  let pt = 0;
  let pd = 0;
  for (const s of splits) {
    s.segmentS = s.timeS - pt;
    s.segmentSpeedMps = s.segmentS > 0 ? (s.distanceM - pd) / s.segmentS : 0;
    pt = s.timeS;
    pd = s.distanceM;
  }
  const stats = runStats(curve, D, T);
  const flags = plausibilityFlags(curve);
  if (flags.length) warnings.push(`Physically implausible values at ${flags.length} points (speed > 13 m/s or |a| > 10 m/s²): check the torso keyframes.`);

  // ---------- Confidence ----------
  const baseFrames = tracking.pans.length ? tracking.pans.map((p) => p.frame) : tracking.framesAnalysed;
  const inRange = baseFrames.filter((f) => vt(f) >= t0 && vt(f) <= tF);
  const trackedSet = new Set(merged.map((s) => s.frame));
  const trackCoverage = inRange.length ? inRange.filter((f) => trackedSet.has(f)).length / inRange.length : 0;
  let distanceSigmaM = 0;
  if (sigmaS) {
    const sig = sigmaS;
    for (const s of merged) if (s.t >= t0 && s.t <= tF) distanceSigmaM = Math.max(distanceSigmaM, sig(s.x, panOf(s.t)));
  }
  const rank: Record<Confidence, number> = { high: 2, medium: 1, low: 0 };
  let conf = 2;
  if (mapping === 'runner-relative') conf = Math.min(conf, distinctLines.size >= 3 ? 1 : 0);
  if (mapping === 'camera-tripod' || mapping === 'camera-pan') conf = Math.min(conf, rank[solveConfidence]);
  if (mapping === 'camera-pan' && tracking.panSpreadRad > 0.004) conf = Math.min(conf, 1);
  if (distanceSigmaM > 0.2) conf = Math.min(conf, 1);
  if (distanceSigmaM > 0.6) conf = 0;
  if (trackCoverage < 0.8) conf = Math.min(conf, 1);
  if (trackCoverage < 0.5) conf = 0;
  if (flags.length) conf = Math.min(conf, 0);
  const confidence: Confidence = conf === 2 ? 'high' : conf === 1 ? 'medium' : 'low';

  const unc = combineUncertainty(localFrameInterval(pts, inp.startFrame) / slow, localFrameInterval(pts, inp.finishFrame) / slow);
  return {
    method: 'tracked',
    mapping,
    cameraMode: mapping === 'runner-relative' ? 'fallback' : tracking.panStatus === 'tripod' ? 'tripod' : 'pan',
    totalTimeS: T,
    uncertaintyS: unc,
    formatted: formatTimeWithUncertainty(T, unc),
    t0VideoS: t0,
    finishVideoS: tF,
    finishSubFrame,
    finishSuggestion: finishSuggestion !== null && finishSuggestion >= 0 ? finishSuggestion : null,
    curve,
    samples: raw,
    model,
    splits,
    stats,
    anchorTimes,
    confidence,
    camera,
    solve,
    trackCoverage,
    distanceSigmaM,
    warnings,
  };
}

function estimateFrameAt(sOf: (t: number) => number, analysed: number[], d: number, pts: readonly number[]): number | null {
  for (let i = 1; i < analysed.length; i++) {
    if (sOf(analysed[i - 1]) < d && sOf(analysed[i]) >= d) return pts.findIndex((p) => p >= analysed[i]);
  }
  return null;
}

function runnerRelative(inp: MeasureInput, series: TorsoSeries, merged: ReturnType<typeof mergeKeyframes>, t0: number, warnings: string[]): (t: number) => number {
  const frames = merged.filter((s) => s.h !== null).map((s) => ({ t: s.t, x: s.x, hPx: s.h! }));
  const xs0 = series.x(inp.frameTime(inp.startFrame));
  const xs1 = series.x(inp.frameTime(inp.finishFrame));
  const dir: 1 | -1 = xs1 >= xs0 ? 1 : -1;
  const anchors = [
    { t: t0, distanceM: 0 },
    { t: 0.5 * (inp.frameTime(Math.max(0, inp.finishFrame - 1)) + inp.frameTime(inp.finishFrame)), distanceM: inp.setup.event.distanceM },
    ...inp.anchors.map((a) => ({ t: 0.5 * (inp.frameTime(Math.max(0, a.frame - 1)) + inp.frameTime(a.frame)), distanceM: a.distanceM })),
  ];
  if (frames.length < 3) {
    warnings.push('Too few tracked boxes for the runner-relative fallback.');
    return () => NaN;
  }
  const rr = runnerRelativeDistance(frames, anchors, inp.athleteHeightM, dir);
  const f = pchip(rr.map((p) => p.t), rr.map((p) => p.d));
  return (t) => f(t);
}

/**
 * §4.5 clean-up: non-decreasing, uniform 100 Hz, Savitzky–Golay smoothing, velocity from the smoothed
 * curve. Cropped to [0, T] and nudged (linearly in time, cm-level) so d(T) = D exactly, keeping the record
 * consistent with the measured finish time.
 */
export function smoothCurve(raw: { t: number; d: number }[], T: number, D: number): CurvePoint[] {
  const pts = [...raw].sort((a, b) => a.t - b.t);
  const ts: number[] = [];
  const ds: number[] = [];
  for (const p of pts) {
    if (!Number.isFinite(p.d)) continue;
    if (ts.length && p.t <= ts[ts.length - 1] + 1e-9) continue;
    ts.push(p.t);
    ds.push(p.d);
  }
  const mono = enforceMonotone(ds);
  const f = pchip(ts, mono);
  const hz = 100;
  const tStart = Math.min(ts[0], 0);
  const tEnd = Math.max(ts[ts.length - 1], T);
  const grid: number[] = [];
  for (let t = tStart; t <= tEnd + 1e-9; t += 1 / hz) grid.push(t);
  const d = grid.map((t) => f(t));
  const dSm = enforceMonotone(savitzkyGolay(d, Math.round(0.3 * hz) | 1, 3, 0, 1 / hz));
  // Velocity: a sprint's speed curve is smooth on a ~1 s scale; a wide window keeps tracking noise from
  // inflating the peak (the maximum of a noisy curve is biased upward). Order 2 = local slope at the centre,
  // ~2× less noise than order 3; its bias (≈ W²·d‴/40) is under 0.04 m/s after the first 2 s.
  const v = savitzkyGolay(dSm, Math.round(1.0 * hz) | 1, 2, 1, 1 / hz).map((x) => Math.max(0, x));
  const full: CurvePoint[] = grid.map((t, i) => ({ t, d: dSm[i], v: v[i] }));
  const out: CurvePoint[] = [];
  const n = Math.floor(T * hz + 1e-9);
  for (let i = 0; i <= n; i++) out.push(sampleCurve(full, i / hz));
  if (out[out.length - 1].t < T - 1e-9) out.push(sampleCurve(full, T));
  const err = D - out[out.length - 1].d;
  return out.map((p) => ({ t: p.t, d: p.d + err * (p.t / T), v: p.v }));
}
