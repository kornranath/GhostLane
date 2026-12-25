// Painted lines in a grey picture: points on thin bright stripes, with their direction. Which of them are lane lines is
// decided later, by the camera that stands on the track (trackCamera.ts). Pure TS.

import type { GrayImage } from './motion';

export interface Stripe {
  /** Position in full-resolution pixels. */
  x: number;
  y: number;
  /** Direction of the line in the picture, radians (−π/2..π/2]. */
  a: number;
}

/** Grey levels by which a line is brighter than what lies on both sides. */
const CONTRAST = 7;
/** Where "beside the line" is, pixels: lines are 1–2 pixels wide at the size used for the camera path. */
const BESIDE = 3;
/** The line must be there this far on either side too, and in a straight line. */
const REACH = 6;
const EVERY = 12;

/** Points on thin bright lines of a downscaled picture. `scale`: full-resolution pixels per pixel. */
export function findStripes(img: GrayImage, scale: number): Stripe[] {
  const { data, width, height } = img;
  const out: Stripe[] = [];
  const mid = (scale - 1) / 2;
  // Flat lines are crossed going down a column, steep ones going along a row.
  for (const flat of [true, false]) {
    const [n, m] = flat ? [width, height] : [height, width];
    const at = flat ? (u: number, v: number) => data[v * width + u] : (u: number, v: number) => data[u * width + v];
    const ridge = (u: number, v: number) => at(u, v) - Math.max(at(u, v - BESIDE), at(u, v + BESIDE));
    /** Sub-pixel top of a ridge in column u within `r` of v; NaN when there is none. */
    const top = (u: number, v: number, r: number): number => {
      let best = -1;
      let most = CONTRAST;
      for (let q = Math.max(BESIDE + 1, Math.round(v) - r); q <= Math.min(m - BESIDE - 2, Math.round(v) + r); q++) {
        const c = ridge(u, q);
        if (c > most && at(u, q) >= at(u, q - 1) && at(u, q) >= at(u, q + 1)) {
          most = c;
          best = q;
        }
      }
      if (best < 0) return NaN;
      const [a, b, c] = [at(u, best - 1), at(u, best), at(u, best + 1)];
      return best + (a - 2 * b + c < 0 ? (0.5 * (a - c)) / (a - 2 * b + c) : 0);
    };
    for (let u = REACH + 2; u < n - REACH - 2; u += EVERY) {
      for (let v = BESIDE + 1; v < m - BESIDE - 1; v++) {
        if (ridge(u, v) <= CONTRAST) continue;
        const c = top(u, v, 0);
        if (Number.isNaN(c)) continue;
        const l = top(u - REACH, c, REACH);
        const r = top(u + REACH, c, REACH);
        if (!(Math.abs(l + r - 2 * c) < 1.2) || Math.abs(r - l) > 2 * REACH) continue;
        const p = (l + c + r) / 3;
        const a = Math.atan2(r - l, 2 * REACH);
        const round = (q: number) => Math.round((q * scale + mid) * 20) / 20;
        if (flat) out.push({ x: round(u), y: round(p), a });
        else if (Math.abs(r - l) < 2 * REACH) out.push({ x: round(p), y: round(u), a: a > 0 ? Math.PI / 2 - a : -Math.PI / 2 - a });
      }
    }
  }
  return out;
}
