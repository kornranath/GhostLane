// Frame timing: PTS tables, slow motion, uncertainty, display precision, sub-frame crossings.
// Pure TS. Times in seconds unless named otherwise.

import { bracket, median } from './numeric';

export interface SampleTiming {
  /** Composition time stamp, in media timescale units. */
  cts: number;
  dts: number;
  duration: number;
}

export interface EditListEntry {
  /** In movie timescale units. 0 means "until the end of the media". */
  segment_duration: number;
  /** In media timescale units; -1 = empty edit (presentation gap). */
  media_time: number;
  media_rate_integer?: number;
}

/**
 * Presentation timestamps (seconds, ascending) for every presented sample.
 * Applies the edit list (elst): empty edits shift presentation, media_time trims the start,
 * and samples outside every edit are not presented.
 */
export function buildPtsTable(
  samples: readonly SampleTiming[],
  mediaTimescale: number,
  edits?: readonly EditListEntry[],
  movieTimescale?: number,
): number[] {
  if (samples.length === 0) return [];
  const ctsSec = samples.map((s) => s.cts / mediaTimescale);
  let pts: number[];
  if (!edits || edits.length === 0) {
    pts = ctsSec;
  } else {
    const mvTs = movieTimescale ?? mediaTimescale;
    pts = [];
    let cursor = 0; // presentation time at the start of the current edit, seconds
    const seen = new Set<number>();
    for (const e of edits) {
      const segDur = e.segment_duration > 0 ? e.segment_duration / mvTs : Infinity;
      if (e.media_time === -1) {
        cursor += Number.isFinite(segDur) ? segDur : 0;
        continue;
      }
      if (e.media_rate_integer === 0) {
        // Dwell edit (hold one frame): no new frames presented.
        cursor += Number.isFinite(segDur) ? segDur : 0;
        continue;
      }
      const mStart = e.media_time / mediaTimescale;
      const mEnd = mStart + segDur;
      // A frame is presented in this edit if its display interval overlaps [mStart, mEnd).
      for (let i = 0; i < samples.length; i++) {
        const c = ctsSec[i];
        const end = c + samples[i].duration / mediaTimescale;
        if (end <= mStart + 1e-9 || c >= mEnd - 1e-9) continue;
        const p = cursor + Math.max(c - mStart, 0);
        if (!seen.has(i)) {
          seen.add(i);
          pts.push(p);
        }
      }
      cursor += Number.isFinite(segDur) ? segDur : 0;
    }
  }
  pts.sort((a, b) => a - b);
  // Remove exact duplicates (can appear with malformed tables).
  const out: number[] = [];
  for (const p of pts) if (out.length === 0 || p - out[out.length - 1] > 1e-9) out.push(p);
  return out;
}

export function frameIntervals(pts: readonly number[]): number[] {
  const d: number[] = [];
  for (let i = 1; i < pts.length; i++) d.push(pts[i] - pts[i - 1]);
  return d;
}

/** Nominal frame rate from the median frame interval (robust to VFR jitter). */
export function nominalFps(pts: readonly number[]): number {
  const iv = frameIntervals(pts);
  if (iv.length === 0) return 30;
  return 1 / median(iv);
}

/** True when frame intervals vary by more than 5% (variable frame rate). */
export function isVariableFrameRate(pts: readonly number[]): boolean {
  const iv = frameIntervals(pts);
  if (iv.length < 3) return false;
  const m = median(iv);
  return iv.some((d) => Math.abs(d - m) > 0.05 * m);
}

/** Index of the frame on screen at media time t: the last frame whose PTS <= t. */
export function frameIndexAtTime(pts: readonly number[], t: number): number {
  if (pts.length === 0) return 0;
  if (t < pts[0]) return 0;
  if (t >= pts[pts.length - 1]) return pts.length - 1;
  return bracket(pts, t + 1e-9);
}

/** Seek target that lands reliably on frame n: midpoint between PTS[n] and PTS[n+1]. */
export function seekTimeForFrame(pts: readonly number[], n: number): number {
  if (pts.length === 0) return 0;
  const i = Math.max(0, Math.min(pts.length - 1, Math.round(n)));
  if (i < pts.length - 1) return 0.5 * (pts[i] + pts[i + 1]);
  const iv = frameIntervals(pts);
  const last = iv.length ? median(iv) : 1 / 30;
  return pts[i] + 0.5 * last;
}

/**
 * Constant offset between the browser's presented mediaTime values (requestVideoFrameCallback)
 * and our PTS table. Returns δ such that mediaTime ≈ PTS + δ. Snaps to 0 below 0.1 ms.
 *
 * An offset of a whole number of frames cannot be identified from mediaTimes alone on a constant-rate
 * clip (every frame shift fits equally). Pass `firstIsFrame0 = true` when mediaTimes[0] is the frame
 * presented right after load (always frame 0); that also pins whole-frame offsets (e.g. a browser that
 * ignores the edit list). Without it, the smallest consistent offset is returned.
 */
export function estimatePtsOffset(pts: readonly number[], mediaTimes: readonly number[], firstIsFrame0 = false): number {
  if (pts.length < 2 || mediaTimes.length === 0) return 0;
  if (firstIsFrame0) {
    const d = mediaTimes[0] - pts[0];
    return Math.abs(d) < 1e-4 ? 0 : d;
  }
  const frame = median(frameIntervals(pts));
  const tol = 0.25 * frame;
  const candidates = new Set<number>();
  for (const m of mediaTimes.slice(0, 8)) {
    const k = frameIndexAtTime(pts, m);
    for (let j = Math.max(0, k - 6); j <= Math.min(pts.length - 1, k + 6); j++) {
      candidates.add(Math.round((m - pts[j]) * 1e7) / 1e7);
    }
  }
  candidates.add(0);
  let best = 0;
  let bestScore = -1;
  for (const d of candidates) {
    let score = 0;
    for (const m of mediaTimes) {
      const k = nearestIndex(pts, m - d);
      if (Math.abs(m - d - pts[k]) < tol) score++;
    }
    if (score > bestScore || (score === bestScore && Math.abs(d) < Math.abs(best))) {
      best = d;
      bestScore = score;
    }
  }
  const residuals = mediaTimes.map((m) => {
    const k = nearestIndex(pts, m - best);
    return m - pts[k];
  });
  const refined = median(residuals);
  return Math.abs(refined) < 1e-4 ? 0 : refined;
}

export function nearestIndex(xs: readonly number[], x: number): number {
  if (xs.length === 0) return 0;
  const i = bracket(xs, x);
  if (i + 1 < xs.length && Math.abs(xs[i + 1] - x) < Math.abs(xs[i] - x)) return i + 1;
  return i;
}

// ---------------- Slow motion ----------------

export const SLOWMO_REALTIME_THRESHOLD_FPS = 100;

export function slowMoFactor(captureFps: number, playbackFps: number): number {
  return captureFps / playbackFps;
}

export function toRealTime(videoSeconds: number, factor: number): number {
  return videoSeconds / factor;
}

export interface SlowMoDetection {
  /** Suggested factor; 1 when the file is already high-fps real time. */
  factor: number;
  /** Ask the coach "Was this filmed in slow motion?" */
  ask: boolean;
}

export function detectSlowMo(fileFps: number): SlowMoDetection {
  return fileFps >= SLOWMO_REALTIME_THRESHOLD_FPS ? { factor: 1, ask: false } : { factor: 1, ask: true };
}

export const SLOWMO_PRESETS = [
  { label: 'No: real time', captureFps: null as number | null, factor: 1 },
  { label: '120 → 30 fps (4×)', captureFps: 120, factor: 4 },
  { label: '240 → 30 fps (8×)', captureFps: 240, factor: 8 },
];

// ---------------- Uncertainty and display ----------------

/** One frame at the true capture rate, in real seconds. */
export function markUncertaintyS(frameIntervalVideoS: number, factor: number): number {
  return frameIntervalVideoS / factor;
}

/** Root-sum-square of independent uncertainties. */
export function combineUncertainty(...sigmas: number[]): number {
  return Math.sqrt(sigmas.reduce((s, x) => s + x * x, 0));
}

/** Decimal places supported by an uncertainty: the place of its first significant digit, 0..3. */
export function decimalsFor(uncertaintyS: number): number {
  if (!(uncertaintyS > 0) || !Number.isFinite(uncertaintyS)) return 2;
  const d = -Math.floor(Math.log10(uncertaintyS) + 1e-9);
  return Math.max(0, Math.min(3, d));
}

export interface FormattedTime {
  value: string;
  uncertainty: string;
  decimals: number;
  text: string;
}

/** Format a time with its uncertainty; never shows more decimals than the measurement supports. */
export function formatTimeWithUncertainty(t: number, uncertaintyS: number): FormattedTime {
  const dec = decimalsFor(uncertaintyS);
  const scale = 10 ** dec;
  const value = (Math.round(t * scale) / scale).toFixed(dec);
  // Round the uncertainty *up* at the shown precision so it is never understated.
  const u = Math.ceil(uncertaintyS * scale - 1e-9) / scale;
  const uncertainty = `±${u.toFixed(dec)}`;
  return { value, uncertainty, decimals: dec, text: `${value} ${uncertainty}` };
}

// ---------------- Crossings ----------------

/**
 * Sub-frame crossing time by linear interpolation between the last frame before and the first frame
 * after a crossing. `a` is the signed along-track position of the tracked point relative to the line
 * (negative before the line, >= 0 after).
 */
export function interpolateCrossing(t0: number, a0: number, t1: number, a1: number): number {
  if (a1 === a0) return t1;
  const u = (0 - a0) / (a1 - a0);
  return t0 + Math.max(0, Math.min(1, u)) * (t1 - t0);
}

/** First crossing (a goes from < 0 to >= 0) in a time series, sub-frame interpolated. */
export function findCrossing(series: readonly { t: number; a: number }[]): number | null {
  for (let i = 1; i < series.length; i++) {
    const p = series[i - 1];
    const q = series[i];
    if (p.a < 0 && q.a >= 0) return interpolateCrossing(p.t, p.a, q.t, q.a);
  }
  return null;
}

/** Real elapsed time between two frame marks, from PTS (never index / fps). */
export function elapsedBetweenFrames(pts: readonly number[], startFrame: number, finishFrame: number, factor: number): number {
  return toRealTime(pts[finishFrame] - pts[startFrame], factor);
}

/** Local frame interval around frame n (VFR-aware): mean of the adjacent intervals. */
export function localFrameInterval(pts: readonly number[], n: number): number {
  if (pts.length < 2) return 1 / 30;
  const i = Math.max(0, Math.min(pts.length - 1, n));
  const prev = i > 0 ? pts[i] - pts[i - 1] : pts[1] - pts[0];
  const next = i < pts.length - 1 ? pts[i + 1] - pts[i] : prev;
  return Math.max(prev, next);
}
