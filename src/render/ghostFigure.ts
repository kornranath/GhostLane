// The ghost as a runner: a translucent figure whose torso stands where the ghost's upright does, so that it can be held
// against the athlete's torso. The stride is drawn from the distance covered, so scrubbing back shows the same pose.

/** Metres covered in one stride cycle (two steps). */
const CYCLE_M = 4.2;

type Pt = [number, number];
type Limb = [Pt, Pt, Pt];

/** The set position in the blocks. */
const SET: { hip: Pt; neck: Pt; head: Pt; legs: Limb[]; arms: Limb[] } = {
  hip: [-0.14, 0.45],
  neck: [0.14, 0.41],
  head: [0.23, 0.42],
  legs: [
    [[-0.14, 0.45], [0.02, 0.26], [-0.13, 0.06]],
    [[-0.14, 0.45], [-0.17, 0.2], [-0.38, 0.07]],
  ],
  arms: [
    [[0.13, 0.4], [0.15, 0.22], [0.17, 0.03]],
    [[0.13, 0.4], [0.11, 0.22], [0.11, 0.03]],
  ],
};

/** Joints in body heights: x forwards, y up from the ground. The torso's middle is at x = 0. */
export function figurePose(distanceM: number, blocks = false) {
  const phase = ((distanceM / CYCLE_M) % 1) * 2 * Math.PI;
  // At the start the figure stands: the stride opens over the first metres.
  const open = Math.min(1, Math.max(0, distanceM / 3));
  const limb = (from: Pt, a: number, b: number, l1: number, l2: number): Limb => {
    const mid: Pt = [from[0] + l1 * Math.sin(a), from[1] - l1 * Math.cos(a)];
    return [from, mid, [mid[0] + l2 * Math.sin(b), mid[1] - l2 * Math.cos(b)]];
  };
  const leg = (p: number) => {
    const thigh = open * 0.8 * Math.sin(p);
    // The knee folds most while the leg swings forward.
    return limb([-0.035, 0.52], thigh, thigh - open * (0.3 + 1.3 * Math.max(0, Math.cos(p))), 0.25, 0.25);
  };
  const arm = (p: number) => {
    const upper = -open * 0.9 * Math.sin(p);
    return limb([0.04, 0.78], upper, upper + 0.4 + open * 1.1, 0.16, 0.15);
  };
  const legs = [leg(phase), leg(phase + Math.PI)];
  const arms = [arm(phase), arm(phase + Math.PI)];
  // The lower foot stands on the track, but for a short flight between steps.
  const low = Math.min(legs[0][2][1], legs[1][2][1]);
  const drop = low - Math.min(low, 0.03 * open * Math.abs(Math.sin(phase)) + 0.012);
  const down = ([x, y]: Pt): Pt => [x, y - drop];
  const run = {
    hip: down([-0.035, 0.52]),
    neck: down([0.045, 0.8]),
    head: down([0.08, 0.91]),
    legs: legs.map((l) => l.map(down) as Limb),
    arms: arms.map((l) => l.map(down) as Limb),
  };
  // Out of the blocks: from the set position (trunk level, hands down) up into the stride over the first 15 m.
  const u = blocks ? Math.min(1, Math.max(0, distanceM / 15)) : 1;
  if (u >= 1) return run;
  const up = Math.sqrt(u) * (2 - Math.sqrt(u));
  const mix = (p: Pt, q: Pt): Pt => [p[0] + (q[0] - p[0]) * up, p[1] + (q[1] - p[1]) * up];
  const limbs = (from: Limb[], to: Limb[]) => from.map((l, i) => l.map((p, j) => mix(p, to[i][j])) as Limb);
  return {
    hip: mix(SET.hip, run.hip),
    neck: mix(SET.neck, run.neck),
    head: mix(SET.head, run.head),
    legs: limbs(SET.legs, run.legs),
    arms: limbs(SET.arms, run.arms),
  };
}

let layer: HTMLCanvasElement | null = null;

/** Half the width of hips and shoulders, body heights. */
const HIP_HALF = 0.055;
const SHOULDER_HALF = 0.11;

/**
 * How the figure stands in the picture: the screen step for one body height forwards (along the lane) and for one
 * across it (away from the camera), and the upright's lean. With both, it turns as the runner does while the camera pans.
 */
export interface Stance {
  fx: number;
  fy: number;
  lean: number;
  sx: number;
  sy: number;
}

/** A joint (body heights: x forwards, y up, z away from the camera) on the screen. `height` is the figure's height in screen pixels. */
export function figurePoint([x, y]: Pt, footX: number, footY: number, height: number, s: Stance, z = 0): Pt {
  return [footX + x * s.fx + y * s.lean * height + z * s.sx, footY + x * s.fy - y * height + z * s.sy];
}

export function drawFigure(ctx: CanvasRenderingContext2D, footX: number, footY: number, height: number, stance: Stance, distanceM: number, color: string, blocks = false) {
  const pose = figurePose(distanceM, blocks);
  // Drawn opaque on its own and laid over the picture in one go: limbs that cross must not show through each other.
  if (!layer && typeof document !== 'undefined') layer = document.createElement('canvas');
  const scale = Math.max(1, Math.hypot(ctx.getTransform().a, ctx.getTransform().b));
  const at = (p: Pt, z = 0): Pt => figurePoint(p, footX, footY, height, stance, z);
  // The layer holds every joint, however the lane runs across the picture.
  const joints = [pose.hip, pose.neck, pose.head, ...pose.legs.flat(), ...pose.arms.flat(), [0, 0] as Pt].flatMap((p) => [at(p, -SHOULDER_HALF), at(p, SHOULDER_HALF)]);
  const pad = height * 0.16 + 3;
  const left = Math.min(...joints.map((p) => p[0])) - pad;
  const top = Math.min(...joints.map((p) => p[1])) - pad;
  const right = Math.max(...joints.map((p) => p[0])) + pad;
  const bottom = Math.max(...joints.map((p) => p[1])) + pad;
  const off = layer?.getContext('2d');
  if (!layer || !off) return;
  layer.width = Math.ceil((right - left) * scale);
  layer.height = Math.ceil((bottom - top) * scale);
  off.setTransform(scale, 0, 0, scale, -left * scale, -top * scale);
  off.lineJoin = 'round';

  /** A tapered piece between two joints; widths in body heights. */
  const bone = (a: Pt, b: Pt, wa: number, wb: number, grow: number, fill: string, za = 0, zb = za) => {
    const [p, q] = [at(a, za), at(b, zb)];
    const [ra, rb] = [Math.max(0.8, (wa * height) / 2) + grow, Math.max(0.8, (wb * height) / 2) + grow];
    const n = Math.atan2(q[1] - p[1], q[0] - p[0]) + Math.PI / 2;
    off.fillStyle = fill;
    off.beginPath();
    off.arc(p[0], p[1], ra, n, n + Math.PI);
    off.arc(q[0], q[1], rb, n + Math.PI, n);
    off.closePath();
    off.fill();
  };
  const legOf = (l: Limb, z: number, grow: number, fill: string) => {
    bone(l[0], l[1], 0.095, 0.055, grow, fill, z);
    bone(l[1], l[2], 0.06, 0.028, grow, fill, z);
    bone(l[2], [l[2][0] + 0.065, l[2][1]], 0.032, 0.022, grow, fill, z);
  };
  const armOf = (l: Limb, z: number, grow: number, fill: string) => {
    bone(l[0], l[1], 0.055, 0.038, grow, fill, z);
    bone(l[1], l[2], 0.04, 0.024, grow, fill, z);
  };
  const trunk = (grow: number, fill: string) => {
    // Shoulders, hips and the two flanks: seen from in front it is broad, from the side it closes to one bone.
    bone(pose.neck, pose.hip, 0.15, 0.095, grow, fill);
    for (const z of [-1, 1]) bone(pose.neck, pose.hip, 0.07, 0.06, grow, fill, z * SHOULDER_HALF * 0.8, z * HIP_HALF);
    bone(pose.neck, pose.neck, 0.07, 0.07, grow, fill, -SHOULDER_HALF, SHOULDER_HALF);
    bone(pose.hip, pose.hip, 0.08, 0.08, grow, fill, -HIP_HALF, HIP_HALF);
    const quad = [at(pose.neck, -SHOULDER_HALF * 0.8), at(pose.neck, SHOULDER_HALF * 0.8), at(pose.hip, HIP_HALF), at(pose.hip, -HIP_HALF)];
    off.fillStyle = fill;
    off.beginPath();
    quad.forEach(([x, y], i) => (i ? off.lineTo(x, y) : off.moveTo(x, y)));
    off.closePath();
    off.fill();
    const h = at(pose.head);
    off.fillStyle = fill;
    off.beginPath();
    off.arc(h[0], h[1], Math.max(2, 0.068 * height) + grow, 0, 2 * Math.PI);
    off.fill();
  };
  /** One layer of the body with a dark rim, so that it stands out from a track of any colour. */
  const part = (draw: (grow: number, fill: string) => void, fill: string) => {
    draw(1.5, '#080A0F');
    draw(0, fill);
  };
  const far = /^#[0-9a-f]{6}$/i.test(color) ? `#${[1, 3, 5].map((i) => Math.round(parseInt(color.slice(i, i + 2), 16) * 0.55 + [8, 10, 15][(i - 1) / 2] * 0.45).toString(16).padStart(2, '0')).join('')}` : color;
  part((g, f) => armOf(pose.arms[1], SHOULDER_HALF, g, f), far);
  part((g, f) => legOf(pose.legs[1], HIP_HALF, g, f), far);
  part(trunk, color);
  part((g, f) => legOf(pose.legs[0], -HIP_HALF, g, f), color);
  part((g, f) => armOf(pose.arms[0], -SHOULDER_HALF, g, f), color);

  const alpha = ctx.globalAlpha;
  ctx.save();
  // Shadow where the feet are.
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.beginPath();
  ctx.ellipse(footX, footY, height * 0.18, Math.max(1.5, height * 0.028), Math.atan(stance.fy / (stance.fx || 1e-6)), 0, 2 * Math.PI);
  ctx.fill();
  ctx.globalAlpha = alpha * 0.6;
  ctx.drawImage(layer, left, top, layer.width / scale, layer.height / scale);
  ctx.restore();
}
