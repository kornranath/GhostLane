// The ghost as a runner: a translucent figure whose torso stands where the ghost's upright does, so that it can be held
// against the athlete's torso. The stride is drawn from the distance covered, so scrubbing back shows the same pose.

/** Metres covered in one stride cycle (two steps). */
const CYCLE_M = 4.2;

type Pt = [number, number];

/** Joints in body heights: x forwards, y up from the ground. The torso's middle is at x = 0. */
export function figurePose(distanceM: number) {
  const phase = ((distanceM / CYCLE_M) % 1) * 2 * Math.PI;
  // At the start the figure stands: the stride opens over the first metres.
  const open = Math.min(1, Math.max(0, distanceM / 3));
  const hip: Pt = [-0.035, 0.52];
  const neck: Pt = [0.045, 0.81];
  const head: Pt = [0.075, 0.91];
  const limb = (from: Pt, a: number, b: number, l1: number, l2: number): [Pt, Pt, Pt] => {
    const mid: Pt = [from[0] + l1 * Math.sin(a), from[1] - l1 * Math.cos(a)];
    return [from, mid, [mid[0] + l2 * Math.sin(b), mid[1] - l2 * Math.cos(b)]];
  };
  const leg = (p: number) => {
    const thigh = open * 0.8 * Math.sin(p);
    // The knee folds most while the leg swings forward.
    return limb(hip, thigh, thigh - open * (0.3 + 1.3 * Math.max(0, Math.cos(p))), 0.25, 0.25);
  };
  const arm = (p: number) => {
    const upper = -open * 0.9 * Math.sin(p);
    return limb(neck, upper, upper + 0.4 + open * 1.1, 0.16, 0.15);
  };
  return { hip, neck, head, legs: [leg(phase), leg(phase + Math.PI)], arms: [arm(phase), arm(phase + Math.PI)] };
}

export function drawFigure(ctx: CanvasRenderingContext2D, footX: number, footY: number, height: number, ahead: number, distanceM: number, color: string) {
  const pose = figurePose(distanceM);
  const at = ([x, y]: Pt): Pt => [footX + ahead * x * height, footY - y * height];
  const line = (points: Pt[], width: number) => {
    ctx.beginPath();
    points.forEach((p, i) => ctx[i ? 'lineTo' : 'moveTo'](...at(p)));
    ctx.lineWidth = Math.max(1.5, width * height);
    ctx.stroke();
  };
  ctx.save();
  ctx.globalAlpha *= 0.75;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  for (const limb of [...pose.arms, ...pose.legs]) line(limb, 0.055);
  line([pose.hip, pose.neck], 0.13);
  ctx.beginPath();
  ctx.arc(...at(pose.head), Math.max(2, 0.068 * height), 0, 2 * Math.PI);
  ctx.fill();
  ctx.restore();
}
