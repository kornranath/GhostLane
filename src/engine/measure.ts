// From tracking data to a measured run (brief §4.3–§4.5). Pure TS.
//
// Distance mapping, best first:
//   1. tripod + ≥3 placed lines  → exact 1D projective map along the runner's lane
//   2. tripod or pan             → camera model least squares (anchors hard, upright heights soft, priors)
//      A panning camera with a solved path uses the full 3D camera (trackCamera.ts); without one, the 1D pan model.
//   3. pan estimation failed     → runner-relative fallback, rescaled through every anchor
// Event times: first movement = midpoint of the frame interval before the first moving frame (unbiased);
// line crossings are sub-frame interpolated from the torso's mapped position.

import { median } from './numeric';
import type { CalibrationLine, ClipSetup, Confidence, CurvePoint, SprintModelParams } from '../types';
import { fitProjective1D, runnerRelativeDistance, sFromScreenX, solveCamera, type AnchorObservation, type CameraParams, type CameraSolveResult, type HeightObservation } from './cameraModel';
import { buildTorsoSeries, mergeKeyframes, rejectOutliers, type KeyframeEdits, type TorsoSample, type TorsoSeries } from './keyframes';
import { computeSplits, enforceMonotone, pchip, plausibilityFlags, runStats, sampleCurve, savitzkyGolay, splitDistances, type RunStats, type Split } from './kinematics';
import { fitSprintModel, modelV } from './sprintModel';
import { combineUncertainty, findCrossing, formatTimeWithUncertainty, localFrameInterval, nearestIndex, type FormattedTime } from './timing';
import { START_TORSO_M, START_TORSO_SIGMA_M, isStub, solveTrackCamera, type PaintedLane, type TorsoMark, type TrackCamera, type TrackCameraInput, type TrackCameraResult } from './trackCamera';
import { I3 } from './cameraPath';
import { shownClock } from './sampling';
import { panAt, type PoseSample, type TrackingData } from './trackingPipeline';

export type MappingKind = 'projective-lines' | 'camera-tripod' | 'camera-pan' | 'runner-relative';

export interface MeasureInput {
  pts: readonly number[];
  frameTime: (n: number) => number;
  setup: ClipSetup;
  tracking: TrackingData;
  edits: KeyframeEdits;
  startFrame: number;
  finishFrame: number;
  /** Time to the marked finish frame even where the track shows the torso crossing elsewhere. */
  finishByMark?: boolean;
  anchors: { distanceM: number; frame: number }[];
  /** Placed calibration lines with distances already resolved (start = 0, finish = D). */
  lines: CalibrationLine[];
  athleteHeightM: number;
  f: number;
  cx: number;
  /** Frame height in pixels (default: 16:9). */
  height?: number;
  /** Let the camera solve lean weakly on the shape every sprint from rest has (default true). */
  sprintPrior?: boolean;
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
  /** How far short of the finish line the runner is seen at the marked finish frame, when the mark cannot be right. */
  finishMarkShortM: number | null;
  /** How much further on than in the curve the torso is seen at the start, m: fades to nothing at the finish. A ghost
   *  drawn on this clip's picture adds it, or it trails the very runner it was measured from. */
  startShiftM: number;
  /** How far the tracked torso reaches the finish line from the marked frame, real seconds (+ = later), when that is more
   *  than marking carefully explains. Null when they agree or nobody was seen crossing. */
  finishMarkOffS: number | null;
  /** How long the runner stays put after the marked start, when the mark cannot be right. Real seconds. */
  startMarkEarlyS: number | null;
  /** What is wrong with the start or finish mark, in words. Also in `warnings`. */
  markWarnings: string[];
  curve: CurvePoint[];
  /** Raw mapped samples (t since start, d), for the chart. */
  samples: { t: number; d: number }[];
  model: SprintModelParams;
  splits: Split[];
  stats: RunStats;
  anchorTimes: { distanceM: number; tS: number }[];
  confidence: Confidence;
  camera: CameraParams | null;
  /** The 3D camera, for drawing on the ground: solved for panning clips and, when lines are drawn, tripods. */
  trackCamera: TrackCamera | null;
  solve: Pick<CameraSolveResult, 'anchorRmsM' | 'heightRmsRel'> | null;
  trackCoverage: number;
  /** Largest 1σ distance uncertainty along the run from the camera solve (0 for exact line maps). */
  distanceSigmaM: number;
  /** 'model est.' when a typical sprint speed curve, not only the picture, decided the splits and speeds. */
  splitLabel: 'tracked' | 'model est.';
  /** Largest change of a 10 m split caused by the sprint-curve prior, seconds (null when it was not used). */
  priorShiftS: number | null;
  warnings: string[];
}

const lineX = (l: CalibrationLine) => (Number.isFinite(l.far.x) ? 0.5 * (l.near.x + l.far.x) : l.near.x);

/** A prior that moves any 10 m split by more than this has decided the result: say so. */
const PRIOR_SHIFT_LIMIT_S = 0.03;

export function measureRun(inp: MeasureInput): MeasuredRun | null {
  const run = measureBoth(inp);
  if (!run) return null;
  if (inp.setup.event.startType !== 'flying' && run.mapping !== 'runner-relative') run.startMarkEarlyS = startMarkEarly(run.samples);
  if (run.startMarkEarlyS) {
    const moves = run.t0VideoS + run.startMarkEarlyS * inp.setup.slowMoFactor;
    const near = inp.pts.findIndex((p) => p >= moves);
    run.markWarnings.push(`The runner only starts moving about ${run.startMarkEarlyS.toFixed(1)} s after the marked start${near >= 0 ? `, near #${near}` : ''}. Check the start mark: the time and the ghost depend on it.`);
  }
  if (run.finishMarkShortM) {
    const m = run.finishMarkShortM;
    run.markWarnings.push(`At the marked finish frame the runner is about ${Math.abs(m).toFixed(1)} m ${m > 0 ? 'before' : 'past'} the finish line. Check the finish mark: the time and the ghost depend on it.`);
  }
  const first10 = inp.setup.event.startType !== 'flying' ? run.splits.find((s) => s.distanceM === 10) : undefined;
  if (first10 && first10.timeS < FASTEST_10M_S) run.markWarnings.push(`The first 10 m come out in ${first10.timeS.toFixed(2)} s, faster than anyone runs them from a standstill. Check the start mark: it looks late.`);
  if (run.finishMarkOffS !== null) {
    const s = Math.abs(run.finishMarkOffS).toFixed(2);
    const when = run.finishMarkOffS > 0 ? 'after' : 'before';
    run.markWarnings.push(inp.finishByMark ? `Timed to your finish mark. The tracked torso reaches the line ${s} s ${when} it.` : `The time is taken where the tracked torso reaches the finish line, ${s} s ${when} your mark.`);
  }
  run.warnings.unshift(...run.markWarnings);
  return run;
}

/** A tapped line this wide is one lane, tapped from edge to edge, m. */
const ONE_LANE_M = [0.9, 1.6];

/**
 * The runner's lane from lines tapped across exactly one lane (any lane: they all lie side by side), as the camera sees it.
 * The camera knows a place across the track to a few decimetres only, and a ghost drawn there stands on the line instead
 * of in the lane.
 */
export function tappedLanes(lines: readonly CalibrationLine[], camera: Pick<TrackCamera, 'groundAt'>, timeOf: (frame: number | undefined) => number): { t: number; middleM: number; widthM: number }[] {
  const lanes = lines.flatMap((l) => {
    if (isStub(l)) return [];
    const t = timeOf(l.frame);
    const [a, b] = [l.near, l.far].map((p) => camera.groundAt(p.x, p.y, t));
    const w = a && b ? Math.abs(b.y - a.y) : 0;
    if (!a || !b || w < ONE_LANE_M[0] || w > ONE_LANE_M[1]) return [];
    const y = (a.y + b.y) / 2;
    return [{ t, middleM: y - w * Math.round(y / w), widthM: w }];
  });
  // Lines that disagree about where the lanes are were not tapped along lane edges.
  const off = lanes.map((l) => l.middleM);
  return Math.max(...off) - Math.min(...off) > 0.4 ? [] : lanes;
}

/** Near a tapped line its lane counts, further away the painted ones. Real seconds. */
const TAP_FULL_S = 0.1;
const TAP_NONE_S = 1.5;
const PAINT_SMOOTH_S = 0.7;

/** The runner's lane at every moment, for drawing; null if neither paint nor taps tell. */
export function laneOnGround(
  painted: PaintedLane | null,
  tapped: readonly { t: number; middleM: number; widthM: number }[],
  slowMo: number,
  /** When the picture shown at a video time was taken: the lane must stand still while a picture is repeated. */
  takenAt: (t: number) => number = (t) => t,
): { middleAt(t: number): number; widthAt(t: number): number } | null {
  if (!painted?.seen.length && !tapped.length) return null;
  const average = (from: readonly { t: number; v: number }[], half: number, t: number) => {
    let w = 0;
    let s = 0;
    for (const p of from) {
      const u = Math.abs(p.t - t) / half;
      const k = u < 1 ? (1 - u ** 3) ** 3 : 0;
      w += k;
      s += k * p.v;
    }
    return w > 1e-6 ? s / w : from.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a)).v;
  };
  const middles = painted?.seen.map((p) => ({ t: p.t, v: p.middleM })) ?? [];
  const mean = (k: 'middleM' | 'widthM') => tapped.reduce((s, l) => s + l[k], 0) / tapped.length;
  const at = (k: 'middleM' | 'widthM', t: number) => {
    const base = !painted?.seen.length ? mean(k) : k === 'widthM' ? painted.widthM : average(middles, PAINT_SMOOTH_S * slowMo, t);
    let near = 0;
    let sum = 0;
    let most = 0;
    for (const l of tapped) {
      const u = Math.max(0, Math.min(1, (Math.abs(l.t - t) / slowMo - TAP_FULL_S) / (TAP_NONE_S - TAP_FULL_S)));
      const w = 1 - u * u * (3 - 2 * u);
      near += w;
      sum += w * l[k];
      most = Math.max(most, w);
    }
    return near > 0 ? (1 - most) * base + (most * sum) / near : base;
  };
  return { middleAt: (t) => at('middleM', takenAt(t)), widthAt: (t) => at('widthM', takenAt(t)) };
}

/** How long a runner may be carried on without being seen, and how far from the coach's mark they may then cross. Real seconds. */
const CARRY_ON_S = 0.3;
const CARRY_NEAR_S = 0.35;

/**
 * When a runner who is lost just before a line crosses it (t = 0: the coach's mark; real seconds). Blur, spectators and
 * other finishers hide many runners in the last metre; until then their speed is well known, and it hardly changes in 0.3 s.
 */
export function carriedOn(seen: readonly { t: number; d: number }[], distanceM: number): { t: number; unseenS: number } | null {
  const before = seen.filter((p) => p.t <= CARRY_NEAR_S);
  const last = before[before.length - 1];
  if (!last) return null;
  const run = before.filter((p) => p.t >= last.t - 0.5);
  // Seen past the line earlier on: not someone who is still on the way to it.
  if (run.length < 5 || run.some((p) => p.d >= distanceM)) return null;
  // Middle one of all slopes and offsets: one bad box does not change the speed.
  const slopes: number[] = [];
  for (let i = 0; i < run.length; i++) for (let j = i + 1; j < run.length; j++) if (run[j].t - run[i].t > 0.1) slopes.push((run[j].d - run[i].d) / (run[j].t - run[i].t));
  if (slopes.length < 3) return null;
  const v = median(slopes);
  if (!(v > 2 && v < 13)) return null;
  const t = median(run.map((p) => p.t + (distanceM - p.d) / v));
  const unseenS = t - last.t;
  return unseenS <= CARRY_ON_S && Math.abs(t) <= CARRY_NEAR_S ? { t, unseenS: Math.max(0, unseenS) } : null;
}

/** A start mark earlier than the first movement by less than this is not reported: noise and slow starters reach 0.2 s. */
const START_EARLY_LIMIT_S = 0.4;
/** Tracked finish and marked frame further apart than this (real seconds) is pointed out. */
const FINISH_OFF_LIMIT_S = 0.12;
/** One frame at 25 or 30 fps, real seconds. */
const START_SNAP_S = 0.045;
/** Nobody has covered the first 10 m from rest in less (the best take 1.7 s after first moving): a late start mark. */
const FASTEST_10M_S = 1.55;

/**
 * How long the runner stays where they are after t = 0 (real seconds), or null if they set off as they should. From rest the
 * first 3 m take about as long as the next 7 m, for fast and slow runners alike; standing still first adds to the former only.
 */
export function startMarkEarly(samples: readonly { t: number; d: number }[]): number | null {
  // Crouched runners are placed up to 1.5 m off: count from where this one is seen waiting.
  const waiting = samples.filter((p) => p.t >= -0.5 && p.t <= 0.3).map((p) => p.d);
  const from = waiting.length >= 3 ? median(waiting) : START_TORSO_M;
  const run = samples.filter((p) => p.t >= 0);
  // Middle of three readings, so that one bad box is not taken for running.
  const smooth = run.map((p, i) => ({ t: p.t, d: i && i < run.length - 1 ? median([run[i - 1].d, p.d, run[i + 1].d]) : p.d }));
  const reaches = (d: number): number | null => {
    const i = smooth.findIndex((p) => p.d >= from + d);
    if (i < 1) return null;
    const [a, b] = [smooth[i - 1], smooth[i]];
    return a.t + ((from + d - a.d) / (b.d - a.d)) * (b.t - a.t);
  };
  const [t3, t10] = [reaches(3), reaches(10)];
  if (t3 === null || t10 === null) return null;
  const early = t3 - 0.95 * (t10 - t3);
  return early > START_EARLY_LIMIT_S ? early : null;
}

function measureBoth(inp: MeasureInput): MeasuredRun | null {
  const run = measureOnce(inp);
  if (!run || run.mapping !== 'camera-pan' || !run.trackCamera || inp.sprintPrior === false || inp.setup.event.startType === 'flying') return run;
  const bare = measureOnce({ ...inp, sprintPrior: false });
  let shift = bare && bare.mapping === run.mapping ? 0 : Infinity;
  if (bare) {
    for (const s of run.splits) {
      const b = bare.splits.find((x) => Math.abs(x.distanceM - s.distanceM) < 1e-6);
      if (Math.abs(s.distanceM % 10) < 1e-6) shift = Math.max(shift, b ? Math.abs(b.timeS - s.timeS) : Infinity);
    }
  }
  run.priorShiftS = shift;
  // The typical sprint shape bends the camera until a wrong mark fits; without it the mark stands out.
  run.finishMarkShortM ??= bare?.finishMarkShortM ?? null;
  if (shift > PRIOR_SHIFT_LIMIT_S) {
    run.splitLabel = 'model est.';
    run.confidence = 'low';
    run.warnings.push('The marked lines alone do not pin down the middle of the race, so splits and speeds are model est.: they lean on a typical sprint speed curve. Tap one more line of known distance to measure them.');
  }
  return run;
}

function measureOnce(inp: MeasureInput): MeasuredRun | null {
  const { setup, tracking, pts } = inp;
  const slow = setup.slowMoFactor;
  const D = setup.event.distanceM;
  const st = setup.event.startType;
  const warnings: string[] = [];
  let merged = mergeKeyframes(tracking.points.filter((p) => !p.boxOnly), inp.edits, inp.frameTime);
  const all = buildTorsoSeries(merged);
  if (!all) return null;
  let series = all;
  const vt = (f: number) => inp.frameTime(f);
  const frameMid = (f: number) => 0.5 * (vt(Math.max(0, f - 1)) + vt(f));
  // Marked events are timed like the track: by when the pictures were taken, halfway between the marked one and the one before.
  const clock = shownClock(tracking.poses.map((p) => p.frame), pts, new Set(tracking.repeated));
  const eventAt = (f: number) => {
    if (!tracking.repeated.length) return frameMid(f);
    const shown = clock.pictureOf(f);
    return 0.5 * (clock.time(clock.pictureOf(Math.max(0, shown - 1))) + clock.time(shown));
  };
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
  let sigmaS: ((s: TorsoSample) => number) | null = null;
  const t0Guess = frameMid(inp.startFrame);
  const distinctLines = new Set(lines.map((l) => l.distanceM));

  const ground = solveGround(inp, merged, all, lines, t0Guess);
  if (tracking.panStatus === 'pan' && ground) {
    mapping = 'camera-pan';
    solveConfidence = ground.confidence;
    sigmaS = (s) => ground.sigmaS(s.t, s.x, s.y);
    const at = (s: { t: number; x: number; y: number }) => ground.camera.distanceOf(s.x, s.y, s.t, inp.athleteHeightM);
    // A box that swallowed a neighbour or lost its legs jumps by metres; the runner cannot.
    merged = rejectOutliers(merged, at, slow);
    series = buildTorsoSeries(merged) ?? all;
    sOf = (t) => ground.camera.distanceOf(series.x(t), series.y(t), t, inp.athleteHeightM);
  } else if (tracking.panStatus === 'tripod' && distinctLines.size >= 3) {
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
      sigmaS = (s) => res.sigmaS(s.x, panOf(s.t));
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
  // Where the runner was on each analysed frame: placed by the frame's own camera, timed by when it was taken.
  const seen = merged.map((s) => ({ t: s.tc, d: sOf(s.t) }));
  /** One frame as captured, real seconds: 25 fps footage stored at 30 fps repeats every sixth, so its frames last longer. */
  const frameS = (n: number) => {
    const from = Math.max(0, n - 15);
    const to = Math.min(pts.length - 1, n + 15);
    const twice = tracking.repeated.filter((f) => f > from && f <= to && f > tracking.framesAnalysed[0]).length;
    const covered = Math.max(0, to - Math.max(from, tracking.framesAnalysed[0] ?? 0));
    return (localFrameInterval(pts, n) / slow) * (twice >= 3 && twice < covered ? covered / (covered - twice) : 1);
  };
  /** Real seconds the runner was carried on, unseen, to reach the line (0: seen on both sides of it). */
  let finishUnseenS = 0;
  const crossingTime = (distanceM: number, nearFrame: number): number | null => {
    const tn = vt(nearFrame);
    // Look a little further than a crossing may lie from the mark: with a gap at the line, one side of it is further away.
    const near = seen.filter((p) => Math.abs(p.t - tn) <= 0.7 * slow);
    const found = near.length < 2 ? null : findCrossing(near.map((p) => ({ t: p.t, a: p.d - distanceM })));
    const c = found !== null && Math.abs(found - tn) <= 0.35 * slow ? found : null;
    if (c === null && mapping !== 'runner-relative') {
      const on = carriedOn(seen.map((p) => ({ t: (p.t - tn) / slow, d: p.d })), distanceM);
      if (on && nearFrame === inp.finishFrame) finishUnseenS = on.unseenS;
      return on && tn + on.t * slow;
    }
    if (c === null || !ground || mapping !== 'camera-pan') return c;
    // Real boxes jitter by several pixels: over ±0.2 s the speed is constant, so use a line through all of them.
    const local = near.filter((p) => Math.abs(p.t - c) <= 0.2 * slow).map((p) => ({ t: p.t - c, d: p.d - distanceM }));
    if (local.filter((p) => p.t < 0).length < 2 || local.filter((p) => p.t > 0).length < 2) return c;
    const mt = local.reduce((a, p) => a + p.t, 0) / local.length;
    const md = local.reduce((a, p) => a + p.d, 0) / local.length;
    const v = local.reduce((a, p) => a + (p.t - mt) * (p.d - md), 0) / local.reduce((a, p) => a + (p.t - mt) ** 2, 0);
    const x = mt - md / v;
    return v > 0 && Math.abs(x) <= 0.1 * slow ? c + x : c;
  };
  let t0: number;
  if (st === 'flying') {
    const c = crossingTime(0, inp.startFrame);
    t0 = c ?? t0Guess;
  } else {
    // A mark one frame off the first movement seen in the pictures is moved onto it, as the finish follows the tracked crossing.
    const seenF = inp.finishByMark ? null : tracking.startSuggestion;
    const near = seenF !== null && Math.abs(inp.frameTime(seenF) - inp.frameTime(inp.startFrame)) <= START_SNAP_S * slow;
    t0 = eventAt(near ? seenF : inp.startFrame);
  }
  const cF = crossingTime(D, inp.finishFrame);
  const finishSubFrame = !inp.finishByMark && cF !== null && !!lineFor(D);
  let finishMarkShortM: number | null = null;
  if (cF === null && mapping !== 'runner-relative' && lineFor(D)) {
    // Nobody seen crossing near the mark. If the runner is seen elsewhere at that moment, the mark is wrong, and the total
    // time and the ghost with it.
    const tn = vt(inp.finishFrame);
    const near = merged.filter((s) => Math.abs(s.tc - tn) <= 0.2 * slow);
    if (near.length >= 3) {
      const short = D - median(near.map((s) => sOf(s.t)));
      if (Math.abs(short) > Math.max(1, 2 * median(near.map((s) => sigmaS?.(s) ?? 0)))) finishMarkShortM = short;
    }
  }
  const off = cF === null ? 0 : (cF - eventAt(inp.finishFrame)) / slow;
  const finishMarkOffS = Math.abs(off) > FINISH_OFF_LIMIT_S ? off : null;
  // The track places the crossing within a frame, so it is used, but the coach has the last word (inp.finishByMark).
  const tF = (inp.finishByMark ? null : cF) ?? eventAt(inp.finishFrame);
  const T = (tF - t0) / slow;
  if (!(T > 0)) return null;
  const finishSuggestion = cF !== null ? pts.findIndex((p) => p >= cF) : null;

  // ---------- Curve ----------
  // Use everything tracked around the run (sampling keeps ~1 s either side) so the smoothed velocity at
  // the start and finish is an interior estimate, not a noisy filter edge.
  const lo = t0 - 1.0 * slow;
  const hi = tF + 1.0 * slow;
  let raw = seen.filter((p) => p.t >= lo && p.t <= hi).map((p) => ({ t: (p.t - t0) / slow, d: p.d }));
  if (raw.length < 4) return null;
  // Not tracked up to the marks: the marks themselves say where the runner was.
  if (raw[0].t > 0.15) raw.unshift({ t: 0, d: st === 'flying' || !ground ? 0 : START_TORSO_M });
  if (raw[raw.length - 1].t < T - 0.02) raw.push({ t: T, d: D });
  // From rest the torso is just behind the line. A crouched runner is often placed some decimetres further on (the pose
  // point sits towards the shoulders), which made the first split read fast. The difference fades out towards the finish, which stays put.
  let curveSm = smoothCurve(raw, T, D);
  let startShiftM = 0;
  if (st !== 'flying' && ground) {
    const off = curveSm[0].d - START_TORSO_M;
    startShiftM = Math.max(0, off);
    if (off > 0) raw = raw.map((p) => ({ t: p.t, d: p.d - off * Math.max(0, Math.min(1, 1 - p.d / D)) }));
  }
  // Time to the coach's mark: what is left to the line is made up over the last 2 s, not smeared back over the early splits.
  curveSm = smoothCurve(raw, T, D, inp.finishByMark ? Math.max(0, T - 2) : 0);
  // Splits at marked lines come from the tracked crossing, of the line as this corrected curve places it.
  const anchorTimes: { distanceM: number; tS: number }[] = [];
  for (const d of [...anchorDistances].filter((d) => d > 0 && d < D)) {
    const nearF = inp.anchors.find((a) => Math.abs(a.distanceM - d) < 1e-6)?.frame ?? lineFor(d)?.frame ?? null;
    const guess = nearF ?? estimateFrameAt(seen, d, pts);
    if (guess === null) continue;
    const c = crossingTime(d + startShiftM * Math.max(0, 1 - d / D), guess);
    if (c !== null) anchorTimes.push({ distanceM: d, tS: (c - t0) / slow });
  }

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
  // Sprinters reach top speed well before the end of a race: a peak on the line says more about the distances than the runner.
  if (st !== 'flying' && D >= 60 && stats.peakAtM > D - 10) warnings.push('The speed peaks in the last 10 m, which sprinters seldom do: the distances near the finish may be off. If your marks and lines are right, tap a line in the second half of the race.');

  // ---------- Confidence ----------
  const baseFrames = tracking.framesAnalysed.length ? tracking.framesAnalysed : tracking.pans.map((p) => p.frame);
  const inRange = baseFrames.filter((f) => vt(f) >= t0 && vt(f) <= tF);
  const trackedSet = new Set(merged.map((s) => s.frame));
  const trackCoverage = inRange.length ? inRange.filter((f) => trackedSet.has(f)).length / inRange.length : 0;
  let distanceSigmaM = 0;
  if (sigmaS) {
    const sig = sigmaS;
    for (const s of merged) if (s.t >= t0 && s.t <= tF) distanceSigmaM = Math.max(distanceSigmaM, sig(s));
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

  // Carried on to the line at a speed known to about a tenth: that part of the time is less sure.
  const unc = Math.hypot(combineUncertainty(frameS(inp.startFrame), frameS(inp.finishFrame)), 0.1 * finishUnseenS);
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
    finishMarkShortM,
    startShiftM,
    finishMarkOffS,
    startMarkEarlyS: null,
    markWarnings: [],
    finishSuggestion: finishSuggestion !== null && finishSuggestion >= 0 ? finishSuggestion : null,
    curve,
    samples: raw,
    model,
    splits,
    stats,
    anchorTimes,
    confidence,
    camera,
    trackCamera: ground && { ...ground.camera, lane: laneOnGround(ground.paintedLane, tappedLanes(lines, ground.camera, (f) => vt(f ?? inp.startFrame)), slow, (t) => (tracking.repeated.length ? clock.time(nearestIndex(pts, t)) : t)) ?? undefined },
    solve,
    trackCoverage,
    distanceSigmaM,
    splitLabel: 'tracked',
    priorShiftS: null,
    warnings,
  };
}

/** Results of the 3D camera solve per clip: it takes a fraction of a second and the same inputs come back on every redraw. */
const solved = new WeakMap<TrackingData, Map<string, TrackCameraResult | null>>();

function solveGround(inp: MeasureInput, merged: readonly TorsoSample[], series: TorsoSeries, lines: readonly CalibrationLine[], t0: number): TrackCameraResult | null {
  const { tracking, setup } = inp;
  const D = setup.event.distanceM;
  const slow = setup.slowMoFactor;
  const fromRest = setup.event.startType !== 'flying';
  let poses: readonly PoseSample[];
  if (tracking.panStatus === 'pan') poses = tracking.poses;
  else if (tracking.panStatus === 'tripod' && new Set(lines.filter((l) => !isStub(l)).map((l) => l.distanceM)).size >= 2) poses = [{ frame: 0, t: 0, R: I3, f: inp.f }];
  else return null;
  if (!poses.length) return null;

  const mid = (f: number) => 0.5 * (inp.frameTime(Math.max(0, f - 1)) + inp.frameTime(f));
  const tF = mid(inp.finishFrame);
  const hasLine = (d: number) => lines.some((l) => Math.abs(l.distanceM - d) < 1e-6);
  const covered = (t: number) => merged.some((s) => Math.abs(s.t - t) <= 0.15 * slow);
  const marks: TorsoMark[] = [];
  const mark = (t: number, distanceM: number, sigmaM: number) => {
    if (covered(t)) marks.push({ t, x: series.x(t), y: series.y(t), distanceM, sigmaM });
  };
  if (fromRest) mark(t0, START_TORSO_M, START_TORSO_SIGMA_M);
  else if (!hasLine(0)) mark(t0, 0, 0.2);
  // The coach's finish frame puts the torso on the line to within about half a frame of running; the crossing
  // itself is then read from the track, sub-frame.
  mark(tF, D, Math.hypot(0.15, (0.5 * 12 * localFrameInterval(inp.pts, inp.finishFrame)) / slow));
  for (const a of inp.anchors) if (a.distanceM > 0 && a.distanceM < D && !hasLine(a.distanceM)) mark(mid(a.frame), a.distanceM, 0.2);

  const input: TrackCameraInput = {
    poses,
    k1: tracking.panStatus === 'pan' ? (tracking.k1 ?? 0) : 0,
    width: 2 * inp.cx,
    height: inp.height ?? (2 * inp.cx * 9) / 16,
    lines,
    points: merged
      .filter((s) => s.t >= t0 - 0.3 * slow && s.t <= tF + 0.5 * slow)
      .map((s) => ({ t: s.t, tRel: (s.tc - t0) / slow, torso: { x: s.x, y: s.y }, footY: s.footY, boxTop: s.top, h: s.h })),
    athleteHeightM: inp.athleteHeightM,
    startM: 0,
    finishM: D,
    marks,
    sprintTimeS: fromRest && inp.sprintPrior !== false ? (tF - t0) / slow : null,
    uprightAfterS: fromRest ? 1.5 : 0,
  };
  const { poses: _poses, ...rest } = input;
  const key = JSON.stringify([rest, inp.f, t0, tF]);
  let byKey = solved.get(tracking);
  if (!byKey) solved.set(tracking, (byKey = new Map()));
  let res = byKey.get(key);
  if (res === undefined) {
    res = solveTrackCamera({ ...input, stripes: tracking.panStatus === 'pan' ? tracking.stripes : undefined, others: otherRunners(inp, merged, t0, tF) });
    if (byKey.size >= 8) byKey.delete(byKey.keys().next().value!);
    byKey.set(key, res);
  }
  return res;
}

/** Torso points of everybody else who was followed for a good part of the race, while upright. */
function otherRunners(inp: MeasureInput, merged: readonly TorsoSample[], t0: number, tF: number): { t: number; x: number; y: number }[][] {
  const from = inp.setup.event.startType === 'flying' ? t0 : t0 + 1.5 * inp.setup.slowMoFactor;
  const own = new Map(merged.map((s) => [s.frame, s]));
  return inp.tracking.pack
    .map((k) => k.filter((p) => p.t >= from && p.t <= tF))
    .filter((k) => k.length >= 8 && k[k.length - 1].t - k[0].t > (tF - from) / 3)
    .filter((k) => {
      const together = k.filter((p) => own.has(p.frame));
      const same = together.filter((p) => Math.hypot(p.torso.x - own.get(p.frame)!.x, p.torso.y - own.get(p.frame)!.y) < 0.02 * p.box.h);
      return 2 * same.length < Math.max(1, together.length);
    })
    .map((k) => k.map((p) => ({ t: p.t, x: p.torso.x, y: p.torso.y })));
}

function estimateFrameAt(seen: readonly { t: number; d: number }[], d: number, pts: readonly number[]): number | null {
  for (let i = 1; i < seen.length; i++) {
    if (seen[i - 1].d < d && seen[i].d >= d) return pts.findIndex((p) => p >= seen[i].t);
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
export function smoothCurve(raw: { t: number; d: number }[], T: number, D: number, rampFromS = 0): CurvePoint[] {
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
  return out.map((p) => ({ t: p.t, d: p.d + err * (rampFromS ? Math.max(0, Math.min(1, (p.t - rampFromS) / (T - rampFromS))) : p.t / T), v: p.v }));
}
