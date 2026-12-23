/// <reference lib="webworker" />
// Vision worker (brief §4.2): MediaPipe ObjectDetector (person boxes) + PoseLandmarker (torso point and
// feet) on each requested frame, plus a downscaled grayscale copy for pan estimation. Runs on the GPU
// (WebGL in an OffscreenCanvas) when available, otherwise on the CPU; the mode is reported to the UI.
// All assets come from this app's own origin; nothing is sent anywhere.

import { FilesetResolver, ObjectDetector, PoseLandmarker } from '@mediapipe/tasks-vision';
import type { VisionRequest, VisionResponse } from './protocol';
import type { Box, Detection } from '../engine/tracker';
import { iou } from '../engine/tracker';
import { toGray } from '../engine/motion';
import { colourSignature } from '../engine/colour';

declare const self: DedicatedWorkerGlobalScope & { import?: (url: string) => Promise<void>; ModuleFactory?: unknown };

// MediaPipe clears self.ModuleFactory after creating each task and re-imports its loader for the next one.
// In a module worker that import is served from the module cache, so the loader does not run again and the
// second task (or the CPU retry) fails with "ModuleFactory not set". MediaPipe calls self.import when it
// exists: use it to put the factory back every time.
self.import = async (url: string) => {
  const m = (await import(/* @vite-ignore */ url)) as { default: unknown };
  self.ModuleFactory = m.default;
};

// Privacy guard (invariant 1). MediaPipe Tasks posts usage metrics to Google every minute and when a task
// closes, with no option to turn it off. This worker may only talk to the app's own origin; the logger
// treats the refusal as a failed send and stops itself.
const originalFetch = self.fetch.bind(self);
self.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), self.location.href);
  if (url.origin !== self.location.origin) return Promise.reject(new TypeError('Blocked: GhostLane makes no outside requests'));
  return originalFetch(input, init);
};

let detector: ObjectDetector | null = null;
let pose: PoseLandmarker | null = null;
const tileCanvas = new OffscreenCanvas(1, 1);
const tileCtx = tileCanvas.getContext('2d', { willReadFrequently: true })!;
const cropCanvas = new OffscreenCanvas(256, 256);
const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true })!;
const grayCanvas = new OffscreenCanvas(1, 1);
const grayCtx = grayCanvas.getContext('2d', { willReadFrequently: true })!;

const post = (m: VisionResponse, transfer: Transferable[] = []) => self.postMessage(m, transfer);

async function assetExists(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { method: 'HEAD' });
    // Dev servers and many static hosts answer unknown paths with index.html (200).
    return r.ok && !(r.headers.get('content-type') ?? '').includes('text/html');
  } catch {
    return false;
  }
}

async function init(id: number, req: Extract<VisionRequest, { type: 'init' }>) {
  // Absolute same-origin URLs: Vite's dev server rewrites root-relative dynamic imports (adds ?import),
  // which breaks MediaPipe's loader import; absolute URLs are left alone. Still this origin only.
  const abs = (u: string) => new URL(u, self.location.origin).href;
  req = { ...req, assets: { wasmBase: abs(req.assets.wasmBase), detectorModel: abs(req.assets.detectorModel), poseModel: abs(req.assets.poseModel) } };
  const missing = [];
  for (const url of [req.assets.detectorModel, req.assets.poseModel]) if (!(await assetExists(url))) missing.push(url.split('/').pop());
  if (missing.length) {
    post({ id, type: 'error', code: 'models-missing', message: `Tracking models are not installed (${missing.join(', ')} missing from /models).` });
    return;
  }
  let lastError: unknown = null;
  const fileset = await FilesetResolver.forVisionTasks(req.assets.wasmBase, true);
  for (const delegate of (req.preferGpu ? ['GPU', 'CPU'] : ['CPU']) as ('GPU' | 'CPU')[]) {
    try {
      detector = await ObjectDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: req.assets.detectorModel, delegate },
        runningMode: 'IMAGE',
        categoryAllowlist: ['person'],
        scoreThreshold: 0.25,
        maxResults: 16,
      });
      pose = await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: req.assets.poseModel, delegate },
        runningMode: 'IMAGE',
        numPoses: 1,
        minPoseDetectionConfidence: 0.3,
        minPosePresenceConfidence: 0.3,
      });
      post({ id, type: 'ready', delegate });
      return;
    } catch (e) {
      lastError = e;
      detector?.close();
      pose?.close();
      detector = null;
      pose = null;
    }
  }
  post({ id, type: 'error', code: 'init-failed', message: `Could not start on-device tracking: ${lastError instanceof Error ? lastError.message : String(lastError)}` });
}

/** Person boxes from the full frame plus overlapping tiles (small, distant runners), merged by NMS. */
function detectPeople(bitmap: ImageBitmap, tiles: boolean, rois?: Box[], pack = false): { box: Box; score: number }[] {
  const W = bitmap.width;
  const H = bitmap.height;
  const found: { box: Box; score: number }[] = [];
  const run = (sx: number, sy: number, sw: number, sh: number) => {
    let res;
    if (sx === 0 && sy === 0 && sw === W && sh === H) res = detector!.detect(bitmap);
    else {
      tileCanvas.width = sw;
      tileCanvas.height = sh;
      tileCtx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
      res = detector!.detect(tileCanvas);
    }
    for (const d of res.detections) {
      const b = d.boundingBox;
      if (!b) continue;
      // Somebody cut in half by the edge of a window is seen whole in the next one.
      if (pack) {
        const e = 0.012 * sw;
        const cut = (sx > 0 && b.originX < e) || (sy > 0 && b.originY < e) || (sx + sw < W && b.originX + b.width > sw - e) || (sy + sh < H && b.originY + b.height > sh - e);
        if (cut) continue;
      }
      found.push({ box: { x: sx + b.originX, y: sy + b.originY, w: b.width, h: b.height }, score: d.categories[0]?.score ?? 0 });
    }
  };
  if (rois) {
    for (const r of rois) {
      const sw = Math.min(W, Math.max(48, Math.round(r.w)));
      const sh = Math.min(H, Math.max(48, Math.round(r.h)));
      run(Math.round(Math.max(0, Math.min(W - sw, r.x))), Math.round(Math.max(0, Math.min(H - sh, r.y))), sw, sh);
    }
  } else run(0, 0, W, H);
  if (!rois && tiles && W >= 900) {
    const tw = Math.round(W * 0.42);
    const th = Math.round(H * 0.6);
    for (const fx of [0, 0.29, 0.58]) for (const fy of [0, 0.4]) run(Math.round(fx * W), Math.round(fy * H), Math.min(tw, W - Math.round(fx * W)), Math.min(th, H - Math.round(fy * H)));
  }
  found.sort((a, b) => b.score - a.score);
  const kept: { box: Box; score: number }[] = [];
  for (const f of found) {
    const contained = (a: Box, b: Box) => {
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      return (ix * iy) / Math.max(1, a.w * a.h);
    };
    // In a pack, overlapping runners are the interesting case: keep every distinct reading and let the tracker decide.
    if (kept.some((k) => (pack ? iou(k.box, f.box) > 0.7 : iou(k.box, f.box) > 0.45 || contained(f.box, k.box) > 0.8))) continue;
    kept.push(f);
  }
  return kept;
}

const TORSO = [11, 12, 23, 24];
const FEET = [27, 28, 29, 30, 31, 32];

function poseAndColour(bitmap: ImageBitmap, p: { box: Box; score: number }, withPose: boolean): Detection {
  const m = 0.2;
  const cx0 = Math.max(0, p.box.x - m * p.box.w);
  const cy0 = Math.max(0, p.box.y - m * 0.5 * p.box.h);
  const cw = Math.min(bitmap.width - cx0, p.box.w * (1 + 2 * m));
  const ch = Math.min(bitmap.height - cy0, p.box.h * (1 + m));
  const scale = 256 / Math.max(cw, ch);
  const w = Math.max(8, Math.round(cw * scale));
  const h = Math.max(8, Math.round(ch * scale));
  cropCanvas.width = w;
  cropCanvas.height = h;
  cropCtx.drawImage(bitmap, cx0, cy0, cw, ch, 0, 0, w, h);
  const det: Detection = { box: p.box, score: p.score };
  try {
    const lm = withPose ? pose!.detect(cropCanvas).landmarks[0] : undefined;
    if (lm) {
      const toFrame = (l: { x: number; y: number }) => ({ x: cx0 + l.x * cw, y: cy0 + l.y * ch });
      const torso = TORSO.map((i) => lm[i]).filter((l) => l && (l.visibility ?? 1) > 0.3);
      if (torso.length >= 3) {
        const pts = torso.map(toFrame);
        const t = { x: pts.reduce((a, q) => a + q.x, 0) / pts.length, y: pts.reduce((a, q) => a + q.y, 0) / pts.length };
        // The crop can contain a neighbour, or the pose can collapse: only accept a torso in the body of the box.
        const u = (t.x - p.box.x) / p.box.w;
        const v = (t.y - p.box.y) / p.box.h;
        if (u > 0.12 && u < 0.88 && v > 0.12 && v < 0.68) det.torso = t;
      }
      const feet = FEET.map((i) => lm[i]).filter((l) => l && (l.visibility ?? 1) > 0.3);
      if (det.torso && feet.length) det.footY = Math.max(...feet.map((l) => toFrame(l).y));
    }
  } catch {
    // Pose is optional: the tracker falls back to the box torso point.
  }
  const img = cropCtx.getImageData(0, 0, w, h);
  det.hist = colourSignature(img.data, w, h, { x: (p.box.x - cx0) * scale, y: (p.box.y - cy0) * scale, w: p.box.w * scale, h: p.box.h * scale });
  return det;
}

function detect(id: number, req: Extract<VisionRequest, { type: 'detect' }>) {
  const t0 = performance.now();
  const bitmap = req.bitmap;
  try {
    if (!detector || !pose) throw new Error('Vision worker is not initialised');
    let people = detectPeople(bitmap, req.tiles, req.rois, req.pack).filter((p) => p.box.h >= 12);
    if (req.pack) people = people.slice(0, 32);
    else if (req.rois?.length) {
      // Keep the people nearest the middle of the search window (where the runner is expected), not the
      // highest scores: a spectator can easily score better.
      const r = req.rois[0];
      const far = (p: { box: Box }) => Math.hypot(p.box.x + p.box.w / 2 - r.x - r.w / 2, p.box.y + p.box.h / 2 - r.y - r.h / 2);
      people = people.sort((a, b) => far(a) - far(b)).slice(0, 4);
    } else people = people.slice(0, 24);
    // In a search window the runner is almost always among the three people nearest its middle.
    // The pose costs more than the detection: skip it for people known to stand around.
    const still = (b: Box) => (req.bystanders ?? []).some((o) => Math.abs(o.x + o.w / 2 - b.x - b.w / 2) < 0.12 * b.h && Math.abs(o.y + o.h / 2 - b.y - b.h / 2) < 0.12 * b.h);
    const dets = people.map((p, i) => poseAndColour(bitmap, p, req.pack ? !still(p.box) : !req.rois?.length || i < 3));
    if (req.rois?.length) {
      // Following the runner: the background frame is not used, and reading it back is slow.
      post({ id, type: 'result', frame: req.frame, dets, gray: null, ms: performance.now() - t0 });
      return;
    }
    const ds = Math.max(1, Math.floor(req.grayDownscale));
    grayCanvas.width = Math.floor(bitmap.width / ds);
    grayCanvas.height = Math.floor(bitmap.height / ds);
    grayCtx.drawImage(bitmap, 0, 0, grayCanvas.width, grayCanvas.height);
    const gray = toGray(grayCtx.getImageData(0, 0, grayCanvas.width, grayCanvas.height).data, grayCanvas.width, grayCanvas.height, 1);
    post({ id, type: 'result', frame: req.frame, dets, gray, ms: performance.now() - t0 }, [gray.data.buffer]);
  } catch (e) {
    post({ id, type: 'error', code: 'detect-failed', message: e instanceof Error ? e.message : String(e) });
  } finally {
    bitmap.close();
  }
}

self.onmessage = (ev: MessageEvent<VisionRequest>) => {
  const req = ev.data;
  if (req.type === 'init') void init(req.id, req);
  else if (req.type === 'detect') detect(req.id, req);
  else if (req.type === 'dispose') {
    detector?.close();
    pose?.close();
    detector = null;
    pose = null;
    self.close();
  }
};
