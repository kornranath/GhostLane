// Runner tracking by detection association (brief §4.2). Pure TS. Detections come from MediaPipe in the
// worker, or from the synthetic demo's ground truth. Identity is the one the coach tapped; association
// uses IoU against a constant-velocity prediction, box size and a colour histogram.

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Detection {
  box: Box;
  score: number;
  /** Torso point (hip–shoulder midpoint) from pose, if available. */
  torso?: { x: number; y: number };
  /** Lowest foot point (ground contact), if available. */
  footY?: number;
  /** Normalised colour histogram of the box contents (any fixed length). */
  hist?: number[];
}

export interface TrackPoint {
  frame: number;
  /** Video time of the frame (seconds). */
  t: number;
  box: Box;
  torso: { x: number; y: number };
  footY: number;
  source: 'detect' | 'manual';
  /** Association cost (lower is better), for confidence. */
  cost: number;
}

export interface FrameDetections {
  frame: number;
  t: number;
  dets: Detection[];
}

export const iou = (a: Box, b: Box): number => {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const u = a.w * a.h + b.w * b.h - inter;
  return u > 0 ? inter / u : 0;
};

const centre = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** Torso point when pose is unavailable: box centre line, ~42% down from the top. */
export function torsoFromBox(b: Box): { x: number; y: number } {
  return { x: b.x + b.w / 2, y: b.y + 0.42 * b.h };
}

function histDistance(a?: number[], b?: number[]): number {
  if (!a || !b || a.length !== b.length) return 0;
  // Hellinger distance in [0, 1].
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.sqrt(Math.max(0, a[i]) * Math.max(0, b[i]));
  return Math.sqrt(Math.max(0, 1 - s));
}

export interface TrackerOptions {
  /** Maximum association cost to accept a detection. */
  maxCost?: number;
  /** Give up after this many seconds without a match (video time). */
  maxGapS?: number;
  colourWeight?: number;
  sizeWeight?: number;
  positionWeight?: number;
  /** Reject a candidate whose colour signature differs more than this from the runner's (Hellinger). */
  maxColourDistance?: number;
  /** Skip a frame when the runner-up costs less than this much more than the best match. */
  ambiguityMargin?: number;
}

/** Pick the detection the coach tapped: the box containing the point, else the nearest centre. */
export function pickSeed(dets: readonly Detection[], tap: { x: number; y: number }): Detection | null {
  if (dets.length === 0) return null;
  const inside = dets.filter((d) => tap.x >= d.box.x && tap.x <= d.box.x + d.box.w && tap.y >= d.box.y && tap.y <= d.box.y + d.box.h);
  const pool = inside.length ? inside : dets;
  let best = pool[0];
  let bd = Infinity;
  for (const d of pool) {
    const c = centre(d.box);
    const dd = Math.hypot(c.x - tap.x, c.y - tap.y) / Math.max(1, d.box.h);
    if (dd < bd) {
      bd = dd;
      best = d;
    }
  }
  return best;
}

function toPoint(fd: FrameDetections, d: Detection, cost: number): TrackPoint {
  return {
    frame: fd.frame,
    t: fd.t,
    box: d.box,
    torso: d.torso ?? torsoFromBox(d.box),
    footY: d.footY ?? d.box.y + d.box.h,
    source: 'detect',
    cost,
  };
}

/**
 * Associate detections frame to frame in one direction starting from a seed detection.
 * `frames` must be ordered in the direction of travel (ascending or descending frame index).
 */
function trackDirection(frames: readonly FrameDetections[], seed: TrackPoint, seedHist: number[] | undefined, opts: Required<TrackerOptions>): TrackPoint[] {
  const out: TrackPoint[] = [];
  const hist: { p: TrackPoint }[] = [{ p: seed }];
  // Colour reference: anchored to the tapped seed, with a slowly adapting part for lighting changes. It
  // adapts only on unambiguous matches, so a single wrong match cannot drag identity to a neighbour.
  let adapted = seedHist;
  const refOf = () => (seedHist && adapted ? seedHist.map((v, i) => 0.6 * v + 0.4 * adapted![i]) : seedHist);
  for (const fd of frames) {
    const last = hist[hist.length - 1].p;
    if (Math.abs(fd.t - last.t) > opts.maxGapS) break;
    // Size reference: median of recent heights (box height swings ~±10% with the stride, so it is
    // never extrapolated). Position: constant velocity from the oldest to the newest recent match.
    const hs = hist.map((q) => q.p.box.h).sort((x, y) => x - y);
    const hRef = hs[hs.length >> 1];
    let pc = centre(last.box);
    if (hist.length >= 2) {
      const first = hist[0].p;
      const dt = last.t - first.t;
      if (Math.abs(dt) > 1e-9) {
        const c0 = centre(first.box);
        const c1 = centre(last.box);
        const k = (fd.t - last.t) / dt;
        pc = { x: c1.x + k * (c1.x - c0.x), y: c1.y + k * (c1.y - c0.y) };
      }
    }
    const wRef = last.box.w * (hRef / last.box.h);
    const pred: Box = { x: pc.x - wRef / 2, y: pc.y - hRef / 2, w: wRef, h: hRef };
    const refHist = refOf();
    let best: { d: Detection; cost: number } | null = null;
    let second = Infinity;
    for (const d of fd.dets) {
      const dc = centre(d.box);
      const colourD = histDistance(refHist, d.hist);
      if (colourD > opts.maxColourDistance) continue; // different kit: never the same person
      const cost =
        0.5 * (1 - iou(pred, d.box)) +
        opts.positionWeight * (Math.hypot(dc.x - pc.x, dc.y - pc.y) / Math.max(4, hRef)) +
        opts.sizeWeight * Math.abs(Math.log(d.box.h / hRef)) +
        opts.colourWeight * colourD;
      if (!best || cost < best.cost) {
        if (best) second = Math.min(second, best.cost);
        best = { d, cost };
      } else second = Math.min(second, cost);
    }
    if (!best || best.cost >= opts.maxCost) continue; // dropout: keep predicting from the last match
    // Two plausible people and no clear winner (e.g. the tracked runner missed while a neighbour overlaps):
    // skip the frame rather than risk an identity swap.
    const ambiguous = second - best.cost < opts.ambiguityMargin;
    if (ambiguous) continue;
    const p = toPoint(fd, best.d, best.cost);
    out.push(p);
    hist.push({ p });
    if (hist.length > 5) hist.shift();
    // Slowly adapt the colour reference (lighting changes across the run).
    if (best.d.hist && adapted && second - best.cost > 2 * opts.ambiguityMargin) adapted = adapted.map((v, i) => 0.9 * v + 0.1 * best!.d.hist![i]);
  }
  return out;
}

/**
 * Track the tapped runner across all frames (both directions from the seed frame).
 * Returns matched points sorted by frame; frames with no accepted detection are absent (gaps).
 */
export function trackRunner(frames: readonly FrameDetections[], seedFrame: number, tap: { x: number; y: number }, options: TrackerOptions = {}): TrackPoint[] {
  const opts: Required<TrackerOptions> = {
    maxCost: options.maxCost ?? 1.6,
    maxGapS: options.maxGapS ?? 0.6,
    colourWeight: options.colourWeight ?? 2.0,
    sizeWeight: options.sizeWeight ?? 1.5,
    positionWeight: options.positionWeight ?? 1.2,
    ambiguityMargin: options.ambiguityMargin ?? 0.25,
    maxColourDistance: options.maxColourDistance ?? 0.35,
  };
  const sorted = [...frames].sort((a, b) => a.frame - b.frame);
  const si = sorted.findIndex((f) => f.frame === seedFrame);
  if (si < 0) throw new Error('trackRunner: seed frame has no detections entry');
  const seedDet = pickSeed(sorted[si].dets, tap);
  if (!seedDet) return [];
  const seed = toPoint(sorted[si], seedDet, 0);
  const fwd = trackDirection(sorted.slice(si + 1), seed, seedDet.hist, opts);
  const back = trackDirection(sorted.slice(0, si).reverse(), seed, seedDet.hist, opts);
  return [...back.reverse(), seed, ...fwd];
}
