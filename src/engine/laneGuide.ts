// The runner's lane as an identity check while following (brief §4.2).
//
// The camera only turns and zooms, so every viewing direction can be expressed in one fixed frame. A runner who
// keeps to a straight lane at a constant torso height then stays on one plane through the camera. Neighbours
// run on other planes, a third of a body or more away in the picture, even when their kit is identical and they
// overlap. No calibration is needed: the plane is fitted to the points already followed.

import { apply, cross, dot, normalise, transpose, type CameraPose, type Vec3 } from './cameraPath';

/** Line in the picture on which the runner's torso is expected: signed distance = nx·x + ny·y + c (pixels). */
export interface LaneLine {
  nx: number;
  ny: number;
  c: number;
}

interface Seen {
  t: number;
  ray: Vec3;
  /** Body height as an angle. */
  size: number;
}

/** Points used per fit, nearest in time first: long enough to be stiff, short enough to forgive small lens errors. */
const NEAREST = 75;
const MIN_POINTS = 15;
/** The points must span this many body heights along the lane before their direction means anything. */
const MIN_SPAN = 3;
/** Never extrapolate further than this fraction of the span. */
const MAX_REACH = 0.6;
const NOISE = 0.08;

export class LaneGuide {
  private readonly seen: Seen[] = [];
  constructor(
    private readonly cx: number,
    private readonly cy: number,
  ) {}

  add(t: number, pose: CameraPose, p: { x: number; y: number }, h: number) {
    this.seen.push({ t, ray: normalise(apply(transpose(pose.R), [(p.x - this.cx) / pose.f, (p.y - this.cy) / pose.f, 1])), size: h / pose.f });
  }

  /** The lane line in the picture at time t, seen with this pose; null while it is not known well enough. */
  line(t: number, pose: CameraPose): LaneLine | null {
    if (this.seen.length < MIN_POINTS) return null;
    const near = [...this.seen].sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t)).slice(0, NEAREST);
    // Gnomonic projection around the mean direction: planes through the camera become straight lines.
    let m: Vec3 = [0, 0, 0];
    for (const s of near) m = [m[0] + s.ray[0], m[1] + s.ray[1], m[2] + s.ray[2]];
    m = normalise(m);
    const e1 = normalise(cross(Math.abs(m[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], m));
    const e2 = cross(m, e1);
    const q = near.map((s) => {
      const z = dot(s.ray, m);
      return { a: dot(s.ray, e1) / z, b: dot(s.ray, e2) / z, size: s.size, w: 1 };
    });
    let nx = 0;
    let ny = 1;
    let d = 0;
    let along = 0;
    for (let it = 0; it < 5; it++) {
      let sw = 0;
      let ma = 0;
      let mb = 0;
      for (const p of q) {
        sw += p.w;
        ma += p.w * p.a;
        mb += p.w * p.b;
      }
      ma /= sw;
      mb /= sw;
      let aa = 0;
      let ab = 0;
      let bb = 0;
      for (const p of q) {
        aa += p.w * (p.a - ma) ** 2;
        ab += p.w * (p.a - ma) * (p.b - mb);
        bb += p.w * (p.b - mb) ** 2;
      }
      const th = 0.5 * Math.atan2(2 * ab, aa - bb); // direction of the lane
      nx = -Math.sin(th);
      ny = Math.cos(th);
      d = nx * ma + ny * mb;
      const pos = q.map((p) => p.a * ny - p.b * nx);
      along = Math.max(...pos) - Math.min(...pos);
      for (const p of q) p.w = 1 / (1 + ((nx * p.a + ny * p.b - d) / (NOISE * p.size)) ** 2);
    }
    const size = q.map((p) => p.size).sort((a, b) => a - b)[q.length >> 1];
    if (along < MIN_SPAN * size) return null;
    // Where the camera looks now, relative to the part of the lane already seen.
    const fwd = apply(transpose(pose.R), [0, 0, 1]);
    const z = dot(fwd, m);
    if (z < 0.3) return null;
    const here = (dot(fwd, e1) / z) * ny - (dot(fwd, e2) / z) * nx;
    const pos = q.map((p) => p.a * ny - p.b * nx);
    const beyond = Math.max(0, here - Math.max(...pos), Math.min(...pos) - here);
    if (beyond > MAX_REACH * along) return null;
    // Back to a plane through the camera, then to a line in this picture.
    const n: Vec3 = [nx * e1[0] + ny * e2[0] - d * m[0], nx * e1[1] + ny * e2[1] - d * m[1], nx * e1[2] + ny * e2[2] - d * m[2]];
    const k = apply(pose.R, n);
    const g = Math.hypot(k[0], k[1]);
    if (g < 1e-9) return null;
    return { nx: k[0] / g, ny: k[1] / g, c: (k[2] * pose.f - k[0] * this.cx - k[1] * this.cy) / g };
  }
}
