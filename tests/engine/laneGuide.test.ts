import { describe, expect, it } from 'vitest';
import { apply, expSO3, mul, type CameraPose, type Mat3, type Vec3 } from '../../src/engine/cameraPath';
import { LaneGuide } from '../../src/engine/laneGuide';
import { CAMERA_AWARE, RunnerFollower } from '../../src/engine/follower';
import type { Detection } from '../../src/engine/tracker';
import { gaussian, mulberry32 } from '../../src/engine/numeric';

// Camera 12 m up and 30 m from the lane, 1280×720, turning with the runner and zooming out.
const CX = 640;
const CY = 360;
const base: Mat3 = [1, 0, 0, 0, 0, -1, 0, 1, 0]; // world (s, sideways, up) → camera (right, down, forward)
const poseAtS = (s: number, f: number): CameraPose => {
  const yaw = Math.atan2(s - 40, 30);
  const pitch = Math.atan2(11, Math.hypot(s - 40, 30));
  return { R: mul(expSO3([pitch, 0, 0]), mul(expSO3([0, -yaw, 0]), base)), f };
};
const see = (p: CameraPose, w: Vec3) => {
  const q = apply(p.R, [w[0] - 40, w[1] + 30, w[2] - 12]);
  return { x: CX + (p.f * q[0]) / q[2], y: CY + (p.f * q[1]) / q[2], z: q[2] };
};

describe('lane guide', () => {
  it('knows the lane before it has been seen there, and only once enough of it was covered', () => {
    const rand = mulberry32(3);
    const g = new LaneGuide(CX, CY);
    expect(g.line(0, poseAtS(10, 1800))).toBeNull();
    for (let i = 0; i <= 60; i++) {
      const s = 10 + (10 * i) / 30;
      const p = poseAtS(s + 2 * Math.sin(i / 9), 1800 - 6 * i);
      const q = see(p, [s, 0, 1.1]);
      const h = (1.8 * p.f) / q.z;
      g.add(i / 30, p, { x: q.x + 0.05 * h * gaussian(rand), y: q.y + 0.05 * h * gaussian(rand) }, h);
    }
    const p = poseAtS(33, 1400);
    const l = g.line(70 / 30, p)!;
    const off = (y: number) => {
      const q = see(p, [33, y, 1.1]);
      return Math.abs(l.nx * q.x + l.ny * q.y + l.c) / ((1.8 * p.f) / q.z);
    };
    expect(off(0)).toBeLessThan(0.05);
    for (const y of [-1.22, 1.22]) expect(off(y)).toBeGreaterThan(0.15);
  });

  it('finds the runner again after an overlap although a neighbour in the same kit was the better match meanwhile', () => {
    const rand = mulberry32(11);
    const kit = [0.4, 0.3, 0.2, 0.1];
    const odd = [0.2, 0.3, 0.3, 0.2]; // the runner, half covered
    const g = new LaneGuide(CX, CY);
    const at = (i: number) => {
      const s = 10 + (10 * i) / 30;
      return { s, p: poseAtS(s, 1800 - 4 * i) };
    };
    const det = (i: number, y: number, ds: number, hist: number[]): Detection => {
      const { s, p } = at(i);
      const q = see(p, [s + ds, y, 1.1]);
      const h = (1.8 * p.f) / q.z;
      const x = q.x + 0.03 * h * gaussian(rand);
      const v = q.y + 0.03 * h * gaussian(rand);
      return { box: { x: x - 0.2 * h, y: v - 0.4 * h, w: 0.4 * h, h }, score: 0.7, torso: { x, y: v }, hist };
    };
    const first = det(0, 0, 0, kit);
    const f = new RunnerFollower({ frame: 0, t: 0, box: first.box, torso: first.torso!, footY: 0, source: 'detect', cost: 0 }, kit, CAMERA_AWARE);
    for (let i = 1; i <= 120; i++) {
      const A = at(i - 1).p;
      const { s, p } = at(i);
      const R = mul(p.R, [A.R[0], A.R[3], A.R[6], A.R[1], A.R[4], A.R[7], A.R[2], A.R[5], A.R[8]]);
      f.moveWithCamera((x, y) => {
        const q = apply(R, [(x - CX) / A.f, (y - CY) / A.f, 1]);
        return { x: CX + (p.f * q[0]) / q[2], y: CY + (p.f * q[1]) / q[2] };
      }, p.f / A.f);
      f.setLane(g.line(i / 30, p));
      const hidden = i >= 70 && i < 82;
      const dets = [det(i, 2.44, -0.5, kit)];
      if (!hidden) dets.push(det(i, 0, 0, i >= 82 && i < 90 ? odd : kit));
      const m = f.update(i, i / 30, dets);
      if (!m) {
        f.miss();
        continue;
      }
      g.add(i / 30, p, m.torso, m.box.h);
      const me = see(p, [s, 0, 1.1]);
      expect(Math.hypot(m.torso.x - me.x, m.torso.y - me.y) / m.box.h, `frame ${i}`).toBeLessThan(0.2);
    }
    expect(f.lost).toBe(false);
  });
});
