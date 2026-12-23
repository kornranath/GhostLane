// Shared interface for anything that presents frames: real video files and the synthetic demo.

import type { VideoFingerprint } from '../types';

export type TimingMode =
  /** Per-frame PTS table from the container's sample tables (exact). */
  | 'pts-table'
  /** Demux failed: frame grid from intervals observed during normal-speed playback; exact times read
   *  with requestVideoFrameCallback at each frame we stop on. */
  | 'observed'
  /** Synthetic demo: exact by construction. */
  | 'synthetic';

export interface FrameSource {
  readonly kind: 'video' | 'synthetic';
  readonly name: string;
  /** Displayed frame size in pixels (after rotation metadata). */
  readonly width: number;
  readonly height: number;
  /** Presentation timestamps in video seconds, ascending. */
  readonly pts: readonly number[];
  readonly fileFps: number;
  readonly durationS: number;
  readonly fingerprint: VideoFingerprint;
  readonly timingMode: TimingMode;
  /** Rotation from the container (degrees). Already applied by the browser's display. */
  readonly rotationDeg: number;
  /** The element to display (video or canvas). */
  readonly element: HTMLVideoElement | HTMLCanvasElement;

  frameCount(): number;
  currentFrame(): number;
  /** Exact video time of frame n (observed mode may refine this after visiting the frame). */
  frameTime(n: number): number;
  seekToFrame(n: number): Promise<void>;
  /** True once a visit to frame n has shown that the browser displays a neighbouring frame instead (Chrome does
   *  this for the last frame of each fragment of a fragmented MP4). */
  cannotShow?(n: number): boolean;
  play(rate: number): void;
  pause(): void;
  isPlaying(): boolean;
  setRate(rate: number): void;
  /** Called on every presented frame (requestVideoFrameCallback, rAF fallback) and after seeks. */
  onFrame(cb: (frame: number) => void): () => void;
  /**
   * The picture on screen together with the frame it really is. A <video> and a canvas on top of it are not
   * updated in step: drawing this picture and the overlay in one go is the only way to keep a ghost glued to the
   * track while the camera pans. Null when the element itself is a canvas that is already in step.
   */
  grab?(): { image: CanvasImageSource; frame: number; close(): void } | null;
  /** Draw the current frame into a 2D context at the given size. */
  draw(ctx: CanvasRenderingContext2D, w: number, h: number): void;
  dispose(): void;
}

/** SHA-256 hex of a byte range (crypto.subtle; available on localhost and HTTPS). */
export async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const d = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Insecure-context fallback (FNV-1a 32-bit); only used for cache keys.
  let h = 0x811c9dc5;
  const u = new Uint8Array(buf);
  for (let i = 0; i < u.length; i++) {
    h ^= u[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

export async function fingerprintFile(file: File, durationS: number): Promise<VideoFingerprint> {
  const head = await file.slice(0, 1024 * 1024).arrayBuffer();
  const headHash = await sha256Hex(head);
  const durationMs = Math.round(durationS * 1000);
  return {
    id: `${file.name}|${file.size}|${durationMs}|${headHash.slice(0, 16)}`,
    name: file.name,
    size: file.size,
    durationS,
    headHash,
  };
}
