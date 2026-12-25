// Real video file source. Frame times come from the PTS table (mp4box) when the container can be
// demuxed; otherwise from intervals observed during normal-speed playback, refined per frame with
// requestVideoFrameCallback. Videos stay on the device: played from an object URL, never uploaded.

import type { VideoFingerprint } from '../types';
import { estimatePtsOffset, frameIndexAtTime, nominalFps, seekTimeForFrame } from '../engine/timing';
import { median } from '../engine/numeric';
import { fingerprintFile, type FrameSource, type TimingMode } from './FrameSource';
import { readMp4Timing } from './mp4Pts';

type VideoFrameCallbackMetadata = { mediaTime: number; presentedFrames: number; expectedDisplayTime?: number };
type RVFCVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: VideoFrameCallbackMetadata) => void) => number;
  cancelVideoFrameCallback?: (id: number) => void;
};

/** A picture and the frame it is. */
interface Shot {
  image: CanvasImageSource;
  frame: number;
  close(): void;
}

export class UnsupportedVideoError extends Error {}

export class VideoFileSource implements FrameSource {
  readonly kind = 'video' as const;
  readonly element: RVFCVideo;
  name: string;
  width = 0;
  height = 0;
  pts: number[] = [];
  fileFps = 30;
  durationS = 0;
  fingerprint!: VideoFingerprint;
  timingMode: TimingMode = 'pts-table';
  rotationDeg = 0;
  /** mediaTime reported by the browser ≈ PTS + offset. */
  ptsOffset = 0;
  /** Diagnostic: why demux failed (fallback mode). */
  demuxError: string | null = null;

  private url: string;
  private listeners = new Set<(frame: number) => void>();
  private frame = 0;
  private rvfcId: number | null = null;
  private rafId: number | null = null;
  /** Observed mode: exact media times per frame index we have stopped on or played through. */
  private observed = new Map<number, number>();
  private observedIntervals: number[] = [];
  private lastPresented: { mediaTime: number; presentedFrames: number } | null = null;
  private disposed = false;

  private constructor(private file: File) {
    this.name = file.name;
    this.url = URL.createObjectURL(file);
    const v = document.createElement('video') as RVFCVideo;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.crossOrigin = 'anonymous';
    v.src = this.url;
    this.element = v;
  }

  static async open(file: File, onProgress?: (msg: string) => void): Promise<VideoFileSource> {
    const s = new VideoFileSource(file);
    try {
      await s.init(onProgress);
    } catch (e) {
      s.dispose();
      throw e;
    }
    return s;
  }

  private async init(onProgress?: (msg: string) => void) {
    const v = this.element;
    onProgress?.('Reading video…');
    await new Promise<void>((resolve, reject) => {
      const ok = () => resolve();
      const bad = () =>
        reject(
          new UnsupportedVideoError(
            'This browser cannot decode this video (codec not supported). Re-export it as H.264 MP4 (e.g. "Most compatible" on iPhone, or via the Photos/Files share sheet) and try again.',
          ),
        );
      v.addEventListener('loadeddata', ok, { once: true });
      v.addEventListener('error', bad, { once: true });
    });
    this.width = v.videoWidth;
    this.height = v.videoHeight;
    this.durationS = v.duration;
    if (!(this.width > 0 && this.height > 0)) throw new UnsupportedVideoError('The video has no decodable picture.');

    onProgress?.('Building frame timestamp table…');
    try {
      const info = await readMp4Timing(this.file);
      this.pts = info.pts;
      this.rotationDeg = info.rotationDeg;
      this.timingMode = 'pts-table';
    } catch (e) {
      this.demuxError = e instanceof Error ? e.message : String(e);
      this.timingMode = 'observed';
      this.pts = gridPts(this.durationS, 30);
    }
    this.fileFps = nominalFps(this.pts);
    this.fingerprint = await fingerprintFile(this.file, this.durationS);

    this.startFrameLoop();
    // Offset check: step to frame 1, then back to time 0 so the browser presents frame 0 afresh
    // (re-seeking to the frame already on screen may not fire requestVideoFrameCallback).
    if (this.timingMode === 'pts-table' && this.pts.length > 2) {
      const m1 = await this.presentedMediaTime(seekTimeForFrame(this.pts, 1));
      const m0 = await this.presentedMediaTime(0);
      if (m0 !== null) this.ptsOffset = estimatePtsOffset(this.pts, m1 !== null ? [m0, m1] : [m0], true);
    } else {
      await this.presentedMediaTime(0);
    }
    this.frame = 0;
    this.emit();
  }

  /** Seek to a time and resolve with the mediaTime of the frame the browser presents (rVFC). */
  private presentedMediaTime(t: number): Promise<number | null> {
    const v = this.element;
    return new Promise((resolve) => {
      let done = false;
      const finish = (m: number | null) => {
        if (!done) {
          done = true;
          resolve(m);
        }
      };
      if (v.requestVideoFrameCallback) {
        v.requestVideoFrameCallback((_n, meta) => finish(meta.mediaTime));
        setTimeout(() => finish(null), 800);
      } else {
        v.addEventListener('seeked', () => finish(null), { once: true });
        setTimeout(() => finish(null), 800);
      }
      v.currentTime = Math.max(0, t);
    });
  }

  private startFrameLoop() {
    const v = this.element;
    if (v.requestVideoFrameCallback) {
      const tick = (now: number, meta: VideoFrameCallbackMetadata) => {
        if (this.disposed) return;
        this.rvfcId = v.requestVideoFrameCallback!(tick);
        if (this.isPlaying()) return this.queueFrame(now, meta);
        this.dropQueue();
        this.onPresented(meta.mediaTime, meta.presentedFrames);
      };
      this.rvfcId = v.requestVideoFrameCallback(tick);
      v.addEventListener('pause', () => this.flushQueue());
      v.addEventListener('ended', () => this.flushQueue());
      // After a seek the frame is announced before its picture can be read (readyState is still 1): say it again then.
      v.addEventListener('seeked', () => {
        if (!this.disposed) this.emit();
      });
    } else {
      const loop = () => {
        if (this.disposed) return;
        if (!v.paused) this.onPresented(v.currentTime, -1);
        this.rafId = requestAnimationFrame(loop);
      };
      this.rafId = requestAnimationFrame(loop);
      v.addEventListener('seeked', () => this.onPresented(v.currentTime, -1));
    }
  }

  /**
   * Frames are announced now one screen refresh before they are due, now exactly when they are due, at random. Drawing
   * each one as it is announced makes it stay a refresh too long or too short (measured, 30 fps clip on a 120 Hz
   * screen: 3, 4 or 5 refreshes, where the bare <video> has 4 every time), and the picture and the ghost on it judder.
   * So the picture is taken when it is announced and shown on the refresh it is due.
   */
  private queue: { due: number; mediaTime: number; presentedFrames: number; shot: Shot | null }[] = [];
  private queueRaf: number | null = null;
  /** The queued picture that is on screen now. */
  private showing: Shot | null = null;

  private queueFrame(now: number, meta: VideoFrameCallbackMetadata) {
    const wait = (meta.expectedDisplayTime ?? now) - now;
    this.queue.push({
      due: wait > 0 && wait < 100 ? now + wait : now,
      mediaTime: meta.mediaTime,
      presentedFrames: meta.presentedFrames,
      shot: this.takePicture(this.frameAt(meta.mediaTime)),
    });
    if (this.queueRaf !== null) return;
    const show = (t: number) => {
      this.queueRaf = null;
      if (this.disposed) return;
      this.showDue(t + 2);
      if (this.queue.length) this.queueRaf = requestAnimationFrame(show);
    };
    this.queueRaf = requestAnimationFrame(show); // runs within this same refresh
  }

  /** Show the newest queued frame that is due by time t. */
  private showDue(t: number) {
    let next: (typeof this.queue)[number] | undefined;
    while (this.queue.length && this.queue[0].due <= t) {
      next?.shot?.close();
      next = this.queue.shift();
    }
    if (!next) return;
    this.showing?.close();
    this.showing = next.shot;
    // A busy page takes the picture late, and it may then be the frame after the one announced: marks go by the picture.
    this.onPresented(next.mediaTime, next.presentedFrames, next.shot?.frame);
  }

  private flushQueue() {
    this.showDue(Infinity);
  }

  private dropQueue() {
    for (const q of this.queue) q.shot?.close();
    this.queue = [];
    this.showing?.close();
    this.showing = null;
  }

  private frameAt(mediaTime: number): number {
    return this.timingMode === 'observed' ? frameIndexAtTime(this.pts, mediaTime + 0.25 / this.fileFps) : frameIndexAtTime(this.pts, mediaTime - this.ptsOffset + 1e-6);
  }

  /** @param shown  the frame of the picture on screen, where it is known to be another one than announced */
  private onPresented(mediaTime: number, presentedFrames: number, shown?: number) {
    if (this.timingMode === 'observed') {
      // Learn frame intervals from consecutive presented frames during normal-speed playback only.
      const lp = this.lastPresented;
      if (lp && presentedFrames === lp.presentedFrames + 1 && !this.element.paused && this.element.playbackRate === 1) {
        const d = mediaTime - lp.mediaTime;
        if (d > 0.002 && d < 0.2) {
          this.observedIntervals.push(d);
          if (this.observedIntervals.length % 15 === 0) {
            const fps = 1 / median(this.observedIntervals);
            if (Math.abs(fps - this.fileFps) > 0.5) {
              this.fileFps = fps;
              this.pts = gridPts(this.durationS, fps);
              this.observed.clear();
              // Pictures taken before now carry their number on the old grid.
              shown = undefined;
              if (this.showing) this.showing.frame = this.frameAt(mediaTime);
              for (const q of this.queue) if (q.shot) q.shot.frame = this.frameAt(q.mediaTime);
            }
          }
        }
      }
      this.lastPresented = { mediaTime, presentedFrames };
      const n = this.frameAt(mediaTime);
      this.observed.set(n, mediaTime);
      this.frame = shown ?? n;
    } else {
      this.frame = shown ?? this.frameAt(mediaTime);
    }
    this.emit();
  }

  private emit() {
    for (const l of this.listeners) l(this.frame);
  }

  frameCount() {
    return this.pts.length;
  }
  currentFrame() {
    return this.frame;
  }
  frameTime(n: number) {
    const i = Math.max(0, Math.min(this.pts.length - 1, n));
    if (this.timingMode === 'observed') return this.observed.get(i) ?? this.pts[i];
    return this.pts[i];
  }

  async seekToFrame(n: number) {
    const i = Math.max(0, Math.min(this.pts.length - 1, Math.round(n)));
    this.element.pause();
    this.dropQueue();
    const target = seekTimeForFrame(this.pts, i) + this.ptsOffset;
    const m = await this.presentedMediaTime(target);
    if (this.timingMode === 'observed' && m !== null) this.observed.set(i, m);
    if (this.timingMode === 'pts-table' && m !== null && frameIndexAtTime(this.pts, m - this.ptsOffset + 0.002) !== i) this.notShown.add(i);
    this.frame = i;
    this.emit();
  }

  private readonly notShown = new Set<number>();
  cannotShow(n: number): boolean {
    return this.notShown.has(n);
  }

  play(rate: number) {
    this.dropQueue();
    this.element.playbackRate = rate;
    this.element.play().catch(() => undefined); // a seek or pause right after it takes it back; the events tell the app
  }
  pause() {
    this.element.pause();
    this.flushQueue();
  }
  isPlaying() {
    return !this.element.paused && !this.element.ended;
  }
  setRate(rate: number) {
    this.element.playbackRate = rate;
  }
  /** While playing: the picture whose turn it is. Stopped: what the element shows now. */
  grab(): Shot | null {
    if (this.showing && this.isPlaying()) return { ...this.showing, close: () => undefined };
    return this.takePicture(this.frame);
  }

  /** Two canvases for browsers whose pictures do not carry a usable timestamp: one on screen, one waiting. */
  private spare: HTMLCanvasElement[] = [];

  /**
   * The element's picture right now. It knows its own timestamp (WebCodecs); without that it is taken to be frame n,
   * which holds when a frame has just been announced, and when the clip stands still.
   */
  private takePicture(n: number): Shot | null {
    if (this.element.readyState < 2) return null;
    const dated = this.datedPicture();
    if (dated) return dated;
    if (!this.isPlaying()) return { image: this.element, frame: n, close: () => undefined };
    // The element moves on to the next frame by itself, so keep a copy.
    const canvas = this.spare.pop() ?? document.createElement('canvas');
    if (canvas.width !== this.width || canvas.height !== this.height) {
      canvas.width = this.width;
      canvas.height = this.height;
    }
    canvas.getContext('2d')!.drawImage(this.element, 0, 0, this.width, this.height);
    return { image: canvas, frame: n, close: () => void this.spare.push(canvas) };
  }

  private datedPicture(): Shot | null {
    if (typeof VideoFrame === 'undefined') return null;
    let image: VideoFrame;
    try {
      image = new VideoFrame(this.element);
    } catch {
      return null; // Some browsers refuse some codecs here; the element can still be drawn.
    }
    const t = image.timestamp / 1e6 - this.ptsOffset;
    const frame = frameIndexAtTime(this.pts, t + (this.timingMode === 'observed' ? 0.25 / this.fileFps : 0.001));
    // A time that belongs to no frame is the playback clock, not the picture's own timestamp.
    if (this.timingMode === 'pts-table' && Math.abs(this.pts[frame] - t) > 0.002) {
      image.close();
      return null;
    }
    return { image, frame, close: () => image.close() };
  }
  onFrame(cb: (frame: number) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  draw(ctx: CanvasRenderingContext2D, w: number, h: number) {
    ctx.drawImage(this.element, 0, 0, w, h);
  }
  dispose() {
    this.disposed = true;
    if (this.rvfcId !== null) this.element.cancelVideoFrameCallback?.(this.rvfcId);
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    if (this.queueRaf !== null) cancelAnimationFrame(this.queueRaf);
    this.dropQueue();
    this.element.pause();
    this.element.removeAttribute('src');
    this.element.load();
    URL.revokeObjectURL(this.url);
    this.listeners.clear();
  }
}

function gridPts(durationS: number, fps: number): number[] {
  const n = Math.max(1, Math.floor(durationS * fps));
  return Array.from({ length: n }, (_, i) => i / fps);
}
