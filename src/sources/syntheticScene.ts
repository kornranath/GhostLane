// Synthetic demo scene (brief §10): deterministic geometry and ground truth, no DOM.
// A pinhole camera at the origin looks across the track. World axes: u = along-track metres relative to
// the camera's nearest point (s − s0, times dir), w = perpendicular distance from the camera, Z = height.

import type { CalibrationLine, SprintModelParams, StartType } from '../types';
import { focalFromHfov, type CameraParams } from '../engine/cameraModel';
import { modelD, modelTimeAtDistance, modelV } from '../engine/sprintModel';

export type SyntheticVariantId = 'tripod60' | 'pan100';
export type SyntheticFps = 30 | 60 | 240;

export interface SyntheticRunnerSpec {
  key: string;
  name: string;
  heightM: number;
  color: string;
  model: SprintModelParams;
  /** Lateral offset from the camera-side reference lane (metres; adjacent lane = 1.22). */
  laneOffsetM: number;
  /** Real-time delay of first movement after the scene's nominal start (s). */
  startDelayS: number;
}

export interface SyntheticConfig {
  variant: SyntheticVariantId;
  fps: SyntheticFps;
  width: number;
  height: number;
  f: number;
  cameraHeightM: number;
  distanceM: number;
  startType: StartType;
  marksM: number[];
  preRollS: number;
  postRollS: number;
  L: number;
  s0: number;
  dir: 1 | -1;
  runners: SyntheticRunnerSpec[];
}

export const LANE_WIDTH_M = 1.22;
/** Bump when the scene changes, so cached demo drafts (keyed by fingerprint) are not reused. */
export const DEMO_SCENE_VERSION = 3;
export const demoFingerprint = (variant: SyntheticVariantId, fps: SyntheticFps) => `demo:v${DEMO_SCENE_VERSION}:${variant}:${fps}`;

export const DEMO_RUNNERS: SyntheticRunnerSpec[] = [
  { key: 'A', name: 'Alex Rivera', heightM: 1.8, color: '#f4f4f4', model: { vmax: 10.2, tau: 1.15, c: 0 }, laneOffsetM: 0, startDelayS: 0 },
  { key: 'B', name: 'Bea Okafor', heightM: 1.68, color: '#ffd54a', model: { vmax: 9.4, tau: 1.25, c: 0 }, laneOffsetM: LANE_WIDTH_M, startDelayS: 0.04 },
];

export function makeSyntheticConfig(variant: SyntheticVariantId, fps: SyntheticFps): SyntheticConfig {
  const width = 1280;
  const height = 720;
  const base = { fps, width, height, f: focalFromHfov(width, 67), cameraHeightM: 1.3, startType: 'blocks' as StartType, preRollS: 1.0, postRollS: 1.6, dir: 1 as const, runners: DEMO_RUNNERS };
  // Tripod: filmed from the stands (4 m up) far enough back to see the whole 60 m.
  if (variant === 'tripod60') return { ...base, variant, cameraHeightM: 4, distanceM: 60, marksM: [30], L: 48, s0: 30 };
  return { ...base, variant, cameraHeightM: 1.6, distanceM: 100, marksM: [30, 60], L: 22, s0: 50 };
}

export interface SyntheticRunnerTruth {
  key: string;
  name: string;
  heightM: number;
  model: SprintModelParams;
  /** Video time of first movement (t = 0 for this runner). */
  startVideoS: number;
  /** Video time at which the torso crosses the finish line. */
  finishVideoS: number;
  /** True total time (real seconds). */
  totalTimeS: number;
  /** First frame showing movement / first frame after the torso has crossed. */
  startFrame: number;
  finishFrame: number;
}

export interface ProjectedPoint {
  x: number;
  y: number;
  z: number;
}

export interface RunnerPose {
  key: string;
  s: number;
  laneW: number;
  joints: Record<JointName, { u: number; z: number }>;
}

export type JointName =
  | 'head'
  | 'neck'
  | 'shoulder'
  | 'hip'
  | 'kneeL'
  | 'kneeR'
  | 'ankleL'
  | 'ankleR'
  | 'toeL'
  | 'toeR'
  | 'elbowL'
  | 'elbowR'
  | 'handL'
  | 'handR';

export class SyntheticScene {
  readonly cfg: SyntheticConfig;
  readonly pts: number[];
  readonly durationS: number;
  readonly runners: SyntheticRunnerTruth[];
  /** Gait phase tables per runner, sampled at 1 ms of real time from first movement. */
  private phase: Map<string, Float64Array> = new Map();

  constructor(cfg: SyntheticConfig) {
    this.cfg = cfg;
    const slowest = Math.max(...cfg.runners.map((r) => r.startDelayS + modelTimeAtDistance(r.model, cfg.startType, cfg.distanceM)));
    this.durationS = cfg.preRollS + slowest + cfg.postRollS;
    const n = Math.floor(this.durationS * cfg.fps);
    this.pts = Array.from({ length: n }, (_, i) => i / cfg.fps);
    this.runners = cfg.runners.map((r) => {
      const startVideoS = cfg.preRollS + r.startDelayS;
      const totalTimeS = modelTimeAtDistance(r.model, cfg.startType, cfg.distanceM);
      const finishVideoS = startVideoS + totalTimeS;
      return {
        key: r.key,
        name: r.name,
        heightM: r.heightM,
        model: r.model,
        startVideoS,
        finishVideoS,
        totalTimeS,
        startFrame: this.firstFrameAtOrAfter(startVideoS + 1e-9),
        finishFrame: this.firstFrameAtOrAfter(finishVideoS),
      };
    });
    for (const r of cfg.runners) {
      const tMax = this.durationS;
      const arr = new Float64Array(Math.ceil(tMax * 1000) + 2);
      let ph = 0;
      for (let i = 1; i < arr.length; i++) {
        const v = modelV(r.model, cfg.startType, i / 1000);
        const stepHz = v > 0.05 ? 1.6 + 0.26 * v : 0; // steps per second rises with speed
        ph += (2 * Math.PI * (stepHz / 2)) / 1000; // one gait cycle = two steps
        arr[i] = ph;
      }
      this.phase.set(r.key, arr);
    }
  }

  firstFrameAtOrAfter(t: number): number {
    const i = this.pts.findIndex((p) => p >= t);
    return i < 0 ? this.pts.length - 1 : i;
  }

  /** Camera heading (radians from the lane perpendicular) and pitch at video time tv. */
  headingAt(tv: number): { theta: number; pitch: number } {
    const c = this.cfg;
    if (c.variant === 'tripod60') return { theta: 0, pitch: 0.075 };
    // Panning: follow runner A with a small lag plus hand jitter.
    const a = this.runners[0];
    const tLag = Math.max(0, tv - a.startVideoS - 0.12);
    const s = tv < a.startVideoS ? 0 : modelD(a.model, c.startType, tLag);
    const target = Math.atan((c.dir * (s - c.s0)) / c.L);
    const jitter = 0.006 * Math.sin(9.1 * tv) + 0.004 * Math.sin(23.3 * tv + 1);
    const pitch = 0.06 + 0.005 * Math.sin(5.3 * tv) + 0.002 * Math.sin(17.1 * tv);
    return { theta: target + 0.03 + jitter, pitch };
  }

  /** Camera parameters for the engine (pan measured as heading − heading at t = 0). */
  cameraParams(): CameraParams {
    const c = this.cfg;
    return { f: c.f, cx: c.width / 2, L: c.L, s0: c.s0, theta0: this.headingAt(0).theta, k: 1, dir: c.dir };
  }

  /** True when every frame shows the same background (tripod). */
  get cameraStill(): boolean {
    return this.cfg.variant === 'tripod60';
  }

  /** Project a world point (track distance s, perpendicular distance w, height Z) at video time tv. */
  project(s: number, w: number, Z: number, tv: number): ProjectedPoint {
    return this.projector(tv)(s, w, Z);
  }

  /** The projection at video time tv, for many points: finding out where the camera points is the costly part. */
  projector(tv: number): (s: number, w: number, Z: number) => ProjectedPoint {
    const c = this.cfg;
    const { theta, pitch } = this.headingAt(tv);
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    return (s, w, Z) => {
      const u = c.dir * (s - c.s0);
      const xc = u * ct - w * st;
      const zc0 = u * st + w * ct;
      const yc0 = c.cameraHeightM - Z; // down is +y
      // Pitch (camera tilted down by `pitch`): rotate about the camera x axis.
      const yc = yc0 * cp - zc0 * sp;
      const zc = yc0 * sp + zc0 * cp;
      return { x: c.width / 2 + (c.f * xc) / zc, y: c.height / 2 + (c.f * yc) / zc, z: zc };
    };
  }

  /** Along-track distance of a runner at video time tv. */
  runnerS(key: string, tv: number): number {
    const r = this.runners.find((x) => x.key === key)!;
    return modelD(r.model, this.cfg.startType, tv - r.startVideoS);
  }

  laneW(spec: SyntheticRunnerSpec): number {
    return this.cfg.L + spec.laneOffsetM;
  }

  /** Body pose of a runner at video time tv (joint positions: u forward of the hip line, z height). */
  pose(spec: SyntheticRunnerSpec, tv: number): RunnerPose {
    const r = this.runners.find((x) => x.key === spec.key)!;
    const t = tv - r.startVideoS;
    const H = spec.heightM;
    const s = Math.max(0, this.runnerS(spec.key, tv));
    const ph = t <= 0 ? 0 : this.phase.get(spec.key)![Math.min(Math.floor(t * 1000), this.phase.get(spec.key)!.length - 1)];
    const v = modelV(spec.model, this.cfg.startType, t);
    const a = t <= 0 ? 0 : (spec.model.vmax / spec.model.tau) * Math.exp(-t / spec.model.tau);
    const thigh = 0.245 * H;
    const shin = 0.246 * H;
    const upper = 0.17 * H;
    const fore = 0.15 * H;
    const j = {} as RunnerPose['joints'];
    if (t <= 0) {
      // "Set" position in the blocks: hips up, shoulders over the hands.
      const hip = { u: -0.25 * H, z: 0.42 * H };
      j.hip = hip;
      j.shoulder = { u: 0.05 * H, z: 0.44 * H };
      j.neck = { u: 0.1 * H, z: 0.45 * H };
      j.head = { u: 0.16 * H, z: 0.44 * H };
      j.handL = j.handR = { u: 0.06 * H, z: 0 };
      j.elbowL = j.elbowR = { u: 0.06 * H, z: 0.22 * H };
      j.kneeL = { u: -0.1 * H, z: 0.16 * H };
      j.ankleL = { u: -0.3 * H, z: 0.04 * H };
      j.toeL = { u: -0.24 * H, z: 0 };
      j.kneeR = { u: -0.32 * H, z: 0.12 * H };
      j.ankleR = { u: -0.5 * H, z: 0.06 * H };
      j.toeR = { u: -0.45 * H, z: 0 };
      return { key: spec.key, s, laneW: this.laneW(spec), joints: centreOnTorso(j) };
    }
    // Forward lean follows acceleration: steep in the drive phase, upright at top speed.
    const lean = Math.min(0.75, 0.06 + 0.075 * a);
    const hipZ = 0.52 * H - 0.08 * H * Math.min(1, a / 6) + 0.015 * H * Math.abs(Math.cos(ph));
    const hip = { u: 0, z: hipZ };
    const torso = 0.29 * H;
    j.hip = hip;
    j.shoulder = { u: Math.sin(lean) * torso, z: hipZ + Math.cos(lean) * torso };
    j.neck = { u: Math.sin(lean) * (torso + 0.04 * H), z: hipZ + Math.cos(lean) * (torso + 0.04 * H) };
    j.head = { u: Math.sin(lean) * (torso + 0.11 * H), z: hipZ + Math.cos(lean) * (torso + 0.11 * H) };
    const amp = Math.min(1, 0.35 + v / 12);
    const leg = (p: number) => {
      const swing = amp * 0.75 * Math.sin(p) + 0.1; // thigh angle from vertical, forward +
      const knee = 0.25 + amp * 1.3 * Math.max(0, Math.sin(p + 1.9)); // knee flexion
      const kneeP = { u: hip.u + Math.sin(swing) * thigh, z: hip.z - Math.cos(swing) * thigh };
      const shinA = swing - knee;
      const ankle = { u: kneeP.u + Math.sin(shinA) * shin, z: Math.max(0.02 * H, kneeP.z - Math.cos(shinA) * shin) };
      const toe = { u: ankle.u + 0.07 * H, z: Math.max(0, ankle.z - 0.03 * H) };
      return { knee: kneeP, ankle, toe };
    };
    const arm = (p: number) => {
      const swing = -amp * 0.9 * Math.sin(p) + lean;
      const elbow = { u: j.shoulder.u + Math.sin(swing) * upper, z: j.shoulder.z - Math.cos(swing) * upper };
      const foreA = swing + 1.35;
      return { elbow, hand: { u: elbow.u + Math.sin(foreA) * fore, z: elbow.z - Math.cos(foreA) * fore } };
    };
    const L = leg(ph);
    const R = leg(ph + Math.PI);
    const AL = arm(ph + Math.PI);
    const AR = arm(ph);
    j.kneeL = L.knee;
    j.ankleL = L.ankle;
    j.toeL = L.toe;
    j.kneeR = R.knee;
    j.ankleR = R.ankle;
    j.toeR = R.toe;
    j.elbowL = AL.elbow;
    j.handL = AL.hand;
    j.elbowR = AR.elbow;
    j.handR = AR.hand;
    return { key: spec.key, s, laneW: this.laneW(spec), joints: centreOnTorso(j) };
  }

  /** Ground-truth runner box and torso point in screen pixels at a frame (stands in for detection). */
  truthAt(frame: number): { key: string; box: { x: number; y: number; w: number; h: number }; torso: { x: number; y: number }; footY: number }[] {
    const tv = this.pts[Math.max(0, Math.min(this.pts.length - 1, frame))];
    return this.cfg.runners.map((spec) => {
      const p = this.pose(spec, tv);
      const pts = Object.values(p.joints).map((jt) => this.project(p.s + jt.u, p.laneW, jt.z, tv));
      const headR = (this.cfg.f * 0.065 * spec.heightM) / Math.max(0.1, pts[0].z);
      const xs = pts.map((q) => q.x);
      const ys = pts.map((q) => q.y);
      const minY = Math.min(...ys) - headR;
      const maxY = Math.max(...ys);
      const sh = this.project(p.s + p.joints.shoulder.u, p.laneW, p.joints.shoulder.z, tv);
      const hp = this.project(p.s + p.joints.hip.u, p.laneW, p.joints.hip.z, tv);
      return {
        key: spec.key,
        box: { x: Math.min(...xs) - headR, y: minY, w: Math.max(...xs) - Math.min(...xs) + 2 * headR, h: maxY - minY },
        torso: { x: 0.5 * (sh.x + hp.x), y: 0.5 * (sh.y + hp.y) },
        footY: maxY,
      };
    });
  }

  /** Tripod calibration lines across runner A's lane at the start, each mark and the finish. */
  /** Lines tapped where each painted line meets runner A's lane. Tripod: any frame. Pan: on the frame
   *  runner A crosses the line (where a coach would place it), recorded with the line. */
  calibrationLines(): CalibrationLine[] {
    const w = this.cfg.L + this.cfg.runners[0].laneOffsetM;
    const A = this.runners[0];
    const pan = this.cfg.variant !== 'tripod60';
    return [0, ...this.cfg.marksM, this.cfg.distanceM].map((s) => {
      const frame = pan ? this.firstFrameAtOrAfter(A.startVideoS + modelTimeAtDistance(A.model, this.cfg.startType, s)) : undefined;
      const tv = frame === undefined ? 0 : this.pts[frame];
      const n = this.project(s, w - LANE_WIDTH_M / 2, 0, tv);
      const f = this.project(s, w + LANE_WIDTH_M / 2, 0, tv);
      const role: CalibrationLine['role'] = s === 0 ? 'start' : s === this.cfg.distanceM ? 'finish' : 'mid';
      return { role, distanceM: s, near: { x: n.x, y: n.y }, far: { x: f.x, y: f.y }, ...(frame === undefined ? {} : { frame }) };
    });
  }
}

/** Shift joints so the torso point (hip–shoulder midpoint) is at u = 0: the model distance is the torso's. */
function centreOnTorso(j: RunnerPose['joints']): RunnerPose['joints'] {
  const du = 0.5 * (j.hip.u + j.shoulder.u);
  const out = {} as RunnerPose['joints'];
  for (const k of Object.keys(j) as JointName[]) out[k] = { u: j[k].u - du, z: j[k].z };
  return out;
}
