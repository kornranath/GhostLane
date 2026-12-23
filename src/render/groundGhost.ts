// Ghost placement through a solved, moving camera: a mark across the runner's lane at a track distance, or an
// arrow at the edge of the picture when the ghost is out of shot. Pure (no DOM), in video pixels.

type Pt = { x: number; y: number };

/** The part of engine/trackCamera the renderer needs. World: s along the track, y sideways (0 = lane centre,
 *  positive away from the camera), z up; t = video time. */
export interface GroundCamera {
  project(s: number, y: number, z: number, t: number): Pt | null;
  groundAt(x: number, y: number, t: number): { s: number; y: number } | null;
}

export const HALF_LANE_M = 0.61;

export interface LaneMark {
  near: Pt;
  far: Pt;
  base: Pt;
  pxPerM: number;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type GhostPlacement = { kind: 'mark'; at: LaneMark } | { kind: 'edge'; x: number; y: number; angle: number } | { kind: 'none' };

export function laneMarkAt(cam: GroundCamera, s: number, t: number): LaneMark | null {
  const near = cam.project(s, -HALF_LANE_M, 0, t);
  const far = cam.project(s, HALF_LANE_M, 0, t);
  const base = cam.project(s, 0, 0, t);
  const up = cam.project(s, 0, 1, t);
  if (!near || !far || !base || !up) return null;
  return { near, far, base, pxPerM: Math.hypot(up.x - base.x, up.y - base.y) };
}

const inside = (p: Pt, r: Rect) => p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1;

/**
 * @param shown  the part of the video on screen (video pixels)
 * @param refS   a distance known to be in front of the camera (the runner's), used to find the direction when
 *               the ghost is behind the camera; null if unknown
 * @param inset  how far inside the edge the arrow sits
 */
export function placeGhost(cam: GroundCamera, s: number, t: number, heightM: number, shown: Rect, refS: number | null, inset: number): GhostPlacement {
  const at = laneMarkAt(cam, s, t);
  if (at) {
    const top = { x: at.base.x, y: at.base.y - heightM * at.pxPerM };
    if ([at.base, at.near, at.far, top].some((p) => inside(p, shown))) return { kind: 'mark', at };
  }
  const c = { x: (shown.x0 + shown.x1) / 2, y: (shown.y0 + shown.y1) / 2 };
  let dx: number;
  let dy: number;
  if (at) {
    dx = at.base.x - c.x;
    dy = at.base.y - c.y;
  } else {
    if (refS === null) return { kind: 'none' };
    // Behind the camera: walk from the runner towards the ghost and keep the last direction seen.
    let prev: Pt | null = null;
    let last: Pt | null = null;
    for (let i = 0; i <= 40; i++) {
      const p = cam.project(refS + ((s - refS) * i) / 40, 0, 0, t);
      if (!p) break;
      prev = last;
      last = p;
    }
    if (!prev || !last) return { kind: 'none' };
    dx = last.x - prev.x;
    dy = last.y - prev.y;
  }
  if (Math.hypot(dx, dy) < 1e-9) return { kind: 'none' };
  const hw = Math.max(1, (shown.x1 - shown.x0) / 2 - inset);
  const hh = Math.max(1, (shown.y1 - shown.y0) / 2 - inset);
  const k = Math.min(hw / Math.max(1e-9, Math.abs(dx)), hh / Math.max(1e-9, Math.abs(dy)));
  return { kind: 'edge', x: c.x + dx * k, y: c.y + dy * k, angle: Math.atan2(dy, dx) };
}
