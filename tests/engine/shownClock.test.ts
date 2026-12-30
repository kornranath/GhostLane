import { describe, expect, it } from 'vitest';
import { shownClock } from '../../src/engine/sampling';
import { laneOnGround, tappedLanes } from '../../src/engine/measure';
import { laneMarkAt } from '../../src/render/groundGhost';
import { steadyTrack } from '../../src/engine/steadyTrack';
import type { TrackPoint } from '../../src/engine/tracker';

/** 25 pictures a second stored as 30 frames: every sixth repeats the one before. */
const N = 150;
const pts = Array.from({ length: N }, (_, i) => i / 30);
const frames = pts.map((_, i) => i);
const repeated = new Set(frames.filter((f) => f % 6 === 3));
/** Pictures shown so far, 1/25 s apart. */
const takenAt = (f: number) => (f - Math.floor((f + 3) / 6)) / 25;

describe('clock of footage with repeated frames', () => {
  const clock = shownClock(frames, pts, repeated);

  it('pauses with the picture and runs evenly from picture to picture', () => {
    for (let f = 20; f < 130; f++) {
      const step = clock.time(f + 1) - clock.time(f);
      if (repeated.has(f + 1)) {
        expect(step).toBe(0);
        expect(clock.pictureOf(f + 1)).toBe(f);
      } else if (!repeated.has(f)) expect(step, `#${f}`).toBeCloseTo(1 / 25, 3);
      expect(Math.abs(clock.time(f) - pts[f])).toBeLessThan(0.03);
    }
  });

  it('leaves footage without a pattern of repeats alone', () => {
    const plain = shownClock(frames, pts, new Set());
    // A camera that stands still before the race repeats pictures as well.
    const still = shownClock(frames, pts, new Set([3, 4, 5, 6, 7, 8]));
    for (const f of [0, 5, 50, 149]) {
      expect(plain.time(f)).toBe(pts[f]);
      expect(still.time(f)).toBe(pts[f]);
    }
  });

  it('keeps the mark on the runner: a fast runner in such footage is followed without a jerk', () => {
    const X = (t: number) => 100 + 300 * t;
    const points: TrackPoint[] = frames.filter((f) => !repeated.has(f)).map((f) => {
      const x = X(takenAt(f));
      return { frame: f, t: pts[f], tc: clock.time(f), box: { x: x - 30, y: 100, w: 60, h: 150 }, torso: { x, y: 160 }, footY: 250, source: 'detect', cost: 0 };
    });
    const s = steadyTrack({ points, edits: { manual: [], deleted: [] }, frameTime: (f) => pts[f], takenAt: clock.time, poses: [], k1: 0, width: 1280, height: 720, slowMo: 1 })!;
    for (let f = 20; f < 130; f++) expect(Math.abs(s.at(pts[f], clock.time(f))!.torso.x - X(takenAt(f)))).toBeLessThan(1);
  });
});

describe('the lane the ghost runs in', () => {
  /** Straight down onto the track, 100 px per metre. */
  const camera = {
    project: (s: number, y: number, z: number) => ({ x: 100 * s, y: 1000 - 100 * y - 100 * z }),
    groundAt: (x: number, y: number) => ({ s: x / 100, y: (1000 - y) / 100 }),
  };
  const line = (role: 'start' | 'finish', distanceM: number, from: number, to: number, frame: number) => ({ role, distanceM, near: { x: 100 * distanceM, y: 1000 - 100 * from }, far: { x: 100 * distanceM + 1, y: 1000 - 100 * to }, farPlaced: true, frame });
  const time = (f: number | undefined) => (f ?? 0) / 30;

  it('is read from lines tapped across one lane, whichever it is', () => {
    const own = tappedLanes([line('start', 0, -0.3, 0.92, 0)], camera, time);
    expect(own[0].middleM).toBeCloseTo(0.31, 2);
    const next = tappedLanes([line('finish', 10, 0.92, 2.14, 300)], camera, time);
    expect(next[0].middleM).toBeCloseTo(0.31, 2);
    // Longer lines, or taps that contradict each other, say nothing about lanes.
    expect(tappedLanes([line('start', 0, -3, 4, 0)], camera, time)).toEqual([]);
    expect(tappedLanes([line('start', 0, -0.3, 0.92, 0), line('finish', 10, -0.9, 0.3, 300)], camera, time)).toEqual([]);
  });

  it('is exactly one lane wide, on the paint, and moves without a jump', () => {
    const lane = laneOnGround({ widthM: 1.2, seen: Array.from({ length: 30 }, (_, i) => ({ t: i / 3, middleM: 0.05 })) }, tappedLanes([line('start', 0, -0.3, 0.92, 30)], camera, time), 1)!;
    const at = (t: number) => laneMarkAt({ ...camera, lane }, 5, t)!;
    expect(at(1).near.y - at(1).far.y).toBeCloseTo(122, 0);
    expect((at(1).near.y + at(1).far.y) / 2).toBeCloseTo(at(1).base.y, 6);
    expect(at(1).base.y).toBeCloseTo(1000 - 31, 0);
    expect(at(6).base.y).toBeCloseTo(1000 - 5, 0);
    for (let t = 0; t < 9; t += 1 / 30) expect(Math.abs(at(t + 1 / 30).base.y - at(t).base.y)).toBeLessThan(2.5);
    expect(laneOnGround(null, [], 1)).toBeNull();
  });

  it('stands still while a picture is repeated, also while the tapped lane fades into the painted one', () => {
    const clock = shownClock(frames, pts, repeated);
    const lane = laneOnGround({ widthM: 1.2, seen: Array.from({ length: 30 }, (_, i) => ({ t: i / 3, middleM: 0.05 })) }, tappedLanes([line('start', 0, -0.3, 0.92, 30)], camera, time), 1, (t) => clock.time(Math.round(t * 30)))!;
    let slid = 0;
    for (let f = 31; f < 100; f++) {
      const step = Math.abs(lane.middleAt(pts[f]) - lane.middleAt(pts[f - 1]));
      if (repeated.has(f)) expect(step, `#${f}`).toBe(0);
      else slid += step;
    }
    expect(slid).toBeGreaterThan(0.2);
  });
});
