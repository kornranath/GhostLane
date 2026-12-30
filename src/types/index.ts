// Domain types (brief §7.1). Records are camera-agnostic: no pixels or screen coordinates.

export type StartType = 'blocks' | 'standing' | 'flying';
export type Confidence = 'high' | 'medium' | 'low';
export type CameraMode = 'tripod' | 'pan' | 'fallback';
export type CameraPosition = 'nearStart' | 'middle' | 'nearFinish';

export interface EventKey {
  distanceM: number;
  startType: StartType;
}

export interface Athlete {
  id: string;
  name: string;
  /** Required for ghost scaling. Default 1.75 m, flagged until set (heightSet = false). */
  heightM: number;
  heightSet: boolean;
  group?: string;
  notes?: string;
  isDemo?: boolean;
  updatedAt: number;
}

export interface CurvePoint {
  t: number;
  d: number;
  v: number;
}

export interface SprintModelParams {
  vmax: number;
  tau: number;
  c: number;
  /** Flying start only: entry speed at t = 0. */
  vEntry?: number;
}

export type RunMethod = 'tracked' | 'model-from-total' | 'model-from-anchors';

export interface Run {
  id: string;
  athleteId: string;
  event: EventKey;
  recordedAt: number;
  totalTimeS: number;
  uncertaintyS: number;
  confidence: Confidence;
  /** 100 Hz, camera-agnostic. */
  curve: CurvePoint[];
  model: SprintModelParams;
  anchors: { distanceM: number; tS: number }[];
  /** How the curve was obtained. 'model-from-total' curves are labelled "model est." everywhere. */
  method: RunMethod;
  source: {
    fileName: string;
    fingerprint: string;
    captureFps: number;
    slowMoFactor: number;
    cameraMode: CameraMode;
  };
  tags: string[];
  windMps?: number;
  notes?: string;
  /** Steps from start to finish, counted by the coach. */
  steps?: number;
  /** Reaction time entered by the coach, s. Never part of totalTimeS. */
  reactionS?: number;
  isDemo?: boolean;
  schemaVersion: number;
  updatedAt: number;
}

export interface PersonalRecord {
  /** `${athleteId}|${distanceM}|${startType}` */
  key: string;
  athleteId: string;
  event: EventKey;
  runId: string;
  approvedAt: number;
  previousRunIds: string[];
  isDemo?: boolean;
  updatedAt: number;
}

export function eventLabel(e: EventKey): string {
  const d = Number.isInteger(e.distanceM) ? `${e.distanceM}` : e.distanceM.toFixed(1);
  return e.startType === 'flying' ? `${d} m fly` : `${d} m ${e.startType === 'blocks' ? 'blocks' : 'standing'}`;
}

export function prKey(athleteId: string, e: EventKey): string {
  return `${athleteId}|${e.distanceM}|${e.startType}`;
}

// ---------- Per-clip analysis draft (screen coordinates are allowed here: it is not a record) ----------

export interface VideoFingerprint {
  /** Stable id: `${name}|${size}|${durationMs}|${sha256(first MB)}` */
  id: string;
  name: string;
  size: number;
  durationS: number;
  headHash: string;
}

/** A calibration line: a segment drawn along a painted line across the runner's lane, in video pixels. */
export interface CalibrationLine {
  /** start = 0 m (or the fly line), finish = event distance; mid = coach-entered distance. */
  role: 'start' | 'finish' | 'mid';
  distanceM: number;
  near: { x: number; y: number };
  far: { x: number; y: number };
  /** True once the coach placed the second end; false while `far` is missing or a starter segment. */
  farPlaced?: boolean;
  /** Frame the line was placed on (matters for panning clips, where lines move with the camera). */
  frame?: number;
}

export interface RunnerDraft {
  id: string;
  athleteId: string | null;
  /** Frame indices of the start and finish marks. */
  startFrame: number | null;
  finishFrame: number | null;
  /** Optional extra anchors: torso crosses a line at a known distance, at this frame. */
  anchors: { distanceM: number; frame: number }[];
  /** If true, the start/finish marks are tracker/demo suggestions not yet confirmed by the coach. */
  suggested?: boolean;
  savedRunId?: string;
  /** The coach wants the marked finish frame, not the tracked crossing. */
  finishByMark?: boolean;
  /** Tracking: the runner the coach tapped, and their keyframe edits. */
  seed?: { frame: number; x: number; y: number };
  keyframes?: { frame: number; x: number; y: number }[];
  deletedFrames?: number[];
  /** Steps over the whole distance, ground contacts marked on the video (frames), measured reaction time (s). */
  steps?: number;
  contacts?: number[];
  reactionS?: number;
}

export interface ClipSetup {
  /** False until the distance has been chosen; absent in older drafts, which keep theirs. */
  eventAnswered?: boolean;
  event: EventKey;
  slowMoFactor: number;
  /** Capture frame rate in real time (= file fps × slowMoFactor). */
  captureFps: number;
  cameraPosition: CameraPosition;
  /** Still, or following the runner. 'pan' is the safe default: tracking notices a still camera itself. */
  cameraKind: 'tripod' | 'pan';
  /** False until the coach has said which (undefined on older drafts = answered). */
  cameraAnswered?: boolean;
  slowMoAnswered: boolean;
}

export interface AnalysisDraft {
  fingerprint: string;
  fileName: string;
  setup: ClipSetup;
  runners: RunnerDraft[];
  calibration: CalibrationLine[];
  step: AnalysisStep;
  /** Frames in the clip when the marks were made (frame numbers only mean something with the same table). */
  frameCount?: number;
  updatedAt: number;
}

export type AnalysisStep = 'setup' | 'mark' | 'results';

export const SCHEMA_VERSION = 1;
