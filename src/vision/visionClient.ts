// Main-thread side of the vision worker: one request at a time, promise per request.

import type { Box, Detection } from '../engine/tracker';
import { iou } from '../engine/tracker';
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

  private helper: VisionClient | null = null;
  private helperAsked = false;

  /** A second worker, on machines that can carry it: much of a detection is waiting for the graphics card. */
  private async second(): Promise<VisionClient | null> {
    if (!this.helperAsked) {
      this.helperAsked = true;
      const memory = (navigator as { deviceMemory?: number }).deviceMemory;
      if (this.delegate === 'GPU' && navigator.hardwareConcurrency >= 6 && memory !== undefined && memory >= 8) {
        this.helper = await VisionClient.create().catch(() => null); // one worker is enough, only slower
        if (this.helper?.delegate === 'CPU') {
          this.helper.dispose();
          this.helper = null;
        }
      }
    }
    return this.helper;
  }

  /** Everybody in these windows, overlapping people included. The caller keeps the bitmap. */
  async crowd(frame: number, bitmap: ImageBitmap, windows: Box[], bystanders?: Box[]): Promise<{ dets: Detection[]; ms: number }> {
    const helper = windows.length > 3 ? await this.second() : null;
    const byX = [...windows].sort((a, b) => a.x + a.w / 2 - b.x - b.w / 2);
    const cut = helper ? Math.ceil(byX.length / 2) : byX.length;
    const parts = await Promise.all(
      [byX.slice(0, cut), byX.slice(cut)].map(async (rois, k) => (rois.length ? (k ? helper! : this).detect(frame, await createImageBitmap(bitmap), 1, true, rois, true, bystanders) : null)),
    );
    const dets: Detection[] = [];
    // The middle is seen by both.
    for (const d of parts.flatMap((p) => p?.dets ?? []).sort((a, b) => b.score - a.score)) if (!dets.some((o) => iou(o.box, d.box) > 0.7)) dets.push(d);
    return { dets, ms: Math.max(...parts.map((p) => p?.ms ?? 0)) };
  }

  /**
   * Detect people in a frame. Takes ownership of the bitmap (transferred to the worker). With `rois` only
   * those windows are searched, each magnified to the detector's full input: far better on small runners in a
   * crowd than the whole frame, and faster. An empty list skips detection (background frame only).
   */
  detect(frame: number, bitmap: ImageBitmap, grayDownscale: number, tiles = true, rois?: Box[], pack = false, bystanders?: Box[]): Promise<{ dets: Detection[]; gray: GrayImage | null; ms: number }> {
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
      this.worker.postMessage({ id, type: 'detect', frame, bitmap, grayDownscale, tiles, rois, pack, bystanders } satisfies VisionRequest, [bitmap]);
    });
  }

  dispose(): void {
    this.helper?.dispose();
    this.worker.postMessage({ id: -1, type: 'dispose' } satisfies VisionRequest);
    setTimeout(() => this.worker.terminate(), 500);
    for (const p of this.pending.values()) p.reject(new Error('disposed'));
    this.pending.clear();
  }
}
