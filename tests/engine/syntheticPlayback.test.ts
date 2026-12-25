// The demo is played with SyntheticPainter, while demo tracking and the M3 tests read renderSyntheticFrame. Both must show
// the same picture, and a frame must look the same whichever frames were drawn before it.

import { describe, expect, it } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { SyntheticScene, makeSyntheticConfig, type SyntheticVariantId } from '../../src/sources/syntheticScene';
import { SyntheticPainter, renderSyntheticFrame } from '../../src/sources/syntheticRender';

const W = 1280;
const H = 720;
const newCanvas = () => createCanvas(W, H).getContext('2d') as unknown as CanvasRenderingContext2D;
const pixels = (ctx: CanvasRenderingContext2D) => ctx.getImageData(0, 0, W, H).data;
const sceneOf = (v: SyntheticVariantId) => new SyntheticScene(makeSyntheticConfig(v, 60));

function reference(sc: SyntheticScene, frame: number) {
  const ctx = newCanvas();
  renderSyntheticFrame(ctx, sc, frame);
  return pixels(ctx);
}
function largestDifference(a: Uint8ClampedArray, b: Uint8ClampedArray, fromRow = 0) {
  let max = 0;
  for (let i = fromRow * W * 4; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}
/** Largest difference between the mean colours of 8 × 8 pixel squares. The outermost squares left and right are left out:
 *  this canvas drops the smoothed row of a shape that the picture's edge cuts (Chrome's GPU canvas does not). */
function largestTileDifference(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  const N = 8;
  let max = 0;
  for (let ty = 0; ty < H / N; ty++) {
    for (let tx = 1; tx < W / N - 1; tx++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) sum += a[((ty * N + y) * W + tx * N + x) * 4 + c] - b[((ty * N + y) * W + tx * N + x) * 4 + c];
        max = Math.max(max, Math.abs(sum) / (N * N));
      }
    }
  }
  return max;
}

describe('demo playback shows the reference picture', () => {
  it('tripod: identical', () => {
    const sc = sceneOf('tripod60');
    const painter = new SyntheticPainter(sc, newCanvas);
    const ctx = newCanvas();
    for (const f of [0, 200, 615]) {
      painter.paint(ctx, f);
      expect(largestDifference(pixels(ctx), reference(sc, f)), `frame ${f}`).toBe(0);
    }
  });

  it('panning: only the smoothed edges of the crowd differ, never the track, the lines or the runners', () => {
    const sc = sceneOf('pan100');
    const painter = new SyntheticPainter(sc, newCanvas);
    const ctx = newCanvas();
    for (const f of [0, 240, 330, 420, 600, sc.pts.length - 1]) {
      painter.paint(ctx, f);
      const shown = pixels(ctx);
      const wanted = reference(sc, f);
      // The crowd ends above row 330; everything the tracking measures lies below.
      expect(largestDifference(shown, wanted, 330), `frame ${f}, below the crowd`).toBeLessThanOrEqual(1);
      // Up to 9 of 255 at the far end of the stand, where the reference rounds away part of hundreds of hair-thin blocks.
      expect(largestTileDifference(shown, wanted), `frame ${f}, 8 px squares`).toBeLessThan(10);
    }
  }, 60_000);

  it('a frame does not depend on the frames drawn before it', () => {
    for (const v of ['tripod60', 'pan100'] as const) {
      const sc = sceneOf(v);
      const painter = new SyntheticPainter(sc, newCanvas);
      const ctx = newCanvas();
      painter.paint(ctx, 300);
      const first = pixels(ctx).slice();
      for (const f of [0, 610, 301, 300]) painter.paint(ctx, f);
      expect(largestDifference(pixels(ctx), first), `${v}, painter`).toBe(0);
      const other = newCanvas();
      renderSyntheticFrame(other, sc, 610);
      renderSyntheticFrame(other, sc, 300);
      expect(largestDifference(pixels(other), reference(sc, 300)), `${v}, reference`).toBe(0);
    }
  }, 60_000);
});
