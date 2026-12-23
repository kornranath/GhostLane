import { describe, expect, it } from 'vitest';
import { CAMERA_AWARE, RunnerFollower } from '../../src/engine/follower';
import type { Detection, TrackPoint } from '../../src/engine/tracker';
import { gaussian, mulberry32 } from '../../src/engine/numeric';

const H = 110;
const W = 45;
const det = (x: number, y: number, hist: number[], w = W, h = H): Detection => ({ box: { x: x - w / 2, y: y - 0.4 * h, w, h }, score: 0.7, torso: { x, y }, hist });
const seedAt = (x: number, y: number): TrackPoint => ({ frame: 0, t: 0, box: { x: x - W / 2, y: y - 0.4 * H, w: W, h: H }, torso: { x, y }, footY: y + 0.6 * H, source: 'detect', cost: 0 });
const kit = [0.5, 0.1, 0.3, 0.1];

describe('camera-aware follower', () => {
  // Eight runners in the same kit 50 px apart; the camera jerks by up to ±30 px a frame and zooms out.
  it('keeps identity in a pack of identical kit while the camera jerks and zooms', () => {
    const rand = mulberry32(7);
    const follower = new RunnerFollower(seedAt(600, 340), kit, CAMERA_AWARE);
    let camX = 0;
    let zoom = 1;
    const screen = (world: number) => ({ x: 640 + zoom * (world - 640) - camX, y: 360 + zoom * (340 - 360) });
    let accepted = 0;
    let wrong = 0;
    for (let f = 1; f <= 200; f++) {
      const x0 = camX;
      const z0 = zoom;
      camX += 12 + 30 * (2 * rand() - 1);
      zoom *= 0.998;
      const r = zoom / z0;
      follower.moveWithCamera((x, y) => ({ x: 640 + r * (x + x0 - 640) - camX, y: 360 + r * (y - 360) }), r);
      const t = f / 30;
      const truth = screen(600 + 14 * f).x;
      const dets: Detection[] = [];
      for (let k = -3; k <= 4; k++) {
        if (rand() < 0.12) continue; // missed by the detector
        const p = screen(600 + 14 * f + 50 * k);
        dets.push(det(p.x + 3 * gaussian(rand), p.y + 3 * gaussian(rand), kit, W * zoom, H * zoom));
      }
      const p = follower.update(f, t, dets);
      if (!p) {
        follower.miss();
        continue;
      }
      accepted++;
      if (Math.abs(p.torso.x - truth) > 25 * zoom) wrong++;
    }
    expect(follower.lost).toBe(false);
    expect(wrong).toBe(0);
    expect(accepted).toBeGreaterThan(150);
  });

  it('one box around two runners does not throw the prediction off', () => {
    const follower = new RunnerFollower(seedAt(300, 340), kit, CAMERA_AWARE);
    for (let f = 1; f <= 20; f++) follower.update(f, f / 30, [det(300 + 10 * f, 340, kit)]);
    follower.update(21, 21 / 30, [det(300 + 210 + 20, 340, kit, 2.4 * W)]);
    expect(Math.abs(follower.predict(22 / 30).point.x - 520)).toBeLessThan(12);
  });

  it('never jumps to a neighbour when the runner disappears, and gives up in the end', () => {
    const follower = new RunnerFollower(seedAt(300, 340), kit, CAMERA_AWARE);
    for (let f = 1; f <= 20; f++) follower.update(f, f / 30, [det(300 + 10 * f, 340, kit)]);
    for (let f = 21; f <= 60; f++) {
      const p = follower.update(f, f / 30, [det(300 + 10 * f + 75, 340, kit)]);
      expect(p).toBeNull();
      follower.miss();
    }
    expect(follower.lost).toBe(true);
  });
});
