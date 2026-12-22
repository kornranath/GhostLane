// Kit colour signature for identity (brief §4.2: IoU + size + colour histogram). Pure TS on RGBA pixels.

/**
 * 8-bin signature of a region: six hue bins weighted by saturation × value, plus "dark" and "light"
 * bins for unsaturated pixels. Normalised to sum 1. Samples the torso part of a person box (kit, not
 * skin or track) by default.
 */
export function colourSignature(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  region: { x: number; y: number; w: number; h: number },
  torsoOnly = true,
): number[] {
  const bins = new Array<number>(8).fill(0);
  const x0 = Math.max(0, Math.floor(region.x + (torsoOnly ? 0.25 : 0) * region.w));
  const x1 = Math.min(width, Math.ceil(region.x + (torsoOnly ? 0.75 : 1) * region.w));
  const y0 = Math.max(0, Math.floor(region.y + (torsoOnly ? 0.2 : 0) * region.h));
  const y1 = Math.min(height, Math.ceil(region.y + (torsoOnly ? 0.55 : 1) * region.h));
  const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 24));
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const i = (y * width + x) * 4;
      const r = rgba[i] / 255;
      const g = rgba[i + 1] / 255;
      const b = rgba[i + 2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max > 0 ? (max - min) / max : 0;
      if (sat < 0.2) {
        bins[max < 0.45 ? 6 : 7] += 1;
        continue;
      }
      let hue: number;
      const d = max - min;
      if (max === r) hue = ((g - b) / d + 6) % 6;
      else if (max === g) hue = (b - r) / d + 2;
      else hue = (r - g) / d + 4;
      bins[Math.min(5, Math.floor(hue))] += sat * max + 0.2;
    }
  }
  const s = bins.reduce((a, c) => a + c, 0);
  return s > 0 ? bins.map((v) => v / s) : bins.map(() => 1 / 8);
}
