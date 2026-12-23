// Follows one runner frame by frame (brief §4.2), using the camera's own motion.
//
// In a panning shot a runner's screen position says little: the camera follows them unevenly. Relative to the
// background, though, a sprinter moves very smoothly. So past positions are carried along with the background
// from frame to frame (cameraPath.ts) and the next position is a straight-line extrapolation there. That gives a
// tight prediction even while the camera jerks or zooms, which is what keeps identity among eight similar
// runners. The same class serves offline association (tracker.ts) with "no camera motion".

import type { Box, Detection, TrackPoint } from './tracker';
import type { LaneLine } from './laneGuide';
import { histDistance, iou, torsoFromBox } from './tracker';

export interface FollowerOptions {
  maxCost: number;
  /** Give up after this many seconds without a match (video time). */
  maxGapS: number;
  colourWeight: number;
  sizeWeight: number;
  positionWeight: number;
  /** Reject a candidate whose colour signature differs more than this from the runner's (Hellinger). */
  maxColourDistance: number;
  /** Skip a frame when the runner-up costs less than this much more than the best match. */
  ambiguityMargin: number;
  /** Reject a candidate further than this from the prediction, in body heights (grows a little while the
   *  runner is missing). Only safe when camera motion is measured. */
  maxJump: number;
}

export const FOLLOWER_DEFAULTS: FollowerOptions = {
  maxCost: 1.6,
  maxGapS: 0.6,
  colourWeight: 2.0,
  sizeWeight: 1.5,
  positionWeight: 1.2,
  ambiguityMargin: 0.25,
  maxColourDistance: 0.35,
  maxJump: Infinity,
};

/** With measured camera motion the prediction is good to a few pixels, so position decides identity. */
export const CAMERA_AWARE: FollowerOptions = { ...FOLLOWER_DEFAULTS, maxJump: 0.28, positionWeight: 2.5, colourWeight: 1.6, maxColourDistance: 0.68, maxGapS: 0.8, ambiguityMargin: 0.15 };

/** Followed point: the torso (steady), not the box centre (swings with arms and legs). */
interface Past {
  t: number;
  x: number;
  y: number;
  h: number;
  w: number;
}

export interface Prediction {
  box: Box;
  /** Expected torso point. */
  point: { x: number; y: number };
  /** Frames since the last accepted match. */
  misses: number;
}

export interface Match {
  d: Detection;
  cost: number;
  colourD: number;
  /** No other candidate came close. */
  clear: boolean;
}

/** A match this good needs no second look at the frame; on a known lane a fair match is enough. */
const GOOD_MATCH = 0.95;
const GOOD_MATCH_IN_LANE = 1.25;

const HISTORY = 30;
/** Weight halves about every 9 matches. */
const DECAY = 0.925;
/** Fit noise and priors, in body heights: torso jitter, speed (per s), acceleration (per s²). */
const SIGMA_POS = 0.06;
const SIGMA_SPEED = 8;
const SIGMA_ACC = 2;
const TORSO_V = 0.4;
/** Torso further than this from the lane line, in body heights: somebody else. */
const MAX_OFF_LANE = 0.28;

/** Symmetric positive definite 3×3 system (Cholesky). */
function solve3(a: readonly number[], b: readonly number[]): number[] {
  const l00 = Math.sqrt(a[0]);
  const l10 = a[3] / l00;
  const l20 = a[6] / l00;
  const l11 = Math.sqrt(a[4] - l10 * l10);
  const l21 = (a[7] - l20 * l10) / l11;
  const l22 = Math.sqrt(a[8] - l20 * l20 - l21 * l21);
  const y0 = b[0] / l00;
  const y1 = (b[1] - l10 * y0) / l11;
  const y2 = (b[2] - l20 * y0 - l21 * y1) / l22;
  const x2 = y2 / l22;
  const x1 = (y1 - l21 * x2) / l11;
  return [(y0 - l10 * x1 - l20 * x2) / l00, x1, x2];
}

export class RunnerFollower {
  private past: Past[] = [];
  private adapted: number[] | undefined;
  private misses = 0;
  private lastT: number;
  /** Where the runner's lane is in the current picture, when known (laneGuide.ts). */
  private lane: LaneLine | null = null;
  /** Colour distances of recent matches: how much this runner's own signature varies here. */
  private colours: number[] = [];
  lost = false;

  constructor(seed: TrackPoint, private readonly seedHist: number[] | undefined, private readonly opts: FollowerOptions = FOLLOWER_DEFAULTS) {
    this.adapted = seedHist;
    this.lastT = seed.t;
    this.remember(seed);
  }

  private remember(p: TrackPoint) {
    this.past.push({ t: p.t, x: p.torso.x, y: p.torso.y, h: p.box.h, w: p.box.w });
    if (this.past.length > HISTORY) this.past.shift();
    this.lastT = p.t;
  }

  /** Carry the remembered positions into the next frame's coordinates (background motion and zoom). */
  moveWithCamera(map: (x: number, y: number) => { x: number; y: number }, z: number) {
    for (const p of this.past) {
      const q = map(p.x, p.y);
      p.x = q.x;
      p.y = q.y;
      p.h *= z;
      p.w *= z;
    }
  }

  /** Tell the follower where the runner's lane is in the coming frame (null: unknown). */
  setLane(line: LaneLine | null) {
    this.lane = line;
  }

  private offLane(p: { x: number; y: number }): number {
    return this.lane ? this.lane.nx * p.x + this.lane.ny * p.y + this.lane.c : 0;
  }

  predict(t: number): Prediction {
    const P = this.past;
    // Size: median of recent heights (box height swings with the stride, so it is never extrapolated).
    const hs = P.map((q) => q.h).sort((a, b) => a - b);
    const hRef = hs[hs.length >> 1];
    const ws = P.map((q) => q.w).sort((a, b) => a - b);
    const w = ws[ws.length >> 1];
    const free = this.extrapolate(t, hRef);
    const off = this.offLane(free); // the lane is known better than the drift of a few noisy points
    const x = free.x - off * (this.lane?.nx ?? 0);
    const y = free.y - off * (this.lane?.ny ?? 0);
    return { box: { x: x - w / 2, y: y - TORSO_V * hRef, w, h: hRef }, point: { x, y }, misses: this.misses };
  }

  /**
   * Smooth motion through the recent positions, evaluated at t. Position, speed and a small acceleration are
   * fitted together; the acceleration prior keeps one or two bad boxes from bending the path, and robust
   * weights discount them (a box around two runners shifts the torso by a third of a body).
   */
  private extrapolate(t: number, h: number): { x: number; y: number } {
    const P = this.past;
    const wPos = 1 / (SIGMA_POS * h) ** 2;
    const pv = 1 / (SIGMA_SPEED * h) ** 2;
    const pa = 1 / (SIGMA_ACC * h) ** 2;
    const g = P.map((_, i) => DECAY ** (P.length - 1 - i));
    let cx = [P[P.length - 1].x, 0, 0];
    let cy = [P[P.length - 1].y, 0, 0];
    for (let it = 0; it < 4; it++) {
      const A = [0, 0, 0, 0, pv, 0, 0, 0, pa];
      const bx = [0, 0, 0];
      const by = [0, 0, 0];
      P.forEach((q, i) => {
        const d = q.t - t;
        const J = [1, d, 0.5 * d * d];
        const e = it ? Math.hypot(cx[0] + cx[1] * J[1] + cx[2] * J[2] - q.x, cy[0] + cy[1] * J[1] + cy[2] * J[2] - q.y) / (2 * SIGMA_POS * h) : 0;
        const w = (wPos * g[i]) / (1 + e * e);
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) A[3 * r + c] += w * J[r] * J[c];
          bx[r] += w * J[r] * q.x;
          by[r] += w * J[r] * q.y;
        }
      });
      cx = solve3(A, bx);
      cy = solve3(A, by);
    }
    return { x: cx[0], y: cy[0] };
  }

  /** Window for the detector: tight around the prediction, wider after misses. */
  searchWindow(t: number): Box {
    const { box, misses } = this.predict(t);
    const size = box.h * Math.min(4.5, 2.1 + 0.35 * misses);
    return { x: box.x + box.w / 2 - size / 2, y: box.y + box.h / 2 - size / 2, w: size, h: size };
  }

  /** True (and permanently lost) once the runner has been missing for too long. */
  expired(t: number): boolean {
    // On a known lane the runner can be found again after a longer overlap.
    if (Math.abs(t - this.lastT) > this.opts.maxGapS * (this.lane ? 1.6 : 1)) this.lost = true;
    return this.lost;
  }

  /** Nobody acceptable in this frame. */
  miss() {
    this.misses++;
  }

  /** Match a frame's detections. Returns the accepted point, or null (missed or too ambiguous to be safe). */
  update(frame: number, t: number, dets: readonly Detection[]): TrackPoint | null {
    const m = this.match(t, dets);
    return m && this.accept(frame, t, m);
  }

  /** Colour distance that would be unusual for this runner (a neighbour, or a box half on a neighbour). */
  private usualColour(): number {
    const c = [...this.colours, 0.3, 0.3, 0.3].sort((a, b) => a - b);
    return Math.max(0.25, c[c.length >> 1]);
  }

  /** Best candidate without committing to it, so several looks at one frame can be compared. */
  match(t: number, dets: readonly Detection[]): Match | null {
    const o = this.opts;
    if (this.expired(t)) return null;
    const usual = this.usualColour();
    const { box: pred, point } = this.predict(t);
    // Colour reference: anchored to the tapped seed, with a slowly adapting part for lighting changes.
    const ref = this.seedHist && this.adapted ? this.seedHist.map((v, i) => 0.6 * v + 0.4 * this.adapted![i]) : this.seedHist;
    let best: { d: Detection; cost: number; colourD: number } | null = null;
    let second = Infinity;
    const colour = dets.map((d) => histDistance(ref, d.hist));
    const nearest = [...colour].sort((a, b) => a - b);
    for (const [i, d] of dets.entries()) {
      const colourD = colour[i];
      if (colourD > o.maxColourDistance) continue;
      const odd = o.maxJump < Infinity ? Math.max(0, colourD - usual - 0.08) : 0;
      const body = d.torso ?? torsoFromBox(d.box);
      const jump = Math.hypot(body.x - point.x, body.y - point.y) / Math.max(4, pred.h);
      const side = Math.abs(this.offLane(body)) / Math.max(4, pred.h);
      if (side > MAX_OFF_LANE) continue;
      // Kit that matches while nobody else's comes close allows a wider search.
      const unique = colourD < 0.45 && nearest.length > 1 && colourD === nearest[0] && nearest[1] - colourD > 0.2;
      if (jump > o.maxJump * (unique ? 1.9 : 1) * (1 + 0.06 * this.misses)) continue;
      // The pose found somebody else's torso at the edge of the box.
      const lean = d.torso ? Math.max(0, Math.abs(d.torso.x - d.box.x - d.box.w / 2) / Math.max(4, pred.h) - 0.08) : 0;
      // Much wider than usual: probably a box around two runners.
      const wide = Math.max(0, Math.log(d.box.w / pred.w) - 0.35);
      const cost =
        0.5 * (1 - iou(pred, d.box)) +
        o.positionWeight * (unique ? 0.5 : 1) * jump +
        0.8 * wide +
        1.5 * odd +
        3 * lean +
        4 * Math.max(0, side - 0.1) +
        o.sizeWeight * Math.abs(Math.log(d.box.h / pred.h)) +
        o.colourWeight * colourD;
      if (!best || cost < best.cost) {
        if (best) second = Math.min(second, best.cost);
        best = { d, cost, colourD };
      } else second = Math.min(second, cost);
    }
    // Dropout, or two plausible people and no clear winner: skip rather than risk an identity swap.
    if (!best || best.cost >= o.maxCost || second - best.cost < o.ambiguityMargin) return null;
    return { ...best, clear: second - best.cost > 2 * o.ambiguityMargin };
  }

  convincing(m: Match): boolean {
    return m.cost < (this.lane && m.clear ? GOOD_MATCH_IN_LANE : GOOD_MATCH);
  }

  accept(frame: number, t: number, best: Match): TrackPoint {
    this.misses = 0;
    this.colours.push(best.colourD);
    if (this.colours.length > 15) this.colours.shift();
    const p: TrackPoint = {
      frame,
      t,
      box: best.d.box,
      torso: best.d.torso ?? torsoFromBox(best.d.box),
      footY: best.d.footY ?? best.d.box.y + best.d.box.h,
      source: 'detect',
      cost: best.cost,
    };
    this.remember(p);
    if (best.d.hist && this.adapted && best.clear) this.adapted = this.adapted.map((v, i) => 0.9 * v + 0.1 * best.d.hist![i]);
    return p;
  }
}
