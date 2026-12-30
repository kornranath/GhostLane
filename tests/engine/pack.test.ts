import { describe, expect, it } from 'vitest';
import { assign, followPack, type PackFrame } from '../../src/engine/pack';
import { PackWatch } from '../../src/engine/packSearch';
import { backgroundWarp, trackAt, type PoseSample } from '../../src/engine/trackingPipeline';
import type { CameraPose } from '../../src/engine/cameraPath';
import type { Detection } from '../../src/engine/tracker';

const W = 1280;
const H = 720;

function random(seed: number) {
  let a = seed;
  return () => {
    a = (a * 1664525 + 1013904223) % 4294967296;
    return a / 4294967296;
  };
}

interface Race {
  frames: PackFrame[];
  poses: PoseSample[];
  /** True torso point and height per lane and frame index. */
  truth: { x: number; y: number; h: number }[][];
}

/**
 * A race filmed from a stand: camera 30 m from lane 1 and 6 m up, turning with the pack and zooming. Everybody wears
 * the same kit. Runners behind somebody else are not detected, some are detected twice, spectators stand behind.
 */
function race(opts: { runners: number; fps?: number; seed?: number; pan?: boolean; topSpeeds?: number[] }): Race {
  const { runners, fps = 30, seed = 1, pan = true } = opts;
  const rnd = random(seed);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
  const kit = [0.1, 0.05, 0, 0, 0, 0.2, 0.3, 0, 0, 0, 0, 0, 0.1, 0.15, 0.1];
  const start = 0.8;
  const run = (k: number, t: number) => {
    const v = opts.topSpeeds?.[k] ?? 9.6 + 0.9 * ((k * 5) % 8) / 7;
    const u = Math.max(0, t - start - 0.02 * ((k * 3) % 5));
    return v * (u - 1.2 * (1 - Math.exp(-u / 1.2)));
  };
  const frames: PackFrame[] = [];
  const poses: PoseSample[] = [];
  const truth: Race['truth'] = Array.from({ length: runners }, () => []);
  const n = Math.round(10 * fps);
  for (let i = 0; i < n; i++) {
    const t = i / fps;
    const lead = run(0, t);
    const yaw = pan ? Math.atan2(lead - 50 + 2 * Math.sin(t), 34) : 0;
    const pitch = 0.16 + 0.01 * Math.sin(2 * t);
    const f = pan ? 1500 * (1 + 0.5 * Math.abs(Math.sin(yaw))) : 520;
    const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
    // World: x along the track, y down, z away from the camera.
    const R: CameraPose['R'] = [cy, 0, -sy, -sp * sy, cp, -sp * cy, cp * sy, sp, cp * cy];
    const see = (x: number, up: number, z: number) => {
      const p = [x - 50, 6 - up, z];
      const q = [0, 1, 2].map((r) => R[3 * r] * p[0] + R[3 * r + 1] * p[1] + R[3 * r + 2] * p[2]);
      return { x: W / 2 + (f * q[0]) / q[2], y: H / 2 + (f * q[1]) / q[2], z: q[2] };
    };
    const person = (x: number, z: number, tall: number): Detection & { at: { x: number; y: number }; z: number } => {
      const foot = see(x, 0, z);
      const head = see(x, tall, z);
      const h = foot.y - head.y;
      const at = see(x, 0.62 * tall, z);
      const w = h * (0.45 + 0.15 * Math.abs(Math.sin(9 * t + z)));
      const torso = { x: at.x + 0.035 * h * gauss(), y: at.y + 0.03 * h * gauss() };
      return { box: { x: at.x - w / 2 + 0.03 * h * gauss(), y: head.y + 0.03 * h * gauss(), w, h: h * (1 + 0.03 * gauss()) }, score: 0.5 + 0.4 * rnd(), torso, hist: kit.map((v) => Math.max(0, v + 0.02 * gauss())), at, z: foot.z };
    };
    const all = Array.from({ length: runners }, (_, k) => {
      const p = person(run(k, t), 30 + 1.22 * k, k % 3 ? 1.8 : 1.74);
      truth[k].push({ x: p.at.x, y: p.at.y, h: p.box.h });
      return p;
    });
    const dets: Detection[] = [];
    all.forEach((p, k) => {
      if (p.at.x < 0 || p.at.x > W) return;
      const hidden = all.some((o, j) => j < k && Math.abs(o.at.x - p.at.x) < 0.22 * p.box.h);
      if (hidden || rnd() < 0.08) return;
      const d: Detection = { box: p.box, score: p.score, hist: p.hist, torso: rnd() < 0.7 ? p.torso : undefined };
      dets.push(d);
      if (rnd() < 0.2) dets.push({ ...d, torso: undefined, box: { ...p.box, h: p.box.h * 0.85, w: p.box.w * 1.1 }, score: 0.4 });
    });
    for (let s = 0; s < 12; s++) {
      const p = person(s * 9, 46, 1.7);
      if (p.at.x > 0 && p.at.x < W && rnd() < 0.7) dets.push({ box: p.box, score: p.score * 0.7, hist: p.hist, torso: p.torso });
    }
    frames.push({ frame: i, t, pose: { R, f }, dets });
    poses.push({ frame: i, t, R, f });
  }
  return { frames, poses, truth };
}

/** Fraction of a track's points on each lane. */
function onLane(r: Race, points: readonly { frame: number; torso: { x: number; y: number } }[]) {
  const count = r.truth.map(() => 0);
  for (const p of points) {
    let best = 0;
    let least = Infinity;
    r.truth.forEach((T, k) => {
      const q = T[p.frame];
      const e = Math.hypot(q.x - p.torso.x, q.y - p.torso.y) / q.h;
      if (e < least) {
        least = e;
        best = k;
      }
    });
    if (least < 0.25) count[best]++;
  }
  return count.map((c) => c / points.length);
}

describe('assignment', () => {
  it('finds the cheapest pairing, not the greedy one', () => {
    expect(assign([[1, 2, 9], [1, 5, 9]])).toEqual([1, 0]);
    expect(assign([])).toEqual([]);
  });
});

describe('following the whole pack', () => {
  for (const seed of [1, 2, 3]) {
    it(`keeps eight runners in the same kit apart while they overlap (seed ${seed})`, () => {
      const r = race({ runners: 8, seed });
      const res = followPack(r.frames, { width: W, height: H, k1: 0 })!;
      // A tap on anybody, at any moment they can be seen, must lead to that runner and stay with them.
      let taps = 0;
      const wrong: string[] = [];
      let nobody = 0;
      for (const f of [30, 80, 130, 180, 230, 280]) {
        for (let k = 0; k < 8; k++) {
          const q = r.truth[k][f];
          const seen = r.frames[f].dets.some((d) => d.torso && Math.hypot(d.torso.x - q.x, d.torso.y - q.y) < 0.15 * q.h);
          // Two runners on the same spot of the screen: the tap itself does not say who is meant.
          const shared = r.truth.some((T, j) => j !== k && Math.hypot(T[f].x - q.x, T[f].y - q.y) < 0.25 * q.h);
          if (!seen || shared) continue;
          taps++;
          const track = trackAt(res.tracks.map((t) => t.points), { frame: f, x: q.x, y: q.y });
          if (!track) nobody++;
          else {
            const share = onLane(r, track);
            // Frames where two bodies coincide on screen cannot be attributed; allow those.
            if (share.indexOf(Math.max(...share)) !== k || share[k] < 0.8) wrong.push(`lane ${k + 1} at ${f}: ${share.map((v) => v.toFixed(2)).join(' ')}`);
          }
        }
      }
      expect(taps).toBeGreaterThan(15);
      expect(wrong).toEqual([]);
      expect(nobody).toBeLessThanOrEqual(1);
    });
  }

  it('leaves spectators out and follows a lone runner', () => {
    const r = race({ runners: 1 });
    const res = followPack(r.frames, { width: W, height: H, k1: 0 })!;
    expect(onLane(r, res.tracks[0].points)[0]).toBeGreaterThan(0.97);
    expect(res.tracks[0].points.length).toBeGreaterThan(200);
  });

  it('works with a still camera', () => {
    const r = race({ runners: 3, pan: false, seed: 4 });
    const res = followPack(r.frames, { width: W, height: H, k1: 0 })!;
    for (const t of res.tracks.slice(0, 3)) expect(Math.max(...onLane(r, t.points))).toBeGreaterThan(0.9);
  }, 30_000);

  it('returns null when nobody moves', () => {
    const r = race({ runners: 0 });
    expect(followPack(r.frames, { width: W, height: H, k1: 0 })?.tracks.length ?? 0).toBe(0);
  });
});

describe('where to look for the pack', () => {
  for (const [tap, lane] of [[20, 2], [150, 5], [270, 0]] as const) {
    it(`covers all runners from a tap at frame ${tap}`, () => {
      const r = race({ runners: 6, seed: 7 });
      let looked = 0;
      let inside = 0;
      let windows = 0;
      let n = 0;
      for (const dir of [1, -1]) {
        const q = r.truth[lane][tap];
        const watch = new PackWatch({ x: q.x - 0.25 * q.h, y: q.y - 0.4 * q.h, w: 0.5 * q.h, h: q.h }, r.frames[tap].t);
        for (let i = tap; i >= 0 && i < r.frames.length; i += dir) {
          if (i !== tap) {
            const { map, zoom } = backgroundWarp(r.poses, 0, W / 2, H / 2, r.frames[i - dir].t, r.frames[i].t);
            watch.advance(r.frames[i].t, map, zoom);
          }
          const win = watch.windows(W, H);
          windows += win.length;
          n++;
          const has = (d: Detection) => win.some((w) => d.box.x > w.x && d.box.y > w.y && d.box.x + d.box.w < w.x + w.w && d.box.y + d.box.h < w.y + w.h);
          watch.update(r.frames[i].dets.filter(has));
          for (let k = 0; k < 6; k++) {
            const p = r.truth[k][i];
            if (p.x < 0.3 * p.h || p.x > W - 0.3 * p.h) continue;
            looked++;
            if (win.some((w) => p.x > w.x + 0.15 * w.w && p.x < w.x + 0.85 * w.w && p.y > w.y && p.y < w.y + w.h)) inside++;
          }
        }
      }
      expect(inside / looked).toBeGreaterThan(0.93);
      expect(windows / n).toBeLessThan(26);
    });
  }
});
