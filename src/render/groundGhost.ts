// Ghost placement through a solved, moving camera: a mark across the runner's lane at a track distance, or an
// arrow at the edge of the picture when the ghost is out of shot. Pure (no DOM), in video pixels.

type Pt = { x: number; y: number };

/** The part of engine/trackCamera the renderer needs. World: s along the track, y sideways (0 = lane centre,
 *  positive away from the camera), z up; t = video time. */
export interface GroundCamera {
  project(s: number, y: number, z: number, t: number): Pt | null;
  groundAt(x: number, y: number, t: number): { s: number; y: number } | null;
  /** See TrackCamera.toward. Without it, the direction to a ghost behind the camera is walked from the runner. */
  toward?(s: number, y: number, z: number, t: number): { x: number; y: number; z: number };
  /** Where the runner's lane really lies, if that is known better than y = 0 ± half a lane (metres). */
  lane?: { middleAt(t: number): number; widthAt(t: number): number };
}

export const HALF_LANE_M = 0.61;

export interface LaneMark {
  near: Pt;
  far: Pt;
  /** Foot of the ghost's upright. */
  base: Pt;
  pxPerM: number;
  /** How far the upright goes sideways in the picture per pixel it goes up (the camera looks at it at an angle). */
  lean?: number;
  /** Where one metre further along the lane goes in the picture (video pixels): the way the runner there is heading. */
  forward?: Pt;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** x kept between lo and hi, slowing down over the last r before them instead of stopping dead. */
export function softClamp(x: number, lo: number, hi: number, r: number): number {
  if (hi - lo < 2 * r) return Math.max(lo, Math.min(hi, x));
  const above = (v: number) => (v >= r ? v : v <= -r ? 0 : (v + r) ** 2 / (4 * r));
  return x < (lo + hi) / 2 ? lo + above(x - lo) : hi - above(hi - x);
}

export interface EdgeArrow {
  x: number;
  y: number;
  angle: number;
}

/**
 * Where the ghost is drawn. `leaving` goes from 0 to 1 while the last bit of the ghost slides out of the picture: the
 * mark's label fades out and the arrow fades in by that much, so neither ever pops up. The mark itself needs no
 * fading: the edge of the picture cuts it off.
 */
export type GhostPlacement =
  | { kind: 'mark'; at: LaneMark; leaving: number; edge: EdgeArrow | null }
  | ({ kind: 'edge'; at: LaneMark | null } & EdgeArrow)
  | { kind: 'none' };

export const smoothstep = (a: number, b: number, x: number): number => {
  const u = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
};

export function laneMarkAt(cam: GroundCamera, s: number, t: number): LaneMark | null {
  const y = cam.lane?.middleAt(t) ?? 0;
  const half = cam.lane ? cam.lane.widthAt(t) / 2 : HALF_LANE_M;
  const near = cam.project(s, y - half, 0, t);
  const far = cam.project(s, y + half, 0, t);
  // The upright stands where distances are measured, over y = 0: a runner's torso at s lies on it (trackCamera's
  // distanceOf). The line across the lane goes where the lane is seen, which can be a little to one side.
  const base = cam.project(s, 0, 0, t);
  const up = cam.project(s, 0, 1, t);
  if (!near || !far || !base || !up) return null;
  const lean = Math.max(-0.5, Math.min(0.5, (up.x - base.x) / Math.max(1e-6, base.y - up.y)));
  // Half a metre each way, or one side only where the other is out of the camera's sight.
  const next = cam.project(s + 0.5, 0, 0, t);
  const prev = cam.project(s - 0.5, 0, 0, t);
  const [a, b, m] = next && prev ? [prev, next, 1] : [prev ?? base, next ?? base, 0.5];
  return { near, far, base, pxPerM: Math.hypot(up.x - base.x, up.y - base.y), lean, forward: { x: (b.x - a.x) / m, y: (b.y - a.y) / m } };
}

/** How far a point is inside a rectangle, pixels (negative: outside). */
const depthIn = (p: Pt, r: Rect) => Math.min(p.x - r.x0, r.x1 - p.x, p.y - r.y0, r.y1 - p.y);

/**
 * @param shown  the part of the video on screen (video pixels)
 * @param refS   a distance known to be in front of the camera (the runner's), used to find the direction when
 *               the ghost is behind the camera; null if unknown
 * @param inset  how far inside the edge the arrow sits
 */
export function placeGhost(cam: GroundCamera, s: number, t: number, heightM: number, shown: Rect, refS: number | null, inset: number): GhostPlacement {
  const at = laneMarkAt(cam, s, t);
  if (!at) {
    const edge = edgeArrow(cam, null, s, t, shown, refS, inset);
    return edge ? { kind: 'edge', at, ...edge } : { kind: 'none' };
  }
  const top = { x: at.base.x, y: at.base.y - heightM * at.pxPerM };
  // Zoomed into the torso, foot and head are both out of the picture while the ghost fills it: the middle counts too.
  const middle = { x: at.base.x, y: at.base.y - 0.6 * heightM * at.pxPerM };
  const seen = Math.max(...[at.base, at.near, at.far, top, middle].map((p) => depthIn(p, shown)));
  const leaving = 1 - smoothstep(0, 2.5 * inset, seen);
  const edge = leaving > 0 ? edgeArrow(cam, at, s, t, shown, refS, inset) : null;
  if (seen >= 0) return { kind: 'mark', at, leaving, edge };
  return edge ? { kind: 'edge', at, ...edge } : { kind: 'none' };
}

/** Arrow just inside the picture, on the line from its middle towards the ghost. */
function edgeArrow(cam: GroundCamera, at: LaneMark | null, s: number, t: number, shown: Rect, refS: number | null, inset: number): EdgeArrow | null {
  const c = { x: (shown.x0 + shown.x1) / 2, y: (shown.y0 + shown.y1) / 2 };
  let dx: number;
  let dy: number;
  if (at) {
    dx = at.base.x - c.x;
    dy = at.base.y - c.y;
  } else if (cam.toward) {
    // Beside or behind the camera: the way to turn. Joins the direction above as the ghost passes the camera.
    const q = cam.toward(s, 0, 0, t);
    dx = q.x;
    dy = q.y;
  } else {
    if (refS === null) return null;
    // Behind the camera: walk from the runner towards the ghost and keep the last direction seen.
    let prev: Pt | null = null;
    let last: Pt | null = null;
    for (let i = 0; i <= 40; i++) {
      const p = cam.project(refS + ((s - refS) * i) / 40, 0, 0, t);
      if (!p) break;
      prev = last;
      last = p;
    }
    if (!prev || !last) return null;
    dx = last.x - prev.x;
    dy = last.y - prev.y;
  }
  if (Math.hypot(dx, dy) < 1e-9) return null;
  const hw = Math.max(1, (shown.x1 - shown.x0) / 2 - inset);
  const hh = Math.max(1, (shown.y1 - shown.y0) / 2 - inset);
  const k = Math.min(hw / Math.max(1e-9, Math.abs(dx)), hh / Math.max(1e-9, Math.abs(dy)));
  return { x: c.x + dx * k, y: c.y + dy * k, angle: Math.atan2(dy, dx) };
}
