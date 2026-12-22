// Tracking orchestration (brief §4.2 + pan estimation from §4.4). Pure TS: frames come from an injected
// provider (the app: video frames → worker MediaPipe + motion; tests and demo: synthetic ground truth with
// noise, and real rendered pixels for pan). Output is JSON-serialisable so it can be cached per video.

import type { Detection, FrameDetections, TrackPoint } from './tracker';
import { trackRunner } from './tracker';
import { planSampling } from './sampling';
import { estimatePan, snapTripod, solvePanGraph, type Box, type GrayImage, type PanMeasurement } from './motion';
import { median } from './numeric';

export interface TrackingProvider {
  detections(frame: number): Promise<Detection[]>;
  /** Downscaled grayscale frame for pan estimation, or null if unavailable. */
  gray(frame: number): Promise<GrayImage | null>;
}

export interface PanSample {
  frame: number;
  t: number;
  /** Accumulated camera pan (radians, + = towards screen +x) relative to the first keyframe. */
  pan: number;
  pitch: number;
}

export type PanStatus = 'tripod' | 'pan' | 'failed';

export interface TrackingData {
  version: 1;
  seed: { frame: number; x: number; y: number };
  points: TrackPoint[];
  framesAnalysed: number[];
  pans: PanSample[];
  panStatus: PanStatus;
  /** Median robust spread of per-block angles (radians): pan-estimate quality. */
  panSpreadRad: number;
  /** Fraction of keyframe pairs with a usable pan estimate. */
  panCoverage: number;
  /** Suggested first-movement frame (block / standing starts), if found. */
  startSuggestion: number | null;
  createdAt: number;
}

export interface TrackingInput {
  pts: readonly number[];
  slowMo: number;
  startFrame: number;
  finishFrame: number;
  anchorFrames: number[];
  seed: { frame: number; x: number; y: number };
  provider: TrackingProvider;
  /** Focal length in pixels at full frame resolution, frame width (full), and gray downscale factor. */
  fFull: number;
  widthFull: number;
  grayDownscale: number;
  cameraKind: 'tripod' | 'pan';
  startType: 'blocks' | 'standing' | 'flying';
  onProgress?: (done: number, total: number) => void;
  signal?: { aborted: boolean };
}

export class TrackingCancelled extends Error {}

export async function runTracking(input: TrackingInput): Promise<TrackingData> {
  const { pts, provider } = input;
  const plan = planSampling(pts, input.slowMo, [input.startFrame, input.finishFrame, ...input.anchorFrames]);
  const frames = [...new Set([...plan.frames, input.seed.frame])].sort((a, b) => a - b);
  const keySet = new Set(plan.keyframes);
  const ds = input.grayDownscale;
  const f = input.fFull / ds;
  const cxDown = input.widthFull / ds / 2;

  const frameDets: FrameDetections[] = [];
  const meas: PanMeasurement[] = [];
  const pitchSteps: number[] = [];
  const spreads: number[] = [];
  const keyFrames: number[] = [];
  let pairs = 0;
  let okPairs = 0;
  let prev: { idx: number; gray: GrayImage; masks: Box[] } | null = null;
  let ref: { idx: number; gray: GrayImage; masks: Box[]; chained: number } | null = null;
  let chained = 0; // running sum of consecutive pans (for predicting search offsets)
  let lastStep = 0;

  for (let i = 0; i < frames.length; i++) {
    if (input.signal?.aborted) throw new TrackingCancelled('Tracking cancelled');
    const fr = frames[i];
    const dets = await provider.detections(fr);
    frameDets.push({ frame: fr, t: pts[fr], dets });
    if (keySet.has(fr)) {
      const gray = await provider.gray(fr);
      const kIdx = keyFrames.length;
      keyFrames.push(fr);
      if (gray) {
        const masks = dets.map((d) => ({ x: d.box.x / ds - 4, y: d.box.y / ds - 4, w: d.box.w / ds + 8, h: d.box.h / ds + 8 }));
        if (prev) {
          pairs++;
          const est = estimatePan(prev.gray, gray, { f, cx: cxDown, masks: [...prev.masks, ...masks], offsetX: -lastStep * f, searchX: 16, searchY: 6, blockSize: 12 });
          if (est.ok) {
            okPairs++;
            meas.push({ from: prev.idx, to: kIdx, dTheta: est.dTheta, weight: 1 / Math.max(est.spread, 2e-4) ** 2 });
            spreads.push(est.spread);
            pitchSteps[kIdx] = est.dPitch;
            lastStep = est.dTheta;
            chained += est.dTheta;
          } else {
            // Bridge the gap with the previous step so the graph stays connected (low weight).
            meas.push({ from: prev.idx, to: kIdx, dTheta: lastStep, weight: 1 });
            chained += lastStep;
            pitchSteps[kIdx] = 0;
          }
          // Reference pair (older keyframe) while the views still overlap: limits drift.
          if (ref && kIdx - ref.idx >= 3) {
            const predicted = chained - ref.chained;
            if (Math.abs(predicted) * f < 0.35 * gray.width) {
              const er = estimatePan(ref.gray, gray, { f, cx: cxDown, masks: [...ref.masks, ...masks], offsetX: -predicted * f, searchX: 10, searchY: 8, blockSize: 12 });
              if (er.ok) meas.push({ from: ref.idx, to: kIdx, dTheta: er.dTheta, weight: 1 / Math.max(er.spread, 2e-4) ** 2 });
            }
          }
          if (!ref || Math.abs(chained - ref.chained) * f > 0.3 * gray.width || kIdx - ref.idx >= 12) ref = { idx: kIdx, gray, masks, chained };
        } else {
          ref = { idx: kIdx, gray, masks, chained: 0 };
        }
        prev = { idx: kIdx, gray, masks };
      }
    }
    input.onProgress?.(i + 1, frames.length);
  }

  // Pan per keyframe.
  let pans = solvePanGraph(Math.max(1, keyFrames.length), meas);
  let pitch = 0;
  const pitches = keyFrames.map((_, k) => (pitch += pitchSteps[k] ?? 0));
  const coverage = pairs ? okPairs / pairs : 0;
  let panStatus: PanStatus;
  const snapped = snapTripod(pans, 0.004);
  if (input.cameraKind === 'tripod' || snapped.tripod) {
    panStatus = 'tripod';
    pans = pans.map(() => 0);
  } else if (coverage < 0.6) panStatus = 'failed';
  else panStatus = 'pan';

  const points = trackRunner(frameDets, input.seed.frame, { x: input.seed.x, y: input.seed.y });
  return {
    version: 1,
    seed: input.seed,
    points,
    framesAnalysed: frames,
    pans: keyFrames.map((fr, k) => ({ frame: fr, t: pts[fr], pan: pans[k] ?? 0, pitch: panStatus === 'tripod' ? 0 : pitches[k] })),
    panStatus,
    panSpreadRad: spreads.length ? median(spreads) : 0,
    panCoverage: coverage,
    startSuggestion: input.startType === 'flying' ? null : suggestFirstMovement(points, pts, input.startFrame, input.slowMo),
    createdAt: Date.now(),
  };
}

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
