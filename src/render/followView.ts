// The view that keeps the runner and the ghosts large in the picture. A pure function of where they are on one frame, so
// that stepping back to a frame shows what playing to it showed. Pure (no DOM).

import type { ViewTransform } from './ghostRig';

/** Somebody to keep in view: where their feet are and how tall they are, video pixels. */
export interface Followed {
  x: number;
  y: number;
  h: number;
}

/** Height of a figure as a share of the stage height, where there is room for it. */
const FIGURE_SHARE = 0.32;
const MAX_ZOOM = 8;

/** The view onto a picture of videoW × videoH on a stage of w × h; null when there is nobody to follow. */
export function followView(who: readonly Followed[], w: number, h: number, videoW: number, videoH: number): ViewTransform | null {
  const ok = who.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.h > 0);
  if (!ok.length || !w || !h) return null;
  const fit = Math.min(w / videoW, h / videoH);
  const tall = Math.max(...ok.map((p) => p.h));
  const left = Math.min(...ok.map((p) => p.x));
  const right = Math.max(...ok.map((p) => p.x));
  // A body height and a half of room beside the outermost two: arms, legs and the labels above them.
  const k = Math.max(fit, Math.min(fit * MAX_ZOOM, (FIGURE_SHARE * h) / tall, w / (right - left + 1.5 * tall)));
  const middle = ok.reduce((a, p) => a + p.y - p.h / 2, 0) / ok.length;
  /** Centre on `at`, without showing past the edge of the picture; a picture smaller than the stage stays centred. */
  const place = (stage: number, video: number, at: number) => (video * k <= stage ? (stage - video * k) / 2 : Math.max(stage - video * k, Math.min(0, stage / 2 - at * k)));
  return { k, tx: place(w, videoW, (left + right) / 2), ty: place(h, videoH, middle) };
}
