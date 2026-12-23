// Tracking orchestration (brief §4.2 + camera motion for §4.4). Pure TS: frames come from an injected
// provider (the app: video frames → worker MediaPipe; tests and demo: synthetic boxes with noise and real
// rendered pixels). Output is JSON-serialisable so it can be cached per video.
//
// Two passes. First the camera, in time order over the whole range: background motion between neighbouring (and
// some older) frames, then one consistent path of rotations and zoom (cameraPath.ts). Then the runner, outwards
// from the tapped frame: predict where they will be from that path, search only there, associate. The camera
// pass must not start at the tap: in the middle of a fast pan the runners and graphics, which stay put on
// screen, are easily mistaken for the background. It is also reused when a second runner is tracked.

import type { Box, Detection, TrackPoint } from './tracker';
import { pickSeed, torsoFromBox } from './tracker';
import { CAMERA_AWARE, FOLLOWER_DEFAULTS, RunnerFollower } from './follower';
import { captureTimes, planSampling } from './sampling';
import { bootstrapMotion, buildPyramid, composeSimilarity, estimateEgoMotion, findCorners, IDENTITY, OverlayMask, type Pyramid, type Similarity } from './egoMotion';
import { apply, distort, mul, solveCameraPath, undistort, transpose, type CameraPose, type PairMatches, type Vec3 } from './cameraPath';
import type { GrayImage } from './motion';
import { poseAt } from './trackCamera';
import { LaneGuide } from './laneGuide';
import { median } from './numeric';

export interface TrackingProvider {
  /** People in a frame. `rois` (video pixels) limits the search to those windows; undefined = whole frame. */
  detections(frame: number, rois?: Box[]): Promise<Detection[]>;
  /** Downscaled grayscale frame for camera motion, or null if unavailable. */
  gray(frame: number): Promise<GrayImage | null>;
  /** After a frame was fetched: true if the browser could not display it and gave a neighbour's picture. */
  unavailable?(frame: number): boolean;
  /** Hint that this frame is needed next, so it can be decoded meanwhile. */
  prepare?(frame: number): void;
}

export interface PanSample {
  frame: number;
  t: number;
  /** Accumulated camera pan (radians, + = towards screen +x) relative to the first keyframe. */
  pan: number;
  pitch: number;
}

/** Camera orientation (reference = first keyframe) and focal length in full-resolution pixels. */
export interface PoseSample extends CameraPose {
  frame: number;
  t: number;
}

export type PanStatus = 'tripod' | 'pan' | 'failed';

export interface TrackingData {
  version: 3;
  seed: { frame: number; x: number; y: number };
  points: TrackPoint[];
  framesAnalysed: number[];
  /** Frames not analysed for the runner: identical to the one before (e.g. 25 fps footage stored at 30 fps), or
   *  not displayable by this browser. */
  repeated: number[];
  /** Radial distortion of the lens. `poses` describe an ideal camera: put pixels through `undistort` first. */
  k1: number;
  pans: PanSample[];
  /** Full camera path (rotation and zoom). Empty for a tripod or when the motion could not be measured. */
  poses: PoseSample[];
  panStatus: PanStatus;
  /** Median reprojection error of background points after the solve, as an angle (radians). */
  panSpreadRad: number;
  /** Fraction of keyframe pairs with a usable camera-motion estimate. */
  panCoverage: number;
  /** Suggested first-movement frame (block / standing starts), if found. */
  startSuggestion: number | null;
  createdAt: number;
}

export const TRACKING_VERSION = 3;

export interface TrackingInput {
  pts: readonly number[];
  slowMo: number;
  startFrame: number;
  finishFrame: number;
  anchorFrames: number[];
  seed: { frame: number; x: number; y: number };
  provider: TrackingProvider;
  /** Assumed focal length in pixels at full frame resolution (starting point only), frame width (full), and
   *  gray downscale factor. */
  fFull: number;
  widthFull: number;
  heightFull?: number;
  grayDownscale: number;
  cameraKind: 'tripod' | 'pan';
  startType: 'blocks' | 'standing' | 'flying';
  /** The provider returns everybody whatever the window (synthetic clips): looking again is pointless. */
  singleLook?: boolean;
  /** Earlier tracking of the same clip: its camera path is reused when it covers the range needed. */
  previous?: TrackingData | null;
  onProgress?: (done: number, total: number, stage: TrackingStage) => void;
  signal?: { aborted: boolean };
}

export type TrackingStage = 'camera' | 'runner';

export class TrackingCancelled extends Error {}
export class RunnerNotFound extends Error {}

/** Windows of several sizes around the tap, because the runner's size is not known yet. */
function seedWindows(tap: { x: number; y: number }, widthFull: number): Box[] {
  return [0.1, 0.16, 0.26, 0.42].map((k) => ({ x: tap.x - (k * widthFull) / 2, y: tap.y - (k * widthFull) / 2, w: k * widthFull, h: k * widthFull }));
}

/** Older keyframes each new one is also matched against (limits drift). */
const LINK_LAGS = [6, 15];

const UPRIGHT_AFTER_S = 1.8;

interface CameraMotion {
  poses: PoseSample[];
  k1: number;
  repeated: number[];
  status: PanStatus;
  spreadRad: number;
  coverage: number;
}

async function measureCamera(input: TrackingInput, wanted: readonly number[], progress: (done: number) => void): Promise<CameraMotion> {
  const { pts, provider } = input;
  const none = (status: PanStatus): CameraMotion => ({ poses: [], k1: 0, repeated: [], status, spreadRad: 0, coverage: status === 'tripod' ? 1 : 0 });
  const overlay = new OverlayMask();
  const pairs: PairMatches[] = [];
  const steps: Similarity[] = [];
  const repeated: number[] = [];
  const ring: { i: number; pyr: Pyramid; cum: Similarity }[] = [];
  let step = IDENTITY;
  let tried = 0;
  let good = 0;
  let width = 0;
  let height = 0;
  /** Frames really seen, in order; everything below is indexed by position in this list. */
  const frames: number[] = [];
  let asked = 0;
  // Ask for one frame ahead: decoding runs while the previous frame is being matched.
  const request = (i: number) => {
    const g = i < wanted.length ? provider.gray(wanted[i]) : Promise.resolve(null);
    g.catch(() => undefined);
    return g;
  };
  const LEAD = 6;
  const lead: Pyramid[] = [];
  let next = request(0);
  /** Next frame, 'end' after the last one, or null if the provider has no picture. */
  const take = async (): Promise<Pyramid | 'end' | null> => {
    while (asked < wanted.length) {
      const f = wanted[asked];
      const g = await next;
      next = request(++asked);
      if (provider.unavailable?.(f)) {
        repeated.push(f);
        continue;
      }
      if (!g) return null;
      frames.push(f);
      return buildPyramid(g);
    }
    return 'end';
  };
  // The clip may begin mid-pan: get the initial camera speed from the first few frames together.
  while (lead.length < LEAD) {
    const pyr = await take();
    if (!pyr) return none('failed');
    if (pyr === 'end') break;
    lead.push(pyr);
  }
  if (lead.length < 2) return none('failed');
  step = bootstrapMotion(lead);
  let prev = lead[0];
  width = prev.levels[0].width;
  height = prev.levels[0].height;
  ring.push({ i: 0, pyr: prev, cum: IDENTITY });

  for (let i = 1; ; i++) {
    if (input.signal?.aborted) throw new TrackingCancelled('Tracking cancelled');
    const cur = i < lead.length ? lead[i] : await take();
    if (!cur) return none('failed');
    if (cur === 'end') break;
    const changed = overlay.update(prev.levels[0], cur.levels[0]);
    const same = changed < 0.01;
    const usable = (p: { x: number; y: number }) => overlay.coverage() > 0.3 || !overlay.has(p.x, p.y);
    const e = estimateEgoMotion(prev, cur, {
      predicted: same ? IDENTITY : step,
      corners: findCorners(prev.levels[0], 16, 9, 2).filter(usable),
      moving: changed > 0.35,
      priorSigmaPx: 0.0125 * width,
      tolPx: 1.2,
      radiusPx: same ? 0 : 0.0375 * width,
    });
    tried++;
    if (e.ok) {
      good++;
      pairs.push({ from: i - 1, to: i, matches: e.matches });
    }
    const motion = e.ok ? e.sim : same ? IDENTITY : step;
    if (same) repeated.push(frames[i]);
    else step = motion;
    steps.push(motion);
    for (const r of ring) r.cum = composeSimilarity(motion, r.cum);
    if (i % 3 === 0) {
      for (const lag of LINK_LAGS) {
        const r = ring.find((q) => i - q.i === lag);
        if (!r || Math.hypot(r.cum.tx, r.cum.ty) > 0.6 * width) continue;
        const er = estimateEgoMotion(r.pyr, cur, {
          predicted: r.cum,
          corners: findCorners(r.pyr.levels[0], 16, 9, 2).filter(usable),
          moving: changed > 0.35 && Math.hypot(r.cum.tx, r.cum.ty) > 3,
          priorSigmaPx: 0.01 * width,
          tolPx: 1.5,
          radiusPx: 0,
        });
        if (er.ok) pairs.push({ from: r.i, to: i, matches: er.matches });
      }
    }
    ring.push({ i, pyr: cur, cum: IDENTITY });
    if (ring.length > LINK_LAGS[LINK_LAGS.length - 1] + 1) ring.shift();
    prev = cur;
    progress(asked);
  }

  const coverage = tried ? good / tried : 0;
  if (coverage < 0.6) return none('failed');
  const zoom = [1];
  let cum = IDENTITY;
  let maxShift = 0;
  steps.forEach((st, i) => {
    cum = composeSimilarity(st, cum);
    zoom.push(zoom[i] * Math.hypot(st.a, st.b));
    maxShift = Math.max(maxShift, Math.hypot(cum.tx, cum.ty));
  });
  if (maxShift < 0.003 * width) return none('tripod');
  const f0 = input.fFull / input.grayDownscale;
  const res = solveCameraPath({ n: frames.length, pairs, width, height, zoom, fStarts: [f0, 2.2 * f0, 5 * f0], fPrior: f0, distortion: true });
  if (!(res.residualPx < 1.5)) return none('failed');
  return {
    poses: res.poses.map((q, i) => ({ frame: frames[i], t: pts[frames[i]], R: q.R, f: q.f * input.grayDownscale })),
    k1: res.k1,
    repeated,
    status: 'pan',
    spreadRad: res.residualPx / median(res.poses.map((q) => q.f)),
    coverage,
  };
}

/** Where a background point seen at time ta appears at time tb, and how much larger. */
function backgroundWarp(poses: readonly PoseSample[], k1: number, cx: number, cy: number, ta: number, tb: number): { map: (x: number, y: number) => { x: number; y: number }; zoom: number } {
  if (!poses.length) return { map: (x, y) => ({ x, y }), zoom: 1 };
  const A = poseAt(poses, ta);
  const B = poseAt(poses, tb);
  const R = mul(B.R, transpose(A.R));
  return {
    map: (x, y) => {
      const u = undistort(x, y, k1, 2 * cx, 2 * cy);
      const q = apply(R, [(u.x - cx) / A.f, (u.y - cy) / A.f, 1] as Vec3);
      return distort(cx + (B.f * q[0]) / q[2], cy + (B.f * q[1]) / q[2], k1, 2 * cx, 2 * cy);
    },
    zoom: B.f / A.f,
  };
}

export async function runTracking(input: TrackingInput): Promise<TrackingData> {
  const { pts, provider, seed } = input;
  const plan = planSampling(pts, input.slowMo, [input.startFrame, input.finishFrame, ...input.anchorFrames], { baseHz: 30 });
  const camFrames = plan.keyframes;

  // The tapped person first, so a bad tap is reported at once rather than after the camera pass.
  const seedDet = pickSeed((await provider.detections(seed.frame, seedWindows(seed, input.widthFull))).filter((d) => near(d.box, seed)), seed);
  if (!seedDet) throw new RunnerNotFound('No person was found where you tapped. Step to a frame where the runner is clearly visible (upright, not hidden) and tap their torso.');

  // ---------- Camera ----------
  const old = input.previous;
  const covers = !!old && old.poses.length > 0 && old.poses[0].frame <= camFrames[0] && old.poses[old.poses.length - 1].frame >= camFrames[camFrames.length - 1];
  const needCamera = input.cameraKind !== 'tripod' && !covers;
  const total = (needCamera ? camFrames.length : 0) + new Set([...plan.frames, seed.frame]).size;
  let camera: CameraMotion;
  if (covers) camera = { poses: old!.poses, k1: old!.k1, repeated: old!.repeated, status: 'pan', spreadRad: old!.panSpreadRad, coverage: old!.panCoverage };
  else if (needCamera) camera = await measureCamera(input, camFrames, (n) => input.onProgress?.(n, total, 'camera'));
  else camera = { poses: [], k1: 0, repeated: [], status: 'tripod', spreadRad: 0, coverage: 1 };
  const before = needCamera ? camFrames.length : 0;

  // ---------- Runner ----------
  const repeated = new Set(camera.repeated);
  repeated.delete(seed.frame);
  const frames = [...new Set([...plan.frames, seed.frame])].filter((f) => !repeated.has(f)).sort((a, b) => a - b);
  const si = frames.indexOf(seed.frame);
  const captured = captureTimes(camFrames, pts, repeated);
  const timeOf = (f: number) => captured.get(f) ?? pts[f];
  const seedPoint: TrackPoint = {
    frame: seed.frame,
    t: pts[seed.frame],
    box: seedDet.box,
    torso: seedDet.torso ?? torsoFromBox(seedDet.box),
    footY: seedDet.footY ?? seedDet.box.y + seedDet.box.h,
    source: 'detect',
    cost: 0,
  };
  const points: TrackPoint[] = [seedPoint];
  const cx = input.widthFull / 2;
  const cy = input.heightFull ? input.heightFull / 2 : (input.widthFull * 9) / 32;
  const base = camera.status === 'failed' ? FOLLOWER_DEFAULTS : CAMERA_AWARE;
  // Not in the first strides out of the blocks: the torso is still rising.
  const guide = camera.poses.length ? new LaneGuide(cx, cy) : null;
  const uprightFrom = input.startType === 'flying' ? -Infinity : pts[input.startFrame] + UPRIGHT_AFTER_S * input.slowMo;
  const learn = (p: TrackPoint) => {
    if (guide && p.t > uprightFrom) guide.add(p.t, poseAt(camera.poses, p.t), undistort(p.torso.x, p.torso.y, camera.k1, 2 * cx, 2 * cy), p.box.h);
  };
  learn(seedPoint);
  let done = before + 1;
  for (const dir of [1, -1] as const) {
    const follower = new RunnerFollower({ ...seedPoint, t: timeOf(seed.frame) }, seedDet.hist, { ...base, maxGapS: base.maxGapS * input.slowMo });
    for (let i = si + dir; i >= 0 && i < frames.length; i += dir) {
      if (input.signal?.aborted) throw new TrackingCancelled('Tracking cancelled');
      const fr = frames[i];
      const t = timeOf(fr);
      input.onProgress?.(++done, total, 'runner');
      const { map, zoom } = backgroundWarp(camera.poses, camera.k1, cx, cy, pts[frames[i - dir]], pts[fr]);
      follower.moveWithCamera(map, zoom);
      follower.setLane(guide && pts[fr] > uprightFrom ? guide.line(pts[fr], poseAt(camera.poses, pts[fr])) : null);
      if (follower.expired(t)) break;
      const w = follower.searchWindow(t);
      const ahead = frames[i + dir];
      if (ahead !== undefined) provider.prepare?.(ahead);
      let m = follower.match(t, await provider.detections(fr, [w]));
      // Second look unless the match is convincing: another crop changes what the detector sees (it is sensitive
      // to scale and framing), e.g. it separates two runners that one crop puts in a single box.
      if (!input.singleLook) {
        for (const k of [0.7, 1.45]) {
          if (m && follower.convincing(m)) break;
          const alt = follower.match(t, await provider.detections(fr, [{ x: w.x + (w.w * (1 - k)) / 2, y: w.y + (w.h * (1 - k)) / 2, w: w.w * k, h: w.h * k }]));
          if (alt && (!m || alt.cost < m.cost)) m = alt;
        }
      }
      const p = m && follower.accept(fr, t, m);
      if (p) learn({ ...p, t: pts[fr] });
      if (p) points.push(Math.abs(t - pts[fr]) > 1e-6 ? { ...p, t: pts[fr], tc: t } : p);
      else follower.miss();
    }
  }
  points.sort((a, b) => a.frame - b.frame);

  const pans: PanSample[] = camera.poses.length
    ? camera.poses.map((q) => {
        const fwd = apply(transpose(q.R), [0, 0, 1]);
        return { frame: q.frame, t: q.t, pan: Math.atan2(fwd[0], fwd[2]), pitch: Math.asin(Math.max(-1, Math.min(1, fwd[1]))) };
      })
    : frames.map((fr) => ({ frame: fr, t: pts[fr], pan: 0, pitch: 0 }));
  return {
    version: TRACKING_VERSION,
    seed,
    points,
    framesAnalysed: frames,
    repeated: camera.repeated,
    pans,
    poses: camera.poses,
    k1: camera.k1,
    panStatus: camera.status,
    panSpreadRad: camera.spreadRad,
    panCoverage: camera.coverage,
    startSuggestion: input.startType === 'flying' ? null : suggestFirstMovement(points, pts, input.startFrame, input.slowMo),
    createdAt: Date.now(),
  };
}

const near = (b: Box, p: { x: number; y: number }) => p.x >= b.x - 0.35 * b.w && p.x <= b.x + 1.35 * b.w && p.y >= b.y - 0.2 * b.h && p.y <= b.y + 1.2 * b.h;

/**
 * First visible movement: the first frame where the runner's box shape departs from the still "set"
 * baseline by more than noise, for at least two consecutive analysed frames. Only a suggestion.
 */
export function suggestFirstMovement(points: readonly TrackPoint[], pts: readonly number[], nearFrame: number, slowMo: number): number | null {
  const tNear = pts[nearFrame] / slowMo;
  const win = points.filter((p) => Math.abs(p.t / slowMo - tNear) <= 0.5);
  if (win.length < 6) return null;
  const base = win.filter((p) => p.t / slowMo < tNear - 0.15);
  if (base.length < 3) return null;
  const feat = (p: TrackPoint) => [p.box.h, p.box.w, p.box.x + p.box.w / 2];
  const bf = [0, 1, 2].map((k) => median(base.map((p) => feat(p)[k])));
  const noise = [0, 1, 2].map((k) => Math.max(1, median(base.map((p) => Math.abs(feat(p)[k] - bf[k]))) * 1.4826));
  const hRef = bf[0];
  const moved = (p: TrackPoint) => feat(p).some((v, k) => Math.abs(v - bf[k]) > Math.max(4 * noise[k], 0.04 * hRef));
  for (let i = 0; i + 1 < win.length; i++) {
    if (win[i].t / slowMo < tNear - 0.15) continue;
    if (moved(win[i]) && moved(win[i + 1])) return win[i].frame;
  }
  return null;
}

/** Pan at any video time, interpolated linearly between keyframes (clamped). */
export function panAt(pans: readonly PanSample[], t: number): { pan: number; pitch: number } {
  if (pans.length === 0) return { pan: 0, pitch: 0 };
  if (t <= pans[0].t) return { pan: pans[0].pan, pitch: pans[0].pitch };
  const last = pans[pans.length - 1];
  if (t >= last.t) return { pan: last.pan, pitch: last.pitch };
  let lo = 0;
  let hi = pans.length - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (pans[m].t <= t) lo = m;
    else hi = m;
  }
  const a = pans[lo];
  const b = pans[hi];
  const u = (t - a.t) / (b.t - a.t);
  return { pan: a.pan + u * (b.pan - a.pan), pitch: a.pitch + u * (b.pitch - a.pitch) };
}
