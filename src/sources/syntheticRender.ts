// Deterministic demo frame renderer. Takes any Canvas 2D context (browser canvas, or @napi-rs/canvas in
// tests), so the pan estimator is tested on the same real pixels the demo shows.

import { CROWD, CrowdPainter, STAND_COLOR, crowdTone, hash2, standW } from './syntheticCrowd';
import { LANE_WIDTH_M, type ProjectedPoint, type SyntheticScene } from './syntheticScene';

const BONES: [string, string][] = [
  ['hip', 'shoulder'],
  ['shoulder', 'neck'],
  ['hip', 'kneeL'],
  ['kneeL', 'ankleL'],
  ['ankleL', 'toeL'],
  ['hip', 'kneeR'],
  ['kneeR', 'ankleR'],
  ['ankleR', 'toeR'],
  ['shoulder', 'elbowL'],
  ['elbowL', 'handL'],
  ['shoulder', 'elbowR'],
  ['elbowR', 'handR'],
];

type Ctx = CanvasRenderingContext2D;
type Pt = { x: number; y: number };
type CrowdFill = (tv: number, sa: number, sb: number) => void;

const timeOf = (sc: SyntheticScene, frame: number) => sc.pts[Math.max(0, Math.min(sc.pts.length - 1, frame))];

/** The reference picture: every block of the scene drawn as its own path. Tests and demo tracking measure this one. */
export function renderSyntheticFrame(ctx: Ctx, sc: SyntheticScene, frame: number): void {
  const tv = timeOf(sc, frame);
  drawBackground(ctx, sc, tv);
  drawRunners(ctx, sc, tv);
}

/**
 * The same picture, fast enough to play. A still camera's background is painted once and copied; for a panning camera the
 * crowd is drawn by CrowdPainter (edges of the blocks differ slightly, see tests/engine/syntheticPlayback.test.ts).
 * What a frame looks like never depends on the frames painted before it.
 */
export class SyntheticPainter {
  private readonly still: Ctx | null = null;
  private readonly crowd: CrowdPainter | null = null;

  /** @param newLayer  makes an empty canvas of the scene's size (kept for the life of the painter) */
  constructor(
    private readonly sc: SyntheticScene,
    newLayer: () => Ctx,
  ) {
    if (sc.cameraStill) {
      this.still = newLayer();
      drawBackground(this.still, sc, 0);
    } else this.crowd = new CrowdPainter(sc, newLayer());
  }

  /** `ctx` must be untransformed and of the scene's size. */
  paint(ctx: Ctx, frame: number): void {
    const { sc, still, crowd } = this;
    const tv = timeOf(sc, frame);
    if (still) ctx.drawImage(still.canvas, 0, 0);
    else drawBackground(ctx, sc, tv, (t, sa, sb) => crowd!.paint(ctx, t, sa, sb));
    drawRunners(ctx, sc, tv);
  }
}

function drawBackground(ctx: Ctx, sc: SyntheticScene, tv: number, crowd?: CrowdFill): void {
  const c = sc.cfg;
  const W = c.width;
  const H = c.height;
  const P = sc.projector(tv);
  /** Nothing of it can reach the picture (a few pixels allowed for smoothed edges and line width). */
  const outside = (a: Pt, b: Pt, c: Pt, d: Pt) =>
    (a.x < -8 && b.x < -8 && c.x < -8 && d.x < -8) ||
    (a.x > W + 8 && b.x > W + 8 && c.x > W + 8 && d.x > W + 8) ||
    (a.y < -8 && b.y < -8 && c.y < -8 && d.y < -8) ||
    (a.y > H + 8 && b.y > H + 8 && c.y > H + 8 && d.y > H + 8);
  /** Add a four-sided patch to the current path, unless it is behind the camera or outside. */
  const patch = (a: ProjectedPoint, b: ProjectedPoint, c: ProjectedPoint, d: ProjectedPoint): boolean => {
    if (a.z < 0.3 || b.z < 0.3 || c.z < 0.3 || d.z < 0.3 || outside(a, b, c, d)) return false;
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(c.x, c.y);
    ctx.lineTo(d.x, d.y);
    ctx.closePath();
    return true;
  };

  // Visible along-track range at the lane, with margin.
  const { theta } = sc.headingAt(tv);
  const half = Math.atan(W / 2 / c.f) + 0.25;
  const sAt = (phi: number, w: number) => c.s0 + c.dir * w * Math.tan(Math.max(-1.5, Math.min(1.5, phi)));
  const range = (w: number) => {
    const a = sAt(theta - half, w);
    const b = sAt(theta + half, w);
    return [Math.min(a, b), Math.max(a, b)] as const;
  };

  // Sky
  const sky = ctx.createLinearGradient(0, 0, 0, H * 0.5);
  sky.addColorStop(0, '#9fc2e6');
  sky.addColorStop(1, '#dce9f5');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // Ground quads are drawn in 4 m strips so a strip behind the camera does not hide the rest.
  const quad = (s1: number, s2: number, w1: number, w2: number, fill: string) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    for (let a = s1; a < s2; a += 4) {
      const b = Math.min(s2, a + 4.05);
      patch(P(a, w1, 0), P(b, w1, 0), P(b, w2, 0), P(a, w2, 0));
    }
    ctx.fill();
  };
  const vquad = (s1: number, s2: number, w: number, z1: number, z2: number, fill: string) => {
    ctx.beginPath();
    if (!patch(P(s1, w, z1), P(s2, w, z1), P(s2, w, z2), P(s1, w, z2))) return;
    ctx.fillStyle = fill;
    ctx.fill();
  };

  // Grandstand (far), with deterministic crowd texture.
  const wStand = standW(sc);
  const [sa, sb] = range(wStand);
  vquad(sa - 5, sb + 5, wStand, 0, 14, STAND_COLOR);
  if (crowd) crowd(tv, sa, sb);
  else {
    const { colM, blockW, z0, rowM, blockH } = CROWD;
    for (let i = Math.floor(sa / colM); i <= Math.ceil(sb / colM); i++) {
      for (let r = 0; r < CROWD.rows; r++) vquad(i * colM, i * colM + colM * blockW, wStand, z0 + r * rowM, z0 + r * rowM + rowM * blockH, crowdTone(i, r));
    }
  }
  // Roof band and floodlight pylons.
  vquad(sa - 5, sb + 5, wStand, 14, 15.5, '#2a2f3a');
  for (let i = Math.floor(sa / 25); i <= Math.ceil(sb / 25); i++) vquad(i * 25, i * 25 + 0.8, wStand - 1, 0, 24, '#3a404c');

  // Back straight grass, fence with advertising boards and posts.
  const wFence = c.L + 9;
  const [fa, fb] = range(wFence);
  quad(fa - 10, fb + 10, c.L + 5.5, wStand, '#4f8a3c');
  for (let i = Math.floor(fa / 4); i <= Math.ceil(fb / 4); i++) {
    const hsh = hash2(i, 99);
    const board = hsh < 0.25 ? '#1f4fa8' : hsh < 0.5 ? '#d8432f' : hsh < 0.75 ? '#f2f2f2' : '#1c1c1c';
    vquad(i * 4, i * 4 + 3.9, wFence, 0, 1.0, board);
    const stripe = board === '#f2f2f2' ? '#1f4fa8' : '#f2f2f2';
    for (let k = 0; k < 3; k++) {
      const x0 = i * 4 + 0.4 + hash2(i, k) * 2.2;
      vquad(x0, x0 + 0.35 + hash2(k, i) * 0.6, wFence, 0.35, 0.65, stripe);
    }
  }
  for (let i = Math.floor(fa / 2.5); i <= Math.ceil(fb / 2.5); i++) vquad(i * 2.5, i * 2.5 + 0.08, wFence - 0.01, 0, 1.6, '#cfd3d8');

  // Track surface and lane lines.
  const [ta, tb] = range(c.L);
  const tw1 = c.L - 2.5 * LANE_WIDTH_M - 0.3;
  const tw2 = c.L + 4.5 * LANE_WIDTH_M + 0.3;
  quad(ta - 30, tb + 30, 1.0, tw1, '#5d9447');
  quad(ta - 30, tb + 30, tw1, tw2, '#b8553c');
  const line = (s1: number, w1: number, s2: number, w2: number, width: number, color: string) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round'; // the runners leave it like this: set here too, or the first frame painted looks different
    ctx.beginPath();
    const n = Math.max(1, Math.ceil(Math.abs(s2 - s1) / 4));
    for (let i = 0; i < n; i++) {
      const u0 = i / n;
      const u1 = (i + 1) / n;
      const a = P(s1 + (s2 - s1) * u0, w1 + (w2 - w1) * u0, 0);
      const b = P(s1 + (s2 - s1) * u1, w1 + (w2 - w1) * u1, 0);
      if (a.z < 0.3 || b.z < 0.3 || outside(a, b, a, b)) continue;
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
  };
  for (let k = -2; k <= 5; k++) {
    const w = c.L - LANE_WIDTH_M / 2 + k * LANE_WIDTH_M;
    line(ta - 30, w, tb + 30, w, 2, 'rgba(255,255,255,0.85)');
  }
  // Start, marks, finish across all lanes.
  const across = (s: number, color: string, width: number) => line(s, tw1 + 0.3, s, tw2 - 0.3, width, color);
  across(0, '#ffffff', 4);
  for (const m of c.marksM) across(m, '#ffe14d', 3);
  across(c.distanceM, '#ffffff', 4);
  // Distance boards on the infield side every 10 m.
  ctx.font = 'bold 14px system-ui, sans-serif';
  ctx.textAlign = 'center';
  for (let d = 0; d <= c.distanceM; d += 10) {
    const p = P(d, tw2 + 0.6, 0.55);
    if (p.z < 0.5 || p.x < -40 || p.x > W + 40) continue;
    const sz = Math.max(10, Math.min(28, (c.f * 0.5) / p.z));
    ctx.fillStyle = '#10141c';
    ctx.fillRect(p.x - sz * 0.9, p.y - sz * 0.55, sz * 1.8, sz * 1.1);
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold ${Math.round(sz * 0.6)}px system-ui, sans-serif`;
    ctx.fillText(String(d), p.x, p.y + sz * 0.22);
  }
}

function drawRunners(ctx: Ctx, sc: SyntheticScene, tv: number): void {
  const c = sc.cfg;
  const W = c.width;
  const P = sc.projector(tv);
  ctx.textAlign = 'center';
  // Far lane first.
  const specs = [...c.runners].sort((a, b) => b.laneOffsetM - a.laneOffsetM);
  for (const spec of specs) {
    const pose = sc.pose(spec, tv);
    const J = (n: string) => {
      const jt = pose.joints[n as keyof typeof pose.joints];
      return P(pose.s + jt.u, pose.laneW, jt.z);
    };
    const hip = J('hip');
    if (hip.z < 0.5 || hip.x < -100 || hip.x > W + 100) continue;
    const scale = c.f / hip.z;
    // Shadow
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    const foot = P(pose.s, pose.laneW, 0);
    ctx.beginPath();
    ctx.ellipse(foot.x, foot.y, 0.35 * scale, 0.06 * scale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineCap = 'round';
    ctx.strokeStyle = spec.color;
    for (const [a, b] of BONES) {
      const pa = J(a);
      const pb = J(b);
      ctx.lineWidth = Math.max(2, (a === 'hip' && b === 'shoulder' ? 0.16 : 0.07) * spec.heightM * scale);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    }
    const head = J('head');
    ctx.fillStyle = spec.color;
    ctx.beginPath();
    ctx.arc(head.x, head.y, Math.max(2, 0.065 * spec.heightM * scale), 0, Math.PI * 2);
    ctx.fill();
    // Bib
    const sh = J('shoulder');
    ctx.fillStyle = '#1c1c1c';
    ctx.font = `bold ${Math.max(8, Math.round(0.09 * scale))}px system-ui, sans-serif`;
    ctx.fillText(spec.key, 0.5 * (sh.x + hip.x), 0.5 * (sh.y + hip.y) + 0.03 * scale);
  }
}
