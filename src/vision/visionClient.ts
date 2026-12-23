// Main-thread side of the vision worker: one request at a time, promise per request.

import type { Box, Detection } from '../engine/tracker';
import type { GrayImage } from '../engine/motion';
import { DEFAULT_ASSETS, type VisionAssets, type VisionErrorCode, type VisionRequest, type VisionResponse } from './protocol';

export class VisionError extends Error {
  constructor(
    readonly code: VisionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type Pending = { resolve: (r: VisionResponse) => void; reject: (e: Error) => void };

export class VisionClient {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private constructor(
    private readonly worker: Worker,
    readonly delegate: 'GPU' | 'CPU',
  ) {}

  static async create(assets: VisionAssets = DEFAULT_ASSETS, preferGpu = true): Promise<VisionClient> {
    const worker = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' });
    const pending = new Map<number, Pending>();
    worker.onmessage = (ev: MessageEvent<VisionResponse>) => {
      const p = pending.get(ev.data.id);
      if (!p) return;
      pending.delete(ev.data.id);
      p.resolve(ev.data);
    };
    worker.onerror = (ev) => {
      for (const p of pending.values()) p.reject(new VisionError('init-failed', ev.message || 'Vision worker crashed'));
      pending.clear();
    };
    const res = await new Promise<VisionResponse>((resolve, reject) => {
      pending.set(0, { resolve, reject });
      worker.postMessage({ id: 0, type: 'init', assets, preferGpu } satisfies VisionRequest);
    });
    if (res.type === 'error') {
      worker.terminate();
      throw new VisionError(res.code, res.message);
    }
    if (res.type !== 'ready') throw new VisionError('init-failed', 'Unexpected reply from the vision worker');
    const client = new VisionClient(worker, res.delegate);
    client.pending = pending;
    return client;
  }

  /**
   * Detect people in a frame. Takes ownership of the bitmap (transferred to the worker). With `rois` only
   * those windows are searched, each magnified to the detector's full input: far better on small runners in a
   * crowd than the whole frame, and faster. An empty list skips detection (background frame only).
   */
  detect(frame: number, bitmap: ImageBitmap, grayDownscale: number, tiles = true, rois?: Box[]): Promise<{ dets: Detection[]; gray: GrayImage | null; ms: number }> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve: (r) => {
          if (r.type === 'result') resolve({ dets: r.dets, gray: r.gray, ms: r.ms });
          else if (r.type === 'error') reject(new VisionError(r.code, r.message));
          else reject(new VisionError('detect-failed', 'Unexpected reply'));
        },
        reject,
      });
      this.worker.postMessage({ id, type: 'detect', frame, bitmap, grayDownscale, tiles, rois } satisfies VisionRequest, [bitmap]);
    });
  }

  dispose(): void {
    this.worker.postMessage({ id: -1, type: 'dispose' } satisfies VisionRequest);
    setTimeout(() => this.worker.terminate(), 500);
    for (const p of this.pending.values()) p.reject(new Error('disposed'));
    this.pending.clear();
  }
}
