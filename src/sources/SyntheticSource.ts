// Deterministic demo renderer (brief §10). Frames are drawn from a virtual clock onto a canvas: fully
// seekable, frame-exact, with ground truth. Not recorded with MediaRecorder.

import type { VideoFingerprint } from '../types';
import { frameIndexAtTime } from '../engine/timing';
import type { FrameSource } from './FrameSource';
import { LANE_WIDTH_M, SyntheticScene, demoFingerprint, makeSyntheticConfig, type SyntheticFps, type SyntheticVariantId } from './syntheticScene';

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

function hash2(i: number, j: number): number {
  let h = (i * 374761393 + j * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export class SyntheticSource implements FrameSource {
  readonly kind = 'synthetic' as const;
  readonly element: HTMLCanvasElement;
  readonly scene: SyntheticScene;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly pts: number[];
  readonly fileFps: number;
  readonly durationS: number;
  readonly fingerprint: VideoFingerprint;
  readonly timingMode = 'synthetic' as const;
  readonly rotationDeg = 0;

  private ctx: CanvasRenderingContext2D;
  private frame = 0;
  private playing = false;
  private rate = 1;
  private videoTime = 0;
  private lastTick = 0;
  private raf: number | null = null;
  private listeners = new Set<(f: number) => void>();

  constructor(readonly variant: SyntheticVariantId, fps: SyntheticFps) {
    this.scene = new SyntheticScene(makeSyntheticConfig(variant, fps));
    const c = this.scene.cfg;
    this.width = c.width;
    this.height = c.height;
    this.pts = this.scene.pts;
    this.fileFps = fps;
    this.durationS = this.scene.durationS;
    this.name = `Demo · ${variant === 'tripod60' ? 'Tripod 60 m' : 'Panning 100 m'} · ${fps} fps`;
    this.fingerprint = {
      id: demoFingerprint(variant, fps),
      name: this.name,
      size: 0,
      durationS: this.durationS,
      headHash: `demo-${variant}-${fps}`,
    };
    this.element = document.createElement('canvas');
    this.element.width = c.width;
    this.element.height = c.height;
    this.ctx = this.element.getContext('2d')!;
    this.render(0);
  }

  frameCount() {
    return this.pts.length;
  }
  currentFrame() {
    return this.frame;
  }
  frameTime(n: number) {
    return this.pts[Math.max(0, Math.min(this.pts.length - 1, n))];
  }
  async seekToFrame(n: number) {
    this.pause();
    this.frame = Math.max(0, Math.min(this.pts.length - 1, Math.round(n)));
    this.videoTime = this.pts[this.frame];
    this.render(this.frame);
    this.emit();
  }
  play(rate: number) {
    this.rate = rate;
    if (this.frame >= this.pts.length - 1) {
      this.frame = 0;
      this.videoTime = 0;
    }
    this.playing = true;
    this.lastTick = performance.now();
    const tick = (now: number) => {
      if (!this.playing) return;
      this.videoTime += ((now - this.lastTick) / 1000) * this.rate;
      this.lastTick = now;
      const f = frameIndexAtTime(this.pts, this.videoTime);
      if (f !== this.frame) {
        this.frame = f;
        this.render(f);
        this.emit();
      }
      if (this.videoTime >= this.pts[this.pts.length - 1]) {
        this.playing = false;
        this.emit();
        return;
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }
  pause() {
    this.playing = false;
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
  }
  isPlaying() {
    return this.playing;
  }
  setRate(rate: number) {
    this.rate = rate;
  }
  onFrame(cb: (f: number) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    ctx.drawImage(this.element, 0, 0, w, h);
  }
  dispose() {
    this.pause();
    this.listeners.clear();
  }
  private emit() {
    for (const l of this.listeners) l(this.frame);
  }

  // ---------------- Rendering ----------------

  private render(frame: number) {
    const sc = this.scene;
    const c = sc.cfg;
    const ctx = this.ctx;
    const tv = this.pts[frame];
    const W = c.width;
    const H = c.height;
    const P = (s: number, w: number, z: number) => sc.project(s, w, z, tv);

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
        const pts = [P(a, w1, 0), P(b, w1, 0), P(b, w2, 0), P(a, w2, 0)];
        if (pts.some((p) => p.z < 0.3)) continue;
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.closePath();
      }
      ctx.fill();
    };
    const vquad = (s1: number, s2: number, w: number, z1: number, z2: number, fill: string) => {
      const pts = [P(s1, w, z1), P(s2, w, z1), P(s2, w, z2), P(s1, w, z2)];
      if (pts.some((p) => p.z < 0.3)) return;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };

    // Grandstand (far), with deterministic crowd texture.
    const wStand = c.L + 42;
    const [sa, sb] = range(wStand);
    vquad(sa - 5, sb + 5, wStand, 0, 14, '#5b6170');
    const col = 0.7;
    const rowH = 0.9;
    for (let i = Math.floor(sa / col); i <= Math.ceil(sb / col); i++) {
      for (let r = 0; r < 14; r++) {
        const hsh = hash2(i, r);
        const tone = hsh < 0.18 ? '#c94b4b' : hsh < 0.33 ? '#e7d36b' : hsh < 0.5 ? '#3d6fb6' : hsh < 0.62 ? '#f0f0f0' : hsh < 0.8 ? '#2b2f38' : '#8a7a68';
        vquad(i * col, i * col + col * 0.75, wStand, 1 + r * rowH, 1 + r * rowH + rowH * 0.7, tone);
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
      ctx.beginPath();
      const n = Math.max(1, Math.ceil(Math.abs(s2 - s1) / 4));
      for (let i = 0; i < n; i++) {
        const u0 = i / n;
        const u1 = (i + 1) / n;
        const a = P(s1 + (s2 - s1) * u0, w1 + (w2 - w1) * u0, 0);
        const b = P(s1 + (s2 - s1) * u1, w1 + (w2 - w1) * u1, 0);
        if (a.z < 0.3 || b.z < 0.3) continue;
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

    // Runners (far lane first).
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
}
