// Tracking orchestration (brief §4.2 + camera motion for §4.4). Pure TS: frames come from an injected
// provider (the app: video frames → worker MediaPipe; tests and demo: synthetic boxes with noise and real
// rendered pixels). Output is JSON-serialisable so it can be cached per video.
//
// Two passes. First the camera, in time order over the whole range: background motion between neighbouring (and
// some older) frames, then one consistent path of rotations and zoom (cameraPath.ts). Then the runners. Everybody
// who runs is detected (packSearch.ts) and followed together (pack.ts), and the tap only says which of them is
// wanted: following one person alone jumps to a neighbour whenever two overlap. The camera pass must not start at
// the tap: in the middle of a fast pan the runners and graphics, which stay put on screen, are easily mistaken for
// the background. Camera and tracks are reused when another runner is tapped. If the camera motion could not be
// measured, the older single-runner follower (follower.ts) is used.

import { secondLook } from './secondLook';
import type { Box, Detection, TrackPoint } from './tracker';
import { pickSeed, torsoFromBox } from './tracker';
import { CAMERA_AWARE, FOLLOWER_DEFAULTS, RunnerFollower } from './follower';
import { captureTimes, planSampling } from './sampling';
import { bootstrapMotion, buildPyramid, composeSimilarity, estimateEgoMotion, findCorners, findSites, IDENTITY, OverlayMask, settleMotion, type Pyramid, type Similarity } from './egoMotion';
import { apply, distort, mul, solveCameraPath, undistort, transpose, type CameraPose, type PairMatches, type Vec3 } from './cameraPath';
import type { GrayImage } from './motion';
import { poseAt } from './trackCamera';
import { LaneGuide } from './laneGuide';
import { findStripes, type Stripe } from './laneLines';
import { firstMovement, type StillFrame } from './firstMovement';
import { followPack, type PackFrame } from './pack';
import { PackWatch } from './packSearch';
import { median } from './numeric';

export interface TrackingProvider {
  /** People in a frame. `rois` (video pixels) limits the search to those windows; undefined = whole frame. */
  detections(frame: number, rois?: Box[]): Promise<Detection[]>;
  /** Everybody in these windows, overlapping people included. Without it only the tapped runner is followed. */
  crowd?(frame: number, windows: Box[], bystanders?: Box[]): Promise<Detection[]>;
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
  version: 8;
  seed: { frame: number; x: number; y: number };
  points: TrackPoint[];
  /** Everybody who was followed, the chosen runner included. Empty when only one was followed. */
  pack: TrackPoint[][];
  framesAnalysed: number[];
  /** Frames not analysed for the runner: identical to the one before (e.g. 25 fps footage stored at 30 fps), or
   *  not displayable by this browser. */
  repeated: number[];
  /** Radial distortion of the lens. `poses` describe an ideal camera: put pixels through `undistort` first. */
  k1: number;
  pans: PanSample[];
  /** Full camera path (rotation and zoom). Empty for a tripod or when the motion could not be measured. */
  poses: PoseSample[];
  /** Thin bright lines in some of the frames, lane lines among them (panning clips). */
  stripes: { t: number; points: Stripe[] }[];
  panStatus: PanStatus;
  /** Median reprojection error of background points after the solve, as an angle (radians). */
  panSpreadRad: number;
  /** Fraction of keyframe pairs with a usable camera-motion estimate. */
  panCoverage: number;
  /** Suggested first-movement frame (block / standing starts), if found. */
  startSuggestion: number | null;
  createdAt: number;
  /** The coach's answers it was made with (missing in tracks from before they were kept). */
  slowMo?: number;
  cameraKind?: 'tripod' | 'pan';
}

/** Can a new tracking build on this one? Not if the coach has since said something else about slow motion or the camera. */
export function sameAnswers(t: TrackingData, now: { slowMo: number; cameraKind: 'tripod' | 'pan' }): boolean {
  if (t.slowMo !== undefined && Math.abs(t.slowMo / now.slowMo - 1) > 0.05) return false;
  // Without a camera path: was the camera measured and found still, or only said to be?
  return now.cameraKind === 'tripod' ? !t.poses.length : t.poses.length > 0 || t.cameraKind === 'pan';
}

export const TRACKING_VERSION = 8;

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

export type TrackingStage = 'camera' | 'runner' | 'again';

export class TrackingCancelled extends Error {}
export class RunnerNotFound extends Error {}

/** Windows of several sizes around the tap, because the runner's size is not known yet. */
function seedWindows(tap: { x: number; y: number }, widthFull: number): Box[] {
  return [0.1, 0.16, 0.26, 0.42].map((k) => ({ x: tap.x - (k * widthFull) / 2, y: tap.y - (k * widthFull) / 2, w: k * widthFull, h: k * widthFull }));
}

/** Older keyframes each new one is also matched against (limits drift). */
const LINK_LAGS = [6, 15];

const UPRIGHT_AFTER_S = 1.8;

/** Real seconds between frames searched for painted lines. */
const STRIPES_EVERY_S = 0.3;

interface CameraMotion {
  poses: PoseSample[];
  k1: number;
  repeated: number[];
  stripes: TrackingData['stripes'];
  status: PanStatus;
  spreadRad: number;
  coverage: number;
}

/**
 * How much to stretch a dim or flat picture (dusk, indoor hall, haze). What counts as a corner, as texture and as "has
 * changed" is measured in grey levels; without this only the bright on-screen graphics are left, which stand still.
 */
function contrastGain(im: GrayImage): number {
  const { width: W, height: H, data: d } = im;
  // Range of brightness within each block of the picture; the graphics fill only a few of the blocks.
  const ranges: number[] = [];
  for (let j = 0; j < 9; j++) {
    for (let i = 0; i < 16; i++) {
      const v: number[] = [];
      for (let y = Math.floor((j * H) / 9); y < Math.floor(((j + 1) * H) / 9); y += 2) for (let x = Math.floor((i * W) / 16); x < Math.floor(((i + 1) * W) / 16); x += 2) v.push(d[y * W + x]);
      v.sort((a, b) => a - b);
      ranges.push(v[Math.floor(0.95 * v.length)] - v[Math.floor(0.05 * v.length)]);
    }
  }
  ranges.sort((a, b) => a - b);
  // Grain is stretched too, and must not pass for texture: its size, from how pixels differ from their four neighbours.
  const rough: number[] = [];
  for (let y = 1; y < H - 1; y += 3) for (let i = y * W + 1; i < (y + 1) * W - 1; i += 3) rough.push(Math.abs(4 * d[i] - d[i - 1] - d[i + 1] - d[i - W] - d[i + W]));
  const grain = median(rough) / (0.6745 * Math.sqrt(20));
  return Math.max(1, Math.min(4, CONTRAST / Math.max(1, ranges[Math.floor(0.75 * ranges.length)]), GRAIN / Math.max(0.1, grain)));
}
/** Grey levels between dark and bright within the livelier blocks of the picture that need no stretching. */
const CONTRAST = 80;
/** Pixel noise (1σ, grey levels) that stretching may lead to. */
const GRAIN = 4;

/** The same motion going on for `k` times as long. */
function overTime(s: Similarity, k: number): Similarity {
  if (!(k > 0) || !Number.isFinite(k) || Math.abs(k - 1) < 0.02) return s;
  return { a: 1 + k * (s.a - 1), b: k * s.b, tx: k * s.tx, ty: k * s.ty };
}

/** Middle value of several motions, so that one false step among them does not count. */
const typical = (s: readonly Similarity[]): Similarity => ({ a: median(s.map((q) => q.a)), b: median(s.map((q) => q.b)), tx: median(s.map((q) => q.tx)), ty: median(s.map((q) => q.ty)) });

/** Camera path of a clip. Exported so that it can be checked offline, from saved frames. */
export async function measureCamera(input: TrackingInput, wanted: readonly number[], progress: (done: number) => void): Promise<CameraMotion> {
  const { pts, provider } = input;
  const none = (status: PanStatus): CameraMotion => ({ poses: [], k1: 0, repeated: [], stripes: [], status, spreadRad: 0, coverage: status === 'tripod' ? 1 : 0 });
  const overlay = new OverlayMask();
  const pairs: PairMatches[] = [];
  const steps: Similarity[] = [];
  const repeated: number[] = [];
  const stripes: TrackingData['stripes'] = [];
  const ring: { i: number; pyr: Pyramid; cum: Similarity }[] = [];
  let step = IDENTITY;
  /** Seconds between the two frames `step` was measured on. */
  let stepS = 1;
  /** The last few steps, per second. */
  const recent: Similarity[] = [];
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
  let gain: number | null = null;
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
      if (pts[f] - (stripes[stripes.length - 1]?.t ?? -Infinity) >= STRIPES_EVERY_S * input.slowMo) stripes.push({ t: pts[f], points: findStripes(g, input.grayDownscale) });
      gain ??= contrastGain(g);
      return buildPyramid(gain > 1 ? { ...g, data: g.data.map((v) => v * gain!) } : g);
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
  stepS = median(frames.slice(1).map((f, i) => pts[f] - pts[frames[i]]));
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
    // A frame may be missing (not displayable, or never recorded): the camera has turned that much further.
    const dt = pts[frames[i]] - pts[frames[i - 1]];
    const expected = overTime(step, dt / stepS);
    const moving = changed > 0.35;
    const usable = (p: { x: number; y: number }) => overlay.coverage() > 0.3 || !overlay.has(p.x, p.y);
    const corners = findCorners(prev.levels[0], 16, 9, 2).filter(usable);
    const e = estimateEgoMotion(prev, cur, {
      predicted: same ? IDENTITY : expected,
      corners,
      moving,
      priorSigmaPx: 0.0125 * width,
      tolPx: 1.2,
      radiusPx: same ? 0 : 0.0375 * width,
    });
    tried++;
    let motion = same ? IDENTITY : expected;
    if (e.ok) good++;
    if (e.ok || !same) {
      const sites = findSites(prev.levels[0], corners).filter(usable);
      const usual = recent.length ? overTime(typical(recent), dt) : expected;
      const m = settleMotion(prev, cur, sites, e.ok ? e : null, same ? [] : [expected, usual], moving, 1.2, usual, recent.length < 3);
      motion = m.sim;
      if (m.matches.length) pairs.push({ from: i - 1, to: i, matches: m.matches, fine: m.fine, tracked: e.ok ? e.matches : [] });
    }
    if (same) repeated.push(frames[i]);
    else {
      step = motion;
      stepS = dt;
      recent.push(overTime(motion, 1 / dt));
      if (recent.length > 9) recent.shift();
    }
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
    stripes,
    status: 'pan',
    spreadRad: res.residualPx / median(res.poses.map((q) => q.f)),
    coverage,
  };
}

/** Where a background point seen at time ta appears at time tb, and how much larger. */
export function backgroundWarp(poses: readonly PoseSample[], k1: number, cx: number, cy: number, ta: number, tb: number): { map: (x: number, y: number) => { x: number; y: number }; zoom: number } {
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

/** The track of the person at a spot in a frame, from the tracks of everybody. */
export function trackAt(pack: readonly TrackPoint[][], seed: { frame: number; x: number; y: number }): TrackPoint[] | null {
  let best: TrackPoint[] | null = null;
  let least = 0.45; // body heights: a tap may be on the head or the thigh
  for (const track of pack) {
    let b = track.findIndex((p) => p.frame >= seed.frame);
    if (b < 0) b = track.length - 1;
    const a = track[b].frame > seed.frame && b > 0 ? b - 1 : b;
    const A = track[a];
    const B = track[b];
    if (Math.min(Math.abs(A.frame - seed.frame), Math.abs(B.frame - seed.frame)) > 12) continue;
    const u = B.frame > A.frame ? (seed.frame - A.frame) / (B.frame - A.frame) : 0;
    const h = A.box.h + u * (B.box.h - A.box.h);
    const dx = (A.torso.x + u * (B.torso.x - A.torso.x) - seed.x) / h;
    const dy = (A.torso.y + u * (B.torso.y - A.torso.y) - seed.y) / h;
    // Up and down matters less than sideways; prefer the longer of two readings of one person.
    const e = Math.hypot(dx, 0.6 * dy) + (A.frame === seed.frame || B.frame === seed.frame ? 0 : 0.05) - Math.min(0.05, track.length / 4000);
    if (e < least) {
      least = e;
      best = track;
    }
  }
  return best;
}

export async function runTracking(input: TrackingInput): Promise<TrackingData> {
  const { pts, provider, seed } = input;
  const plan = planSampling(pts, input.slowMo, [input.startFrame, input.finishFrame, ...input.anchorFrames], { baseHz: 30 });
  const camFrames = plan.keyframes;

  // Everybody was followed before: only the choice of runner is new.
  const prior = input.previous && sameAnswers(input.previous, input) ? input.previous : null;
  // Away from the marks not every planned frame is looked at (thinOut), so its ends may lie a little inside the plan's.
  const slack = input.slowMo / 15;
  const reaches = (done: readonly number[]) => done.length > 0 && pts[done[0]] <= pts[plan.frames[0]] + slack && pts[done[done.length - 1]] >= pts[plan.frames[plan.frames.length - 1]] - slack;
  if (prior?.pack.length && reaches(prior.framesAnalysed)) {
    const points = trackAt(prior.pack, seed);
    if (points) {
      const all = await fillHoles(input, prior, points, prior.pack, plan.frames, prior.framesAnalysed);
      return { ...prior, seed, points: all, startSuggestion: await suggestStart(input, prior, all, prior.pack), createdAt: Date.now() };
    }
  }

  // The tapped person first, so a bad tap is reported at once rather than after the camera pass.
  const seedDet = pickSeed((await provider.detections(seed.frame, seedWindows(seed, input.widthFull))).filter((d) => near(d.box, seed)), seed);
  if (!seedDet) throw new RunnerNotFound('No person was found where you tapped. Step to a frame where the runner is clearly visible (upright, not hidden) and tap their torso.');

  // ---------- Camera ----------
  const old = prior;
  const covers = !!old && old.poses.length > 0 && old.poses[0].frame <= camFrames[0] && old.poses[old.poses.length - 1].frame >= camFrames[camFrames.length - 1];
  const needCamera = input.cameraKind !== 'tripod' && !covers;
  const total = (needCamera ? camFrames.length : 0) + new Set([...plan.frames, seed.frame]).size;
  let camera: CameraMotion;
  if (covers) camera = { poses: old!.poses, k1: old!.k1, repeated: old!.repeated, stripes: old!.stripes, status: 'pan', spreadRad: old!.panSpreadRad, coverage: old!.panCoverage };
  else if (needCamera) camera = await measureCamera(input, camFrames, (n) => input.onProgress?.(n, total, 'camera'));
  else camera = { poses: [], k1: 0, repeated: [], stripes: [], status: 'tripod', spreadRad: 0, coverage: 1 };
  const before = needCamera ? camFrames.length : 0;

  // ---------- Runner ----------
  const repeated = new Set(camera.repeated);
  repeated.delete(seed.frame);
  const frames = [...new Set([...plan.frames, seed.frame])].filter((f) => !repeated.has(f)).sort((a, b) => a - b);
  const si = frames.indexOf(seed.frame);
  const captured = captureTimes(camFrames, pts, repeated);
  const timeOf = (f: number) => captured.get(f) ?? pts[f];
  const cx = input.widthFull / 2;
  const cy = input.heightFull ? input.heightFull / 2 : (input.widthFull * 9) / 32;

  let pack: TrackPoint[][] = [];
  let chosen: TrackPoint[] | null = null;
  let looked = frames;
  if (provider.crowd && camera.status !== 'failed') {
    looked = thinOut(frames, pts, input.slowMo, input, seed.frame);
    pack = await followEverybody(input, camera, looked, seedDet, timeOf, (n) => input.onProgress?.(before + n, before + looked.length, 'runner'));
    chosen = trackAt(pack, seed);
    if (!chosen) looked = frames;
  }

  const seedPoint: TrackPoint = {
    frame: seed.frame,
    t: pts[seed.frame],
    box: seedDet.box,
    torso: seedDet.torso ?? torsoFromBox(seedDet.box),
    footY: seedDet.footY ?? seedDet.box.y + seedDet.box.h,
    source: 'detect',
    cost: 0,
  };
  const points: TrackPoint[] = chosen ? [...chosen] : [seedPoint];
  const base = camera.status === 'failed' ? FOLLOWER_DEFAULTS : CAMERA_AWARE;
  // Not in the first strides out of the blocks: the torso is still rising.
  const guide = camera.poses.length ? new LaneGuide(cx, cy) : null;
  const uprightFrom = input.startType === 'flying' ? -Infinity : pts[input.startFrame] + UPRIGHT_AFTER_S * input.slowMo;
  const learn = (p: TrackPoint) => {
    if (guide && p.t > uprightFrom) guide.add(p.t, poseAt(camera.poses, p.t), undistort(p.torso.x, p.torso.y, camera.k1, 2 * cx, 2 * cy), p.box.h);
  };
  learn(seedPoint);
  let done = before + 1;
  for (const dir of chosen ? [] : ([1, -1] as const)) {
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
  const filled = chosen ? await fillHoles(input, camera, points, pack, plan.frames, looked) : points;

  const pans: PanSample[] = camera.poses.length
    ? camera.poses.map((q) => {
        const fwd = apply(transpose(q.R), [0, 0, 1]);
        return { frame: q.frame, t: q.t, pan: Math.atan2(fwd[0], fwd[2]), pitch: Math.asin(Math.max(-1, Math.min(1, fwd[1]))) };
      })
    : frames.map((fr) => ({ frame: fr, t: pts[fr], pan: 0, pitch: 0 }));
  return {
    version: TRACKING_VERSION,
    seed,
    points: filled,
    pack: chosen ? pack : [],
    framesAnalysed: looked,
    repeated: camera.repeated,
    pans,
    poses: camera.poses,
    k1: camera.k1,
    stripes: camera.stripes,
    panStatus: camera.status,
    panSpreadRad: camera.spreadRad,
    panCoverage: camera.coverage,
    startSuggestion: await suggestStart(input, camera, filled, chosen ? pack : []),
    createdAt: Date.now(),
    slowMo: input.slowMo,
    cameraKind: input.cameraKind,
  };
}

/** The chosen runner with a closer look taken wherever they were not found (secondLook.ts). Real video only. */
async function fillHoles(input: TrackingInput, camera: { poses: PoseSample[]; k1: number; repeated: number[] }, points: TrackPoint[], pack: TrackPoint[][], frames: readonly number[], looked: readonly number[]): Promise<TrackPoint[]> {
  if (input.singleLook) return points;
  const { pts, provider } = input;
  const cx = input.widthFull / 2;
  const cy = input.heightFull ? input.heightFull / 2 : (input.widthFull * 9) / 32;
  const repeated = new Set(camera.repeated);
  const captured = captureTimes(camera.poses.map((p) => p.frame), pts, repeated);
  const found = await secondLook({
    points,
    pack,
    frames: frames.filter((f) => !repeated.has(f)),
    race: looked.filter((f) => f >= input.startFrame && f <= input.finishFrame),
    pts,
    slowMo: input.slowMo,
    warp: (from, to) => {
      const { map } = backgroundWarp(camera.poses, camera.k1, cx, cy, pts[from], pts[to]);
      return (p) => map(p.x, p.y);
    },
    detections: (f, window) => {
      if (input.signal?.aborted) throw new TrackingCancelled('Tracking cancelled');
      return provider.detections(f, [window]);
    },
    onProgress: (done, total) => input.onProgress?.(done, total, 'again'),
  });
  const timed = found.map((p) => {
    const tc = captured.get(p.frame);
    return tc !== undefined && Math.abs(tc - p.t) > 1e-6 ? { ...p, tc } : p;
  });
  return [...points, ...timed].sort((a, b) => a.frame - b.frame);
}

/**
 * Between the marks about 15 frames a second are enough to follow a pack, and a thorough look at half the frames
 * tells people apart better than a quick look at all of them. Every frame around the marks, where time is read, while
 * they rise from the blocks (bent double, hard to detect), and into the finish, where they bunch up on the screen.
 */
function thinOut(frames: readonly number[], pts: readonly number[], slowMo: number, marks: { startFrame: number; finishFrame: number; anchorFrames: readonly number[] }, seed: number): number[] {
  const around = (frame: number, before: number, after: number) => [pts[frame] / slowMo - before, pts[frame] / slowMo + after];
  // Around the tap too: that is where the search finds out how fast everybody moves.
  const every = [around(marks.startFrame, 0.25, 1), around(marks.finishFrame, 0.8, 0.25), around(seed, 0.5, 0.5), ...marks.anchorFrames.map((f) => around(f, 0.25, 0.25))];
  const out: number[] = [];
  let last = -Infinity;
  for (const f of frames) {
    const t = pts[f] / slowMo;
    const dense = every.some(([from, to]) => t >= from && t <= to);
    if (dense || t - last >= 1 / 15 - 0.004) {
      out.push(f);
      last = t;
    }
  }
  return out;
}

/** Detect the whole pack in every frame, outwards from the tap, then follow everybody at once. */
async function followEverybody(
  input: TrackingInput,
  camera: CameraMotion,
  frames: readonly number[],
  seedDet: Detection,
  timeOf: (frame: number) => number,
  progress: (done: number) => void,
): Promise<TrackPoint[][]> {
  const { pts, provider, seed } = input;
  const width = input.widthFull;
  const height = input.heightFull ?? (width * 9) / 16;
  const si = frames.indexOf(seed.frame);
  const found = new Map<number, Detection[]>();
  let done = 0;
  for (const dir of [1, -1] as const) {
    const watch = new PackWatch(seedDet.box, pts[seed.frame] / input.slowMo);
    for (let i = dir > 0 ? si : si - 1; i >= 0 && i < frames.length; i += dir) {
      if (input.signal?.aborted) throw new TrackingCancelled('Tracking cancelled');
      const fr = frames[i];
      if (i !== si) {
        const { map, zoom } = backgroundWarp(camera.poses, camera.k1, width / 2, height / 2, pts[frames[i - dir]], pts[fr]);
        watch.advance(timeOf(fr) / input.slowMo, map, zoom);
      }
      const windows = watch.windows(width, height);
      const ahead = frames[i + dir];
      if (ahead !== undefined) provider.prepare?.(ahead);
      if (windows.length) {
        const dets = await provider.crowd!(fr, windows, watch.bystanders());
        found.set(fr, dets);
        watch.update(dets);
      }
      progress(++done);
    }
  }
  const still: CameraPose = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], f: input.fFull };
  const packFrames: PackFrame[] = frames.map((f) => ({
    frame: f,
    t: timeOf(f) / input.slowMo,
    pose: camera.poses.length ? poseAt(camera.poses, pts[f]) : still,
    dets: found.get(f) ?? [],
  }));
  // One to three seconds of pure computing: let the page show its progress first.
  await new Promise((r) => setTimeout(r, 30));
  const res = followPack(packFrames, { width, height, k1: camera.k1 });
  return (res?.tracks ?? []).map((tr) => tr.points.map((p) => (Math.abs(timeOf(p.frame) - pts[p.frame]) > 1e-6 ? { ...p, t: pts[p.frame], tc: timeOf(p.frame) } : { ...p, t: pts[p.frame] })));
}

const near = (b: Box, p: { x: number; y: number }) => p.x >= b.x - 0.35 * b.w && p.x <= b.x + 1.35 * b.w && p.y >= b.y - 0.2 * b.h && p.y <= b.y + 1.2 * b.h;

/** Real seconds around the marked start in which the first movement is looked for. */
const START_LOOK_S = 0.65;
/** Nobody in a race starts to move this much later or earlier than the others do. Real seconds. */
const START_APART_S = 0.15;

/** Suggested first-movement frame: from the pictures around the marked start, or from the boxes where there are none. */
export async function suggestStart(input: TrackingInput, camera: Pick<CameraMotion, 'poses' | 'k1' | 'repeated'>, points: readonly TrackPoint[], pack: readonly (readonly TrackPoint[])[] = []): Promise<number | null> {
  if (input.startType === 'flying') return null;
  const { pts, provider, slowMo, startFrame } = input;
  const ds = input.grayDownscale;
  const cx = input.widthFull / 2;
  const cy = (input.heightFull ?? (input.widthFull * 9) / 16) / 2;
  const real = (f: number) => (pts[f] - pts[startFrame]) / slowMo;
  // Where they crouch: their first boxes, seen from the marked frame. In the first tenths they hardly leave the spot.
  const place = (track: readonly TrackPoint[]): Box | null => {
    const early = track.filter((p) => Math.abs(real(p.frame)) <= START_LOOK_S - 0.1).slice(0, 7);
    if (!early.length) return null;
    const boxes = early.map((p) => {
      const { map, zoom } = backgroundWarp(camera.poses, camera.k1, cx, cy, pts[p.frame], pts[startFrame]);
      const c = map(p.box.x + p.box.w / 2, p.box.y + p.box.h / 2);
      return { x: c.x, y: c.y, w: p.box.w * zoom, h: p.box.h * zoom };
    });
    const mid = (k: 'x' | 'y' | 'w' | 'h') => median(boxes.map((b) => b[k])) / ds;
    return { x: mid('x') - mid('w') / 2, y: mid('y') - mid('h') / 2, w: mid('w'), h: mid('h') };
  };
  const own = place(points);
  const others = pack.filter((t) => t[0] !== points[0]).map(place).filter((b): b is Box => b !== null);
  if (!own && others.length < 3) return null;

  const repeated = new Set(camera.repeated);
  const frames: StillFrame[] = [];
  let last = -Infinity;
  for (let f = 0; f < pts.length; f++) {
    if (Math.abs(real(f)) > START_LOOK_S || repeated.has(f)) continue;
    // 60 pictures a second are plenty.
    if (real(f) - last < 1 / 60 - 0.002) continue;
    if (input.signal?.aborted) throw new TrackingCancelled('Tracking cancelled');
    const gray = await provider.gray(f);
    if (!gray) return suggestFirstMovement(points, pts, startFrame, slowMo);
    if (provider.unavailable?.(f)) continue;
    last = real(f);
    const { map } = backgroundWarp(camera.poses, camera.k1, cx, cy, pts[startFrame], pts[f]);
    frames.push({
      frame: f,
      t: real(f),
      gray,
      map: (x, y) => {
        const q = map(x * ds, y * ds);
        return { x: q.x / ds, y: q.y / ds };
      },
    });
  }
  const mine = own && firstMovement(frames, own);
  const field = others.map((b) => firstMovement(frames, b)).filter((f): f is number => f !== null).sort((a, b) => a - b);
  if (field.length < 3) return mine;
  // Someone who is found late, already under way, gives a wrong answer or none: the others know better.
  const usual = field[field.length >> 1];
  return mine !== null && Math.abs(real(mine) - real(usual)) <= START_APART_S ? mine : usual;
}

/**
 * First visible movement, where no pictures can be had: the first frame where the runner's box shape departs from the still "set"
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
