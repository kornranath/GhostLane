// Painted lines the coach taps on the video. Each line has two ends, tapped on the same frame. On a still
// camera one tap is enough to start with; on a panning clip both ends are needed, because the camera solve
// uses the direction of the line as well as its position. Pure functions, unit-tested.

import type { CalibrationLine, ClipSetup, RunnerDraft } from '../types';
import type { GroundCamera } from '../render/groundGhost';

export type LineEnd = 'near' | 'far';
/** The line and the end the next tap places. */
export interface Placing {
  line: number;
  end: LineEnd;
}

type Pt = { x: number; y: number };
const NOWHERE: Pt = { x: NaN, y: NaN };
const finite = (p: Pt) => Number.isFinite(p.x) && Number.isFinite(p.y);

export const hasNear = (l: CalibrationLine) => finite(l.near);
/** Was the second end really placed? Drafts from before `farPlaced` hold a made-up end straight above the first. */
export const hasFar = (l: CalibrationLine) => hasNear(l) && finite(l.far) && (l.farPlaced ?? l.far.x !== l.near.x);

export type LineState = 'empty' | 'needs-second-end' | 'placed';
export function lineState(l: CalibrationLine | null | undefined, pan: boolean): LineState {
  if (!l || !hasNear(l)) return 'empty';
  return pan && !hasFar(l) ? 'needs-second-end' : 'placed';
}

export interface TapContext {
  pan: boolean;
  frame: number;
  /** Video height in pixels (sizes the starter segment and the shortest accepted line). */
  height: number;
}

/** Apply one tap. Returns the new lines and what the next tap does (null = finished). */
export function placeLineTap(lines: readonly CalibrationLine[], placing: Placing, tap: Pt, ctx: TapContext): { lines: CalibrationLine[]; next: Placing | null } {
  const l = lines[placing.line];
  if (!l) return { lines: [...lines], next: null };
  const put = (n: CalibrationLine) => lines.map((x, i) => (i === placing.line ? n : x));
  // Both ends must come from one camera view: a second tap on another frame of a panning clip starts again.
  const second = placing.end === 'far' && hasNear(l) && (!ctx.pan || l.frame === ctx.frame);
  if (!second) {
    const far = ctx.pan ? { ...NOWHERE } : { x: tap.x, y: Math.max(0, tap.y - Math.max(30, ctx.height * 0.06)) };
    return { lines: put({ ...l, near: tap, far, farPlaced: false, frame: ctx.frame }), next: { line: placing.line, end: 'far' } };
  }
  if (Math.hypot(tap.x - l.near.x, tap.y - l.near.y) < ctx.height * 0.012) return { lines: [...lines], next: placing }; // double tap
  // The end nearer the camera is lower in the picture, whichever was tapped first.
  const [near, far] = tap.y > l.near.y ? [tap, l.near] : [l.near, tap];
  return { lines: put({ ...l, near, far, farPlaced: true }), next: null };
}

/** Lines as the measurement needs them: distances follow the event, made-up second ends removed when panning. */
export function measurementLines(lines: readonly CalibrationLine[], setup: ClipSetup): CalibrationLine[] {
  const pan = setup.cameraKind === 'pan';
  return lines.map((l) => ({
    ...l,
    distanceM: l.role === 'start' ? 0 : l.role === 'finish' ? setup.event.distanceM : l.distanceM,
    far: pan && !hasFar(l) ? { ...NOWHERE } : l.far,
  }));
}

/** On a panning clip a tapped line is only right on the frame it was tapped on. While playing, its handles would flash up
 *  there for one picture. */
export const lineShownOn = (l: CalibrationLine, frame: number, pan: boolean, fallbackFrame: number | null, playing = false) =>
  hasNear(l) && (!pan || (!playing && (l.frame ?? fallbackFrame) === frame));

export interface ProjectedLine {
  distanceM: number;
  near: Pt;
  far: Pt;
}

/**
 * Where the solved camera says the placed lines are at time t (reaching as far across the track as the taps).
 * A line with an end more than a picture away is left out: the camera is then looking past it, and a line drawn
 * between two points that far off sweeps across the whole picture from frame to frame.
 */
export function projectLines(lines: readonly CalibrationLine[], cam: GroundCamera, tOf: (l: CalibrationLine) => number | null, t: number, size: { width: number; height: number }): ProjectedLine[] {
  const nearby = (p: Pt) => p.x > -size.width && p.x < 2 * size.width && p.y > -size.height && p.y < 2 * size.height;
  return lines.flatMap((l) => {
    if (!hasNear(l)) return [];
    const tl = tOf(l);
    const a = tl === null ? null : cam.groundAt(l.near.x, l.near.y, tl);
    const b = tl === null || !hasFar(l) ? null : cam.groundAt(l.far.x, l.far.y, tl);
    const near = cam.project(l.distanceM, a && b ? a.y : -0.61, 0, t);
    const far = cam.project(l.distanceM, a && b ? b.y : 0.61, 0, t);
    return near && far && nearby(near) && nearby(far) ? [{ distanceM: l.distanceM, near, far }] : [];
  });
}

/** The one thing to do next, in plain words. Null when the clip is tracked. */
export function nextStep(setup: ClipSetup, runner: RunnerDraft | undefined, lines: readonly CalibrationLine[], tracked: boolean): string | null {
  if (!runner || tracked) return null;
  const pan = setup.cameraKind === 'pan';
  if (setup.eventAnswered === false) return 'Choose the distance under Event.';
  if (!setup.slowMoAnswered) return 'Say whether the clip was filmed in slow motion.';
  if (setup.cameraAnswered === false) return 'Say whether the camera stood still (Tripod) or turned to follow the runner (Panning).';
  if (runner.startFrame === null) return `Step to the first movement and mark the start (distance: ${setup.event.distanceM} m).`;
  if (runner.finishFrame === null) return 'Step to the frame where the torso reaches the finish and mark it.';
  if (!runner.seed) return 'Stop on a frame where the runner is easy to see and tap them.';
  for (const role of ['start', 'finish'] as const) {
    const st = lineState(lines.find((l) => l.role === role), pan);
    const name = role === 'start' ? (setup.event.startType === 'flying' ? 'fly line' : 'start line') : 'finish line';
    if (st === 'empty') return `Place the ${name} on the video.`;
    if (st === 'needs-second-end') return `Tap the other end of the ${name}.`;
  }
  return 'Track the runner.';
}
