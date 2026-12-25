// Frame providers for the tracking pipeline: real video through the vision worker, and the synthetic
// demo (ground-truth boxes with detector-like noise; pan from the real rendered pixels).

import type { TrackingProvider } from '../engine/trackingPipeline';
import type { Box } from '../engine/tracker';
import { toGray } from '../engine/motion';
import type { FrameSource } from '../sources/FrameSource';
import type { SyntheticScene } from '../sources/syntheticScene';
import { renderSyntheticFrame } from '../sources/syntheticRender';
import { syntheticDetections, REALISTIC_NOISE } from '../sources/syntheticDetections';
import type { VisionClient } from './visionClient';

/** Gray downscale so camera motion is measured on ~640 px wide frames whatever the source resolution. */
export const grayDownscaleFor = (width: number) => Math.max(1, Math.round(width / 640));

export function videoProvider(source: FrameSource, client: VisionClient): TrackingProvider & { lastMs: () => number; dispose: () => void } {
  const ds = grayDownscaleFor(source.width);
  let lastMs = 0;
  // Decoded frames kept briefly: a second look needs no second seek, and the next frame is decoded while the
  // current one is being analysed. Seeks are chained because a video element does one at a time.
  const held = new Map<number, Promise<ImageBitmap>>();
  let chain: Promise<unknown> = Promise.resolve();
  const frame = (n: number): Promise<ImageBitmap> => {
    let b = held.get(n);
    if (!b) {
      b = chain.then(async () => {
        await source.seekToFrame(n);
        return createImageBitmap(source.element);
      });
      chain = b.catch(() => undefined);
      held.set(n, b);
      while (held.size > 3) {
        const [k, old] = held.entries().next().value!;
        held.delete(k);
        old.then((x) => x.close()).catch(() => undefined);
      }
    }
    return b;
  };
  const run = async (n: number, rois?: Box[]) => {
    const copy = await createImageBitmap(await frame(n)); // the worker takes ownership of what it is sent
    const r = await client.detect(n, copy, ds, true, rois);
    lastMs = r.ms;
    return r;
  };
  return {
    detections: async (f, rois) => (await run(f, rois)).dets,
    crowd: async (f, windows, bystanders) => {
      const r = await client.crowd(f, await frame(f), windows, bystanders);
      lastMs = r.ms;
      return r.dets;
    },
    gray: async (f) => (await run(f, [])).gray,
    unavailable: (f) => source.cannotShow?.(f) ?? false,
    prepare: (f) => void frame(f).catch(() => undefined),
    lastMs: () => lastMs,
    dispose: () => {
      for (const b of held.values()) b.then((x) => x.close()).catch(() => undefined);
      held.clear();
    },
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
      await yieldEvery();
      renderSyntheticFrame(ctx, scene, f);
      return toGray(ctx.getImageData(0, 0, width, height).data, width, height, ds);
    },
  };
}
