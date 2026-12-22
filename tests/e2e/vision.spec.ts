// The bundled MediaPipe models start and run in the built worker, using only this app's own origin.
// No accuracy claims here: drawn figures are not people. Real footage is covered by fixture.spec.ts.
import { readdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';

for (const preferGpu of [true, false]) {
  test(`vision worker: both models start and run (${preferGpu ? 'GPU preferred' : 'CPU'})`, async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    const worker = readdirSync('dist/assets').find((f) => /^vision\.worker-.*\.js$/.test(f));
    expect(worker, 'run `npm run build` first').toBeTruthy();
    const requests: string[] = [];
    page.context().on('request', (r) => requests.push(r.url()));
    // If the guard ever fails, the test must fail without anything actually leaving the machine.
    await page.context().route((u) => u.origin !== baseURL, (r) => r.abort());
    await page.goto('/');
    const out = await page.evaluate(
      async ({ url, preferGpu }) => {
        const w = new Worker(url, { type: 'module' });
        const ask = (msg: object, transfer: Transferable[] = []) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            w.onmessage = (e) => resolve(e.data);
            w.onerror = (e) => reject(new Error(e.message));
            w.postMessage(msg, transfer);
          });
        const ready = await ask({
          id: 0,
          type: 'init',
          preferGpu,
          assets: { wasmBase: '/mediapipe/wasm', detectorModel: '/models/efficientdet_lite0.tflite', poseModel: '/models/pose_landmarker_lite.task' },
        });
        const c = new OffscreenCanvas(1280, 720);
        const g = c.getContext('2d')!;
        g.fillStyle = '#7a8';
        g.fillRect(0, 0, 1280, 720);
        const bitmap = await createImageBitmap(c);
        const result = ready.type === 'ready' ? await ask({ id: 1, type: 'detect', frame: 7, bitmap, grayDownscale: 4, tiles: true }, [bitmap]) : null;
        // Closing the tasks is when MediaPipe would send its usage metrics.
        w.postMessage({ id: 2, type: 'dispose' });
        await new Promise((r) => setTimeout(r, 1000));
        w.terminate();
        const gray = result?.gray as { width: number; height: number } | undefined;
        return { ready, type: result?.type, message: result?.message, frame: result?.frame, gray: gray && [gray.width, gray.height] };
      },
      { url: `/assets/${worker}`, preferGpu },
    );
    expect(out.ready).toMatchObject({ type: 'ready' });
    if (!preferGpu) expect(out.ready.delegate).toBe('CPU');
    expect(out).toMatchObject({ type: 'result', frame: 7, gray: [320, 180] });
    expect(requests.some((u) => u.endsWith('.tflite')), 'worker requests are observed').toBe(true);
    expect(requests.filter((u) => /^https?:/.test(u) && !u.startsWith(baseURL!))).toEqual([]);
  });
}
