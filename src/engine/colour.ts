// Kit colour signature for identity (brief §4.2: IoU + size + colour histogram). Pure TS on RGBA pixels.

const HUES = 12;
const BINS = HUES + 3;

/**
 * Colour signature of a person box: shirt and shorts separately (yellow over green is not red over red), each
 * 12 hue bins with soft assignment plus dark / grey / light bins for unsaturated pixels. Sums to 1. Six hard hue
 * bins were not enough on real footage: yellow and red kit shared one.
 */
export function colourSignature(rgba: Uint8ClampedArray, width: number, height: number, box: { x: number; y: number; w: number; h: number }): number[] {
  const shirt = band(rgba, width, height, box, 0.18, 0.46);
  const shorts = band(rgba, width, height, box, 0.48, 0.66);
  return [...shirt.map((v) => 0.6 * v), ...shorts.map((v) => 0.4 * v)];
}

function band(rgba: Uint8ClampedArray, width: number, height: number, b: { x: number; y: number; w: number; h: number }, top: number, bottom: number): number[] {
  const bins = new Array<number>(BINS).fill(0);
  const x0 = Math.max(0, Math.floor(b.x + 0.28 * b.w));
  const x1 = Math.min(width, Math.ceil(b.x + 0.72 * b.w));
  const y0 = Math.max(0, Math.floor(b.y + top * b.h));
  const y1 = Math.min(height, Math.ceil(b.y + bottom * b.h));
  const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 24));
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * width + x) * 4;
      const r = rgba[i] / 255;
      const g = rgba[i + 1] / 255;
      const bl = rgba[i + 2] / 255;
      const max = Math.max(r, g, bl);
      const min = Math.min(r, g, bl);
      const sat = max > 0 ? (max - min) / max : 0;
      if (sat < 0.22 || max < 0.16) {
        bins[HUES + (max < 0.3 ? 0 : max < 0.65 ? 1 : 2)] += 0.6;
        continue;
      }
      const d = max - min;
      const hue = max === r ? ((g - bl) / d + 6) % 6 : max === g ? (bl - r) / d + 2 : (r - g) / d + 4;
      const pos = (hue * HUES) / 6;
      const k = Math.floor(pos);
      const u = pos - k;
      const w = 0.2 + sat * max;
      bins[k % HUES] += w * (1 - u);
      bins[(k + 1) % HUES] += w * u;
    }
  }
  const s = bins.reduce((a, c) => a + c, 0);
  return s > 0 ? bins.map((v) => v / s) : bins.map(() => 1 / BINS);
}
