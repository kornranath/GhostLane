// Playback of a real file (VideoFileSource) with a stand-in for the browser's <video>: Node has none.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VideoFileSource } from '../../src/sources/VideoFileSource';

const FPS = 25;

describe('playing a file', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports the frame whose picture is on screen, also when the picture was taken late', () => {
    const video = { paused: false, ended: false, readyState: 4, style: {}, showing: 0 };
    let refresh: ((t: number) => void) | null = null;
    vi.stubGlobal('document', { createElement: () => video });
    vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => ((refresh = cb), 1));
    // The browser hands out the picture the element shows at this moment, with that picture's own time.
    vi.stubGlobal('VideoFrame', class {
      timestamp = (video.showing / FPS) * 1e6;
      close() {}
    });
    const s = new (VideoFileSource as unknown as { new (f: File): VideoFileSource })(new File([], 'x.mp4'));
    s.pts = Array.from({ length: 50 }, (_, i) => i / FPS);
    const announce = (frame: number, now: number) =>
      (s as unknown as { queueFrame(now: number, m: object): void }).queueFrame(now, { mediaTime: frame / FPS, presentedFrames: frame, expectedDisplayTime: now });
    const heard: number[] = [];
    s.onFrame((f) => heard.push(f));
    video.showing = 10;
    announce(10, 0);
    refresh!(0);
    video.showing = 12; // the page was busy: 11 is announced, but the element has moved on
    announce(11, 40);
    refresh!(40);
    const shot = s.grab()!;
    expect(shot.frame).toBe(12);
    expect(s.currentFrame()).toBe(shot.frame); // a mark set now is stored for the picture the coach sees
    expect(heard).toEqual([10, 12]);
  });

  it('does not jump back for a frame when the real frame rate of the clip becomes known', () => {
    const video = { paused: false, ended: false, readyState: 4, playbackRate: 1, style: {}, showing: 0 };
    let refresh: ((t: number) => void) | null = null;
    vi.stubGlobal('document', { createElement: () => video });
    vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => ((refresh = cb), 1));
    vi.stubGlobal('VideoFrame', class {
      timestamp = (video.showing / 60) * 1e6;
      close() {}
    });
    const s = new (VideoFileSource as unknown as { new (f: File): VideoFileSource })(new File([], 'x.webm'));
    s.timingMode = 'observed'; // frame times unknown: assumed 30 fps, really 60
    s.durationS = 5;
    s.pts = Array.from({ length: 150 }, (_, i) => i / 30);
    s.fileFps = 30;
    const times: number[] = [];
    s.onFrame((f) => times.push(s.frameTime(f)));
    for (let i = 0; i < 30; i++) {
      video.showing = i;
      (s as unknown as { queueFrame(now: number, m: object): void }).queueFrame(i * 16, { mediaTime: i / 60, presentedFrames: i, expectedDisplayTime: i * 16 });
      refresh!(i * 16);
      expect(s.grab()!.frame).toBe(s.currentFrame());
    }
    expect(s.fileFps).toBeCloseTo(60, 0);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
  });
});
