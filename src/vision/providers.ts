// Frame providers for the tracking pipeline: real video through the vision worker, and the synthetic
// demo (ground-truth boxes with detector-like noise; pan from the real rendered pixels).

import type { TrackingProvider } from '../engine/trackingPipeline';
import type { Detection } from '../engine/tracker';
import { toGray, type GrayImage } from '../engine/motion';
import type { FrameSource } from '../sources/FrameSource';
import type { SyntheticScene } from '../sources/syntheticScene';
import { renderSyntheticFrame } from '../sources/syntheticRender';
import { syntheticDetections, REALISTIC_NOISE } from '../sources/syntheticDetections';
import type { VisionClient } from './visionClient';

/** Gray downscale so pan estimation runs on ~320 px wide frames whatever the source resolution. */
export const grayDownscaleFor = (width: number) => Math.max(1, Math.round(width / 320));

export function videoProvider(source: FrameSource, client: VisionClient): TrackingProvider & { lastMs: () => number } {
  const ds = grayDownscaleFor(source.width);
  let cache: { frame: number; dets: Detection[]; gray: GrayImage } | null = null;
  let lastMs = 0;
  const get = async (frame: number) => {
    if (cache?.frame === frame) return cache;
    await source.seekToFrame(frame);
    const bitmap = await createImageBitmap(source.element);
    const r = await client.detect(frame, bitmap, ds);
    lastMs = r.ms;
    cache = { frame, dets: r.dets, gray: r.gray };
    return cache;
  };
  return {
    detections: async (f) => (await get(f)).dets,
    gray: async (f) => (await get(f)).gray,
    lastMs: () => lastMs,
  };
}

export function syntheticProvider(scene: SyntheticScene): TrackingProvider {
  const { width, height } = scene.cfg;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })! as unknown as CanvasRenderingContext2D;
  const ds = grayDownscaleFor(width);
  let n = 0;
  const yieldEvery = async () => {
    if (++n % 6 === 0) await new Promise((r) => setTimeout(r, 0)); // keep the UI responsive
  };
  return {
    detections: async (f) => {
      await yieldEvery();
      return syntheticDetections(scene, f, REALISTIC_NOISE);
    },
    gray: async (f) => {
      renderSyntheticFrame(ctx, scene, f);
      return toGray(ctx.getImageData(0, 0, width, height).data, width, height, ds);
    },
  };
}
