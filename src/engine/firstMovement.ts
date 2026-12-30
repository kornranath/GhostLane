/**
 * First visible movement of a runner in the blocks, from the pictures themselves. Detector boxes of a runner who has not
 * moved yet tremble by 5 to 10 pixels, which hides the start; the picture inside the box is still to a grey level or
 * two and then changes tenfold within three frames.
 */
import { median } from './numeric';
import type { Box, GrayImage } from './motion';

export interface StillFrame {
  frame: number;
  /** Real seconds. */
  t: number;
  gray: GrayImage;
  /** Where a spot of the reference picture (the one the box is given in) is found in this one, grey pixels. */
  map: (x: number, y: number) => { x: number; y: number };
}

/** How long a runner must have been still before (at least), and how long afterwards the change is followed. Real seconds. */
const STILL_S = 0.3;
const RISE_S = 0.3;
const MIN_STILL_FRAMES = 4;

function sample(g: GrayImage, x: number, y: number): number {
  const i = Math.floor(x);
  const j = Math.floor(y);
  if (i < 0 || j < 0 || i >= g.width - 1 || j >= g.height - 1) return NaN;
  const u = x - i;
  const v = y - j;
  const k = j * g.width + i;
  return (g.data[k] * (1 - u) + g.data[k + 1] * u) * (1 - v) + (g.data[k + g.width] * (1 - u) + g.data[k + g.width + 1] * u) * v;
}

/**
 * The first frame in which the picture inside `box` leaves its rest for good, or null if it never does. If it does so
 * more than once (rising to "set", then the gun), the last time counts.
 */
export function firstMovement(frames: readonly StillFrame[], box: Box): number | null {
  if (frames.length < MIN_STILL_FRAMES + 2 || box.w < 4 || box.h < 4) return null;
  const stepX = Math.max(1, box.w / 40);
  const stepY = Math.max(1, box.h / 40);
  const spots: { x: number; y: number }[] = [];
  for (let y = box.y; y <= box.y + box.h; y += stepY) for (let x = box.x; x <= box.x + box.w; x += stepX) spots.push({ x, y });
  // A little blur: thin edges flicker when the camera path is off by a fraction of a pixel.
  const pics = frames.map(({ gray, map }) =>
    spots.map((p) => {
      const q = map(p.x, p.y);
      return (2 * sample(gray, q.x, q.y) + sample(gray, q.x - 1, q.y) + sample(gray, q.x + 1, q.y) + sample(gray, q.x, q.y - 1) + sample(gray, q.x, q.y + 1)) / 6;
    }),
  );
  const seen = spots.map((_, k) => k).filter((k) => pics.every((p) => Number.isFinite(p[k])));
  if (seen.length < 0.5 * spots.length) return null;

  const leaves = frames.map((f, c) => {
    const before: number[] = [];
    for (let i = c - 1; i >= 0 && (f.t - frames[i].t <= STILL_S || before.length < MIN_STILL_FRAMES); i--) before.push(i);
    if (before.length < MIN_STILL_FRAMES || c + 1 >= frames.length) return false;
    const rest = seen.map((k) => median(before.map((i) => pics[i][k])));
    const change = (i: number) => {
      const d = seen.map((k, n) => pics[i][k] - rest[n]);
      const light = median(d); // a flash or the camera's exposure: everything at once
      return d.reduce((a, v) => a + Math.abs(v - light), 0) / d.length;
    };
    let top = 0;
    for (let i = c; i < frames.length && frames[i].t - f.t <= RISE_S; i++) top = Math.max(top, change(i));
    const still = Math.max(...before.map(change));
    return top > Math.max(5, 4 * still) && change(c) > still + 0.05 * top && change(c + 1) > still + 0.1 * top;
  });
  let c = leaves.lastIndexOf(true);
  while (c > 0 && leaves[c - 1]) c--;
  return c < 0 ? null : frames[c].frame;
}
