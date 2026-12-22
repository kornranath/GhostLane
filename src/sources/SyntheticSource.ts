// Deterministic demo renderer (brief §10). Frames are drawn from a virtual clock onto a canvas: fully
// seekable, frame-exact, with ground truth. Not recorded with MediaRecorder.

import type { VideoFingerprint } from '../types';
import { frameIndexAtTime } from '../engine/timing';
import type { FrameSource } from './FrameSource';
import { SyntheticScene, demoFingerprint, makeSyntheticConfig, type SyntheticFps, type SyntheticVariantId } from './syntheticScene';
import { renderSyntheticFrame } from './syntheticRender';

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

  private render(frame: number) {
    renderSyntheticFrame(this.ctx, this.scene, frame);
  }
}
