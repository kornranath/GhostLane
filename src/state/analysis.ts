// Turns a clip's marks into results. Pure functions over engine modules (no DOM), unit-tested.

import type { Athlete, ClipSetup, Confidence, CurvePoint, Run, RunnerDraft, SprintModelParams } from '../types';
import { SCHEMA_VERSION } from '../types';
import { computeSplits, runStats, splitDistances, type RunStats, type Split } from '../engine/kinematics';
import { curveFromModel, fitSprintModel, modelD, solveTargetModel, tauFromHistory, DEFAULT_TAU_S } from '../engine/sprintModel';
import { combineUncertainty, formatTimeWithUncertainty, localFrameInterval, type FormattedTime } from '../engine/timing';
import { steadyCurve, type Ghost } from '../engine/ghost';
import type { GroundCamera } from '../render/groundGhost';
import { measureRun, type MappingKind } from '../engine/measure';
import type { TrackingData } from '../engine/trackingPipeline';
import { focalFromHfov } from '../engine/cameraModel';
import { sampleCurve } from '../engine/kinematics';
import type { CalibrationLine } from '../types';

export type ResultMethod = 'model-from-total' | 'model-from-anchors' | 'tracked';

export interface TrackedDetails {
  /** The lines alone left the middle of the race open, and a typical speed curve filled it in: not a measurement. */
  leansOnModel: boolean;
  mapping: MappingKind;
  cameraMode: 'tripod' | 'pan' | 'fallback';
  distanceSigmaM: number;
  trackCoverage: number;
  /** Mapped torso samples (t since start, d) behind the curve. */
  samples: { t: number; d: number }[];
  finishSuggestion: number | null;
  finishSubFrame: boolean;
  /** What is wrong with the start or finish mark (also in the result's warnings). */
  markWarnings: string[];
  /** See MeasureResult.startShiftM. */
  startShiftM: number;
  /** See MeasureResult.finishMarkOffS. */
  finishMarkOffS: number | null;
  /** Solved moving camera, for drawing on the track. Holds functions: recomputed, never stored. */
  trackCamera: GroundCamera | null;
  /** Where t = 0 lies in the video's time. */
  t0VideoS: number;
}

export interface RunnerResult {
  totalTimeS: number;
  uncertaintyS: number;
  formatted: FormattedTime;
  method: ResultMethod;
  model: SprintModelParams;
  curve: CurvePoint[];
  splits: Split[];
  stats: RunStats;
  /** Confidence of the estimated splits / speeds (the total time itself is a direct measurement). */
  confidence: Confidence;
  tauSource: 'history' | 'default' | 'fitted';
  tracked?: TrackedDetails;
  anchorTimes: { distanceM: number; tS: number }[];
  warnings: string[];
}

export interface ResultInput {
  /** Video-time PTS table (frameTime(n) may refine it in observed mode). */
  pts: readonly number[];
  frameTime: (n: number) => number;
  runner: RunnerDraft;
  setup: ClipSetup;
  /** τ values from the athlete's previous fitted runs. */
  historyTaus: number[];
}

/** Elapsed real time of frame n since the runner's start mark. */
export function realTimeSinceStart(input: Pick<ResultInput, 'frameTime' | 'setup'>, startFrame: number, n: number): number {
  return (input.frameTime(n) - input.frameTime(startFrame)) / input.setup.slowMoFactor;
}

export function computeRunnerResult(input: ResultInput): RunnerResult | null {
  const { runner, setup, pts } = input;
  if (runner.startFrame === null || runner.finishFrame === null) return null;
  if (runner.finishFrame <= runner.startFrame) return null;
  const D = setup.event.distanceM;
  const st = setup.event.startType;
  const T = realTimeSinceStart(input, runner.startFrame, runner.finishFrame);
  const sigStart = localFrameInterval(pts, runner.startFrame) / setup.slowMoFactor;
  const sigFinish = localFrameInterval(pts, runner.finishFrame) / setup.slowMoFactor;
  const unc = combineUncertainty(sigStart, sigFinish);
  const warnings: string[] = [];

  const anchorTimes = runner.anchors
    .filter((a) => a.frame > runner.startFrame! && a.frame < runner.finishFrame! && a.distanceM > 0 && a.distanceM < D)
    .map((a) => ({ distanceM: a.distanceM, tS: realTimeSinceStart(input, runner.startFrame!, a.frame) }))
    .sort((a, b) => a.tS - b.tS);

  let model: SprintModelParams;
  let method: ResultMethod = 'model-from-total';
  let tauSource: RunnerResult['tauSource'] = input.historyTaus.length ? 'history' : 'default';
  const tau = st === 'flying' ? DEFAULT_TAU_S : tauFromHistory(input.historyTaus);

  if (anchorTimes.length > 0) {
    const points = [...anchorTimes.map((a) => ({ t: a.tS, d: a.distanceM })), { t: T, d: D }];
    try {
      const fit = fitSprintModel(points, st, { fatigue: false, ...(st === 'flying' && anchorTimes.length < 2 ? { fixedTau: 1 } : {}) });
      const worst = Math.max(...points.map((p) => Math.abs(modelD(fit.params, st, p.t) - p.d)));
      if (worst < 0.5 && fit.params.vmax > 0) {
        model = fit.params;
        method = 'model-from-anchors';
        tauSource = 'fitted';
      } else {
        warnings.push('Anchors are inconsistent with a sprint curve; check the anchor frames and distances.');
        model = solveTargetModel(D, T, st, tau).params;
      }
    } catch {
      model = solveTargetModel(D, T, st, tau).params;
    }
  } else {
    const sol = solveTargetModel(D, T, st, tau);
    model = sol.params;
    if (sol.warning) warnings.push(sol.warning);
  }

  const curve = curveFromModel(model, st, T);
  const splits = computeSplits(curve, splitDistances(D, anchorTimes.map((a) => a.distanceM)), [...anchorTimes.map((a) => a.distanceM), D]);
  // Direct splits use the measured crossing times exactly (the model passes within mm of them).
  for (const s of splits) {
    const a = anchorTimes.find((x) => Math.abs(x.distanceM - s.distanceM) < 1e-6);
    if (a) s.timeS = a.tS;
    if (Math.abs(s.distanceM - D) < 1e-6) s.timeS = T;
  }
  let prevT = 0;
  let prevD = 0;
  for (const s of splits) {
    s.segmentS = s.timeS - prevT;
    s.segmentSpeedMps = s.segmentS > 0 ? (s.distanceM - prevD) / s.segmentS : 0;
    prevT = s.timeS;
    prevD = s.distanceM;
  }
  const stats = runStats(curve, D, T);
  const confidence: Confidence = method === 'model-from-anchors' && anchorTimes.length >= 2 ? 'medium' : 'low';
  return {
    totalTimeS: T,
    uncertaintyS: unc,
    formatted: formatTimeWithUncertainty(T, unc),
    method,
    model,
    curve,
    splits,
    stats,
    confidence,
    tauSource,
    anchorTimes,
    warnings,
  };
}

export interface TrackedInput extends ResultInput {
  tracking: TrackingData;
  calibration: CalibrationLine[];
  athleteHeightM: number;
  width: number;
  /** Frame height in pixels (portrait clips need it; default 16:9). */
  height?: number;
}

/** Tracked measurement (M3). Falls back to null when tracking cannot produce a curve. */
export function computeTrackedResult(input: TrackedInput): RunnerResult | null {
  const { runner, setup } = input;
  if (runner.startFrame === null || runner.finishFrame === null || runner.finishFrame <= runner.startFrame) return null;
  const m = measureRun({
    pts: input.pts,
    frameTime: input.frameTime,
    setup,
    tracking: input.tracking,
    edits: { manual: runner.keyframes ?? [], deleted: runner.deletedFrames ?? [] },
    startFrame: runner.startFrame,
    finishFrame: runner.finishFrame,
    finishByMark: runner.finishByMark,
    anchors: runner.anchors,
    lines: input.calibration,
    athleteHeightM: input.athleteHeightM,
    f: focalFromHfov(input.width),
    cx: input.width / 2,
    height: input.height,
  });
  if (!m) return null;
  return {
    totalTimeS: m.totalTimeS,
    uncertaintyS: m.uncertaintyS,
    formatted: m.formatted,
    method: 'tracked',
    model: m.model,
    curve: m.curve,
    splits: m.splits,
    stats: m.stats,
    confidence: m.confidence,
    tauSource: 'fitted',
    anchorTimes: m.anchorTimes,
    warnings: m.warnings,
    tracked: {
      mapping: m.mapping,
      cameraMode: m.cameraMode,
      distanceSigmaM: m.distanceSigmaM,
      trackCoverage: m.trackCoverage,
      samples: m.samples,
      finishSuggestion: m.finishSuggestion,
      finishSubFrame: m.finishSubFrame,
      markWarnings: m.markWarnings,
      startShiftM: m.startShiftM,
      finishMarkOffS: m.finishMarkOffS,
      trackCamera: m.trackCamera,
      t0VideoS: m.t0VideoS,
      leansOnModel: m.splitLabel === 'model est.',
    },
  };
}

export interface SourceInfo {
  fileName: string;
  fingerprint: string;
  fileFps: number;
  isDemo: boolean;
}

export function buildRun(id: string, athleteId: string, result: RunnerResult, setup: ClipSetup, src: SourceInfo, extra: { steps?: number; reactionS?: number } = {}): Run {
  return {
    id,
    athleteId,
    event: { ...setup.event },
    recordedAt: Date.now(),
    totalTimeS: result.totalTimeS,
    uncertaintyS: result.uncertaintyS,
    confidence: result.confidence,
    curve: result.curve,
    model: result.model,
    anchors: [...result.anchorTimes, { distanceM: setup.event.distanceM, tS: result.totalTimeS }],
    method: result.method,
    source: {
      fileName: src.fileName,
      fingerprint: src.fingerprint,
      captureFps: setup.captureFps,
      slowMoFactor: setup.slowMoFactor,
      cameraMode: result.tracked?.cameraMode ?? 'fallback',
    },
    tags: [],
    steps: extra.steps,
    reactionS: extra.reactionS,
    isDemo: src.isDemo || undefined,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: Date.now(),
  };
}

export interface PRComparison {
  isNewPR: boolean;
  /** The difference is smaller than the combined measurement uncertainty of the two times. */
  withinUncertainty: boolean;
  combinedUncertaintyS: number | null;
  firstPR: boolean;
  improvementS: number | null;
  text: string;
}

/** A run is a new PR when it beats the PR for the exact event (distance and start type), or none exists. */
export function comparePR(totalTimeS: number, uncertaintyS: number, prRun: Run | null): PRComparison {
  if (!prRun) return { isNewPR: true, withinUncertainty: false, combinedUncertaintyS: null, firstPR: true, improvementS: null, text: 'First recorded time for this event' };
  const diff = totalTimeS - prRun.totalTimeS;
  const dec = formatTimeWithUncertainty(totalTimeS, Math.max(uncertaintyS, prRun.uncertaintyS)).decimals;
  const prTxt = formatTimeWithUncertainty(prRun.totalTimeS, Math.max(uncertaintyS, prRun.uncertaintyS)).value;
  const d = `${diff < 0 ? '−' : '+'}${Math.abs(diff).toFixed(dec)} s vs ${prTxt}`;
  const comb = combineUncertainty(uncertaintyS, prRun.uncertaintyS);
  return { isNewPR: diff < 0, withinUncertainty: Math.abs(diff) < comb, combinedUncertaintyS: comb, firstPR: false, improvementS: -diff, text: d };
}

export function ghostFromRun(run: Run, athlete: Athlete | undefined, color: string, label: string, id = run.id): Ghost {
  return {
    id,
    label,
    color,
    curve: steadyCurve(run.curve, run.event.distanceM),
    distanceM: run.event.distanceM,
    finishTimeS: run.totalTimeS,
    startType: run.event.startType,
    heightM: athlete?.heightM ?? 1.75,
  };
}

const steady = new WeakMap<CurvePoint[], CurvePoint[]>();
/** The measured curve the way ghosts are drawn: a gap between two runs must not shiver because one of them does. */
function steadyOf(result: RunnerResult, distanceM: number): CurvePoint[] {
  let c = steady.get(result.curve);
  if (!c) steady.set(result.curve, (c = steadyCurve(result.curve, distanceM)));
  return c;
}

/** Runner's estimated distance at real time t since start (M2: "model est."). It is D at the finish: a model fitted to
 *  anchors misses the line by a few centimetres, and the live gap would then end on another time than the results. */
export function runnerDistanceAt(result: RunnerResult, setup: ClipSetup, t: number): number {
  if (t <= 0) return setup.event.startType === 'flying' ? modelD(result.model, 'flying', t) : 0;
  if (t <= result.totalTimeS) return sampleCurve(steadyOf(result, setup.event.distanceM), t).d;
  // After the finish, continue at the finish speed (only used for gap display shortly after).
  const vEnd = result.curve[result.curve.length - 1].v;
  return setup.event.distanceM + vEnd * (t - result.totalTimeS);
}
