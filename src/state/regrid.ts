// Drafts store frame numbers. When a clip's frame table changes (it used to be guessed at 30 fps for files whose
// timestamps could not be read), the numbers must be carried over to the frames shown at the same moments.

import type { AnalysisDraft } from '../types';

/** Frame grid assumed by earlier versions for unreadable timestamps. */
export const GUESSED_FPS = 30;

export function regridDraft(d: AnalysisDraft, pts: readonly number[]): AnalysisDraft {
  const move = (n: number): number => {
    const t = (n + 0.5) / GUESSED_FPS; // the moment the old app stopped on
    let i = 0;
    while (i + 1 < pts.length && pts[i + 1] <= t) i++;
    return i;
  };
  const mark = (n: number | null) => (n === null ? null : move(n));
  return {
    ...d,
    frameCount: pts.length,
    calibration: d.calibration.map((l) => (l.frame === undefined ? l : { ...l, frame: move(l.frame) })),
    runners: d.runners.map((r) => ({
      ...r,
      startFrame: mark(r.startFrame),
      finishFrame: mark(r.finishFrame),
      anchors: r.anchors.map((a) => ({ ...a, frame: move(a.frame) })),
      seed: r.seed && { ...r.seed, frame: move(r.seed.frame) },
      keyframes: r.keyframes?.map((k) => ({ ...k, frame: move(k.frame) })),
      deletedFrames: undefined, // belonged to the old tracking
      suggested: r.startFrame !== null || r.finishFrame !== null || r.suggested,
    })),
  };
}
