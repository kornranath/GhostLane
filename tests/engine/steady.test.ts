// What is drawn during playback must glide: no element may move away from its smooth path between two frames, and
// everything depends on the frame alone.
import { describe, expect, it } from 'vitest';
import { apply, expSO3, transpose, type Mat3 } from '../../src/engine/cameraPath';
import { gapAt, gapLabel, gapMoment, ghostStateAt, isLevel, steadyCurve, type Ghost } from '../../src/engine/ghost';
import { sampleCurve, timeAtDistance } from '../../src/engine/kinematics';
import { curveFromModel, modelTimeAtDistance } from '../../src/engine/sprintModel';
import { gaussian, mulberry32 } from '../../src/engine/numeric';
import { steadyTrack } from '../../src/engine/steadyTrack';
import type { TrackPoint } from '../../src/engine/tracker';
import type { PoseSample } from '../../src/engine/trackingPipeline';
import { placeGhost, softClamp, type GroundCamera, type Rect } from '../../src/render/groundGhost';
import { drawGhost, type PaceLineDraw } from '../../src/render/ghostRig';
import { rangeOpacity, trailAt } from '../../src/render/trackOverlay';
import type { CurvePoint } from '../../src/types';

const W = 1280;
const H = 720;
const FPS = 25;
/** Distance of the middle of three equally spaced values from the line through the outer two. */
const kink = (a: number, b: number, c: number) => Math.abs(b - (a + c) / 2);

describe('steadyTrack', () => {
  // A hand-held pan: 0.1 rad/s with 2 mrad of shake (5 px at f = 2500), runner 0.1 rad/s round the camera.
  const rand = mulberry32(7);
  const F = 2500;
  const N = 200;
  const poses: PoseSample[] = Array.from({ length: N }, (_, i) => ({ frame: i, t: i / FPS, f: F, R: expSO3([0.002 * gaussian(rand), -0.1 * (i / FPS) + 0.002 * gaussian(rand), 0]) as Mat3 }));
  const truth = (i: number) => {
    const a = 0.1 * (i / FPS) + 0.01 * Math.sin(i / 60);
    const q = apply(poses[i].R, [Math.sin(a), 0.02, Math.cos(a)]);
    return { x: W / 2 + (F * q[0]) / q[2], y: H / 2 + (F * q[1]) / q[2] };
  };
  const point = (i: number, noise = 1): TrackPoint => {
    const c = truth(i);
    const blunder = noise && i % 11 === 0 ? 50 : 0;
    const w = 70 + noise * 12 * gaussian(rand) + blunder;
    const h = 140 + noise * 8 * gaussian(rand);
    const x = c.x + noise * 4 * gaussian(rand) + blunder / 2;
    return { frame: i, t: i / FPS, box: { x: x - w / 2, y: c.y - h / 2, w, h }, torso: { x, y: c.y }, footY: c.y + h / 2, source: 'detect', cost: 0 };
  };
  const make = (points: TrackPoint[], edits = { manual: [] as { frame: number; x: number; y: number }[], deleted: [] as number[] }) =>
    steadyTrack({ points, edits, frameTime: (f) => f / FPS, poses, k1: 0, width: W, height: H, slowMo: 1 })!;
  const points = Array.from({ length: N }, (_, i) => point(i)).filter((_, i) => i % 2 === 0);
  const s = make(points);

  it('follows the runner through a shaking camera: no trembling, no lag, blunders ignored', () => {
    const at = Array.from({ length: N - 20 }, (_, k) => ({ i: k + 10, v: s.at((k + 10) / FPS)! }));
    const off = at.map(({ i, v }) => ({ x: v.torso.x - truth(i).x, b: v.box!.x + v.box!.w / 2 - truth(i).x, w: v.box!.w, h: v.box!.h }));
    for (let k = 1; k + 1 < off.length; k++) for (const key of ['x', 'b', 'w', 'h'] as const) expect(kink(off[k - 1][key], off[k][key], off[k + 1][key])).toBeLessThan(1);
    expect(Math.abs(off.reduce((a, o) => a + o.x, 0) / off.length)).toBeLessThan(1); // a lag of one frame would be 10 px
    expect(Math.max(...off.map((o) => Math.abs(o.x)))).toBeLessThan(10); // 4 px of noise, every 11th box 25 px out
    expect(Math.max(...off.map((o) => Math.abs(o.w - 70)))).toBeLessThan(20); // raw: 12 px of noise, 50 px too wide now and then
  });

  it('shows the same thing however playback got there', () => {
    const again = make(points);
    s.at(1);
    s.at(7);
    expect(s.at(3.2)).toEqual(again.at(3.2));
  });

  it('fades into a gap and back instead of blinking, and claims nothing in the middle of it', () => {
    const g = make(points.filter((p) => p.frame < 80 || p.frame > 120));
    const seen = Array.from({ length: N - 1 }, (_, i) => g.at(i / FPS)?.seen ?? 0);
    expect(seen[76]).toBe(1);
    expect(seen[79]).toBe(1); // between two analysed frames
    expect(seen[100]).toBe(0);
    for (let i = 1; i < seen.length; i++) expect(Math.abs(seen[i] - seen[i - 1])).toBeLessThan(0.35);
    expect(g.at(-1)).toBeNull();
    expect(g.at(20)).toBeNull();
  });

  it('goes to a lone last sighting instead of carrying on without it', () => {
    // Real clip: the sightings thin out before the line, then one more half a second later, not where the last few
    // pointed. Thrown out as a blunder, the cross ended 46 px from the only place the runner was seen.
    const early = Array.from({ length: 61 }, (_, k) => point(2 * k, 0.3)).concat([124, 128, 130].map((f) => point(f, 0.3)));
    for (const off of [-50, 50]) {
      const lone = point(141, 0);
      const g = make([...early, { ...lone, torso: { ...lone.torso, x: lone.torso.x + off } }]);
      expect(Math.abs(g.at(141 / FPS)!.torso.x - (truth(141).x + off))).toBeLessThan(10);
    }
  });

  it('believes several sightings that agree with each other, however far from the fit', () => {
    // Real clip, still camera here: the path bends while the sightings thin out. [frame, pixels off a straight line]
    // On an otherwise clean track they were all thrown out as blunders, and the cross glided to a neighbour's shoe, 115 px away, for over a second.
    const bend = [[263, 123], [265, 98], [269, 63], [271, 44], [273, 26], [275, 17], [277, 3], [279, -7], [281, -17], [283, -20], [285, -23], [287, -23], [289, -27], [291, -26], [293, -19], [295, -8], [301, 13], [303, 25], [305, 43], [307, 44], [311, 105], [313, 109], [317, 166], [322, 191], [324, 239], [330, 308], [338, 375], [342, 415], [344, 411], [350, 457], [358, 463]];
    const before = Array.from({ length: 116 }, (_, k) => [31 + 2 * k, 123 + 11 * (263 - 31 - 2 * k) + 0.3 * gaussian(rand)]);
    const at = (f: number, x: number): TrackPoint => ({ ...point(0, 0), frame: f, t: f / 30, torso: { x, y: 300 }, box: { x: x - 30, y: 230, w: 60, h: 140 } });
    const still = (points: TrackPoint[]) => steadyTrack({ points, edits: { manual: [], deleted: [] }, frameTime: (f) => f / 30, poses: [], k1: 0, width: W, height: H, slowMo: 1 })!;
    const seen = [...before, ...bend];
    const g = still(seen.map(([f, x]) => at(f, x)));
    for (const [f, x] of bend) expect(Math.abs(g.at(f / 30)!.torso.x - x)).toBeLessThan(40);
    // One alone is still a blunder.
    const one = still(seen.map(([f, x]) => at(f, f === 161 ? x + 80 : x)));
    expect(Math.abs(one.at(161 / 30)!.torso.x - seen.find(([f]) => f === 161)![1])).toBeLessThan(5);
  });

  it('does not visit a neighbour for three boxes in a row, nor shrink with half a body', () => {
    for (const from of [60, 100, 140]) {
      const bad = points.map((p) => (p.frame < from || p.frame > from + 4 ? p : { ...p, box: { ...p.box, x: p.box.x + 110, h: 0.55 * p.box.h }, torso: { ...p.torso, x: p.torso.x + 110 } }));
      const g = make(bad);
      for (let i = from; i <= from + 4; i++) {
        const v = g.at(i / FPS)!;
        expect(Math.abs(v.torso.x - truth(i).x)).toBeLessThan(28); // a quarter of the way
        expect(v.box!.h).toBeGreaterThan(125);
      }
    }
  });

  it('goes where the coach put the point, and works without a camera path', () => {
    const c = truth(60);
    const m = make(points, { manual: [{ frame: 60, x: c.x + 20, y: c.y }], deleted: [] });
    expect(Math.abs(m.at(60 / FPS)!.torso.x - (c.x + 20))).toBeLessThan(5);
    const still = steadyTrack({ points: [0, 2, 4, 6, 8].map((f) => ({ ...point(0, 0), frame: f, t: f / FPS, torso: { x: 100 + 5 * f, y: 50 } })), edits: { manual: [], deleted: [] }, frameTime: (f) => f / FPS, poses: [], k1: 0, width: W, height: H, slowMo: 1 })!;
    expect(still.at(5 / FPS)!.torso.x).toBeCloseTo(125, 0);
    expect(steadyTrack({ points: [], edits: { manual: [], deleted: [] }, frameTime: (f) => f, poses, k1: 0, width: W, height: H, slowMo: 1 })).toBeNull();
  });
});

const MODEL = { vmax: 11.4, tau: 1.25, c: 0 };
const T = modelTimeAtDistance(MODEL, 'blocks', 100);
const clean = curveFromModel(MODEL, 'blocks', T);
/** The same run as a tracker sees it: 8 cm of wobble four times a second, and a start 0.2 m off. */
const wobbly: CurvePoint[] = clean.map((p) => ({ ...p, d: Math.min(100, p.d + 0.2 * Math.exp(-p.t) * (1 - p.t / T) + 0.08 * Math.sin(2 * Math.PI * 4 * p.t) * Math.sin((Math.PI * p.t) / T)) }));

describe('steadyCurve', () => {
  const speeds = (c: CurvePoint[]) => Array.from({ length: Math.floor(T * FPS) - 1 }, (_, i) => (sampleCurve(c, (i + 1) / FPS).d - sampleCurve(c, i / FPS).d) * FPS);
  const worst = (c: CurvePoint[]) => Math.max(...speeds(c).slice(1).map((v, i) => Math.abs(v - speeds(c)[i])));
  it('leaves a smooth curve alone', () => {
    const s = steadyCurve(clean, 100);
    for (let i = 0; i < s.length; i += 50) expect(s[i].d).toBeCloseTo(clean[i].d, 2);
  });
  it('takes the surges out of a tracked run but keeps its marks', () => {
    const s = steadyCurve(wobbly, 100);
    expect(worst(wobbly)).toBeGreaterThan(1);
    expect(worst(s)).toBeLessThan(0.5); // the start itself: 9 m/s² for 0.04 s
    expect(s[0].d).toBeCloseTo(0, 9);
    expect(s[s.length - 1].d).toBeCloseTo(100, 9);
    expect(s[s.length - 1].t).toBe(wobbly[wobbly.length - 1].t);
    for (const d of [10, 30, 50, 70, 90]) expect(Math.abs(timeAtDistance(s, d)! - timeAtDistance(clean, d)!)).toBeLessThan(0.02);
    for (let i = 1; i < s.length; i++) expect(s[i].d).toBeGreaterThanOrEqual(s[i - 1].d);
  });
});

describe('the gap in the label', () => {
  const g: Ghost = { id: 'g', label: 'PR 10.02', color: '#00E5FF', curve: clean, distanceM: 100, finishTimeS: T, startType: 'blocks', heightM: 1.8 };
  const runner = (t: number) => sampleCurve(clean, t * 0.97).d;
  it('changes five times a second, is never more than 0.1 s old or early, and is exact at the finish', () => {
    const TR = 10.33;
    let changes = 0;
    for (let i = 1; i <= 250; i++) {
      const t = i / FPS;
      expect(Math.abs(gapMoment(t, TR) - t)).toBeLessThanOrEqual(0.1 + 1e-9);
      if (gapMoment(t, TR) !== gapMoment((i - 1) / FPS, TR)) changes++;
    }
    expect(changes).toBeLessThanOrEqual(51);
    expect(gapMoment(TR, TR)).toBe(TR);
    expect(gapMoment(0.01, 10.4)).toBe(0);
  });
  it('level is level: no flickering sign or colour', () => {
    const g0 = { distanceM: -0.01, timeS: -0.001, runnerAhead: true };
    expect(gapLabel(g0).full).toBe(gapLabel({ distanceM: 0.01, timeS: 0.001, runnerAhead: false }).full);
    expect(isLevel(g0)).toBe(true);
    expect(isLevel({ distanceM: 0.2, timeS: 0.02, runnerAhead: false })).toBe(false);
  });
  it('is always equally wide', () => {
    const wide = [0, 1, 3, 9].map((t) => gapLabel(gapAt(g, t, runner(t))).full.length);
    expect(new Set([...wide, gapLabel({ distanceM: -12.34, timeS: null, runnerAhead: true }).full.length]).size).toBe(1);
  });
});

/** Camera 30 m from the lane, 4 m up, at s = 50 m. */
const theta = (t: number) => -0.9 + 0.18 * t;
const cam: GroundCamera = {
  project(s, y, z, t) {
    const q = this.toward!(s, y, z, t);
    return q.z < 0.05 ? null : { x: W / 2 + q.x / q.z, y: H / 2 + q.y / q.z };
  },
  toward(s, y, z, t) {
    const c = Math.cos(theta(t));
    const n = Math.sin(theta(t));
    return { x: 1800 * ((s - 50) * c - (30 + y) * n), y: 1800 * (4 - z), z: (30 + y) * c + (s - 50) * n };
  },
  groundAt: () => null,
};
const frame: Rect = { x0: 0, y0: 0, x1: W, y1: H };

describe('a ghost leaving the picture', () => {
  const place = (s: number, t: number) => placeGhost(cam, s, t, 1.8, frame, null, 22);
  it('hands over from the mark to the arrow bit by bit', () => {
    let last = 0;
    let between = 0;
    for (let s = 50; s < 75; s += 0.02) {
      const p = place(s, 5);
      const l = p.kind === 'mark' ? p.leaving : 1;
      expect(p.kind).not.toBe('none');
      expect(l).toBeGreaterThanOrEqual(last - 1e-9);
      expect(l - last).toBeLessThan(0.1);
      if (p.kind === 'mark' && l > 0) {
        between++;
        expect(p.edge!.x).toBeCloseTo(W - 22, 6);
      }
      last = l;
    }
    expect(last).toBe(1);
    expect(between).toBeGreaterThan(5);
  });
  it('the arrow keeps its side while the ghost passes behind the camera', () => {
    let prev: { x: number; y: number } | null = null;
    for (let s = 70; s < 160; s += 0.5) {
      const p = place(s, 0); // looking back at the start: 100 m is behind the camera
      if (p.kind !== 'edge') throw new Error(`${p.kind} at ${s}`);
      expect(p.x).toBeGreaterThan(W / 2);
      if (prev) expect(Math.hypot(p.x - prev.x, p.y - prev.y)).toBeLessThan(60);
      prev = p;
    }
  });
});

describe('labels', () => {
  /** Where the pill was drawn (Node has no canvas: a recorder is enough). */
  const pillsOf = (s: number, t: number, zoom = 1, up = 0, underHud = false) => {
    const pills: { x: number; y: number; alpha: number }[] = [];
    let at = { x: 0, y: 0 };
    const stack: { at: typeof at; alpha: number }[] = [];
    const ctx = new Proxy({ canvas: { clientWidth: W * zoom, clientHeight: H * zoom }, globalAlpha: 1 } as Record<string, unknown>, {
      get(o, k: string) {
        if (k in o) return o[k];
        if (k === 'save') return () => stack.push({ at, alpha: o.globalAlpha as number });
        if (k === 'restore') return () => { const p = stack.pop()!; at = p.at; o.globalAlpha = p.alpha; };
        if (k === 'translate') return (x: number, y: number) => { at = { x: at.x + x, y: at.y + y }; };
        if (k === 'measureText') return (q: string) => ({ width: 7.2 * q.length });
        if (k === 'createLinearGradient') return () => ({ addColorStop() {} });
        if (k === 'fillText') return (q: string) => { if (q === 'PR') pills.push({ ...at, alpha: o.globalAlpha as number }); };
        return () => {};
      },
    }) as unknown as CanvasRenderingContext2D;
    const g: PaceLineDraw = { distanceM: s, color: '#00E5FF', label: 'PR', gapText: '  +3.9 m ·  +0.35 s est.', edgeText: '  +3.9 m est.', gapColor: null, opacity: 1, heightM: 1.8, underHud };
    drawGhost(ctx, { k: zoom, tx: 0, ty: -up }, placeGhost(cam, s, t, 1.8, frame, null, 22 / zoom), g);
    return pills;
  };
  it('one label at a time, whose place never jumps', () => {
    let prev: ReturnType<typeof pillsOf> = [];
    for (let s = 45; s < 70; s += 0.05) {
      const now = pillsOf(s, 5);
      expect(now.reduce((a, p) => a + p.alpha, 0)).toBeCloseTo(1, 6);
      if (now.length === prev.length) now.forEach((p, i) => expect(Math.hypot(p.x - prev[i].x, p.y - prev[i].y)).toBeLessThan(5));
      prev = now;
    }
  });
  it('on a phone the label stays clear of the clock, and without a clock it uses the whole picture', () => {
    const tops = (hud: boolean) => {
      const y: number[] = [];
      for (let s = 45; s < 60; s += 0.5) for (const p of pillsOf(s, 5, 412 / W, 110, hud)) y.push(p.y);
      return y;
    };
    // The recorder notes the top of the label; the clock and the speed end 46 px below the top of the picture.
    expect(Math.min(...tops(false))).toBeLessThan(46);
    expect(Math.min(...tops(true))).toBeGreaterThanOrEqual(46);
  });
  it('softClamp is the plain clamp away from the ends and has no corner', () => {
    expect(softClamp(300, 0, 1000, 40)).toBe(300);
    expect(softClamp(-500, 0, 1000, 40)).toBe(0);
    expect(softClamp(2000, 0, 1000, 40)).toBe(1000);
    for (let x = -100; x < 1100; x++) expect(kink(softClamp(x - 1, 0, 1000, 40), softClamp(x, 0, 1000, 40), softClamp(x + 1, 0, 1000, 40))).toBeLessThan(0.02);
  });
});

describe('where the overlay begins and ends', () => {
  const range = { from: 1, to: 12 };
  const clip = { from: 0, to: 40 };
  it('fades in after the start of the measured stretch and is complete from start to finish', () => {
    const o = (t: number, marks = { start: 2, finish: 11.2 }, c = clip) => rangeOpacity(t, range, marks, c, 0.3);
    expect([0.9, 1, 12.1].map((t) => o(t))).toEqual([0, 0, 0]);
    expect([1.3, 2, 11.2, 11.7].map((t) => Math.round(o(t) * 1e6) / 1e6)).toEqual([1, 1, 1, 1]);
    expect(o(1.15)).toBeCloseTo(0.5, 6);
    expect(o(1.05, { start: 1.05, finish: 11.2 })).toBe(1); // never at the cost of the start itself
    expect(o(1, undefined, { from: 1, to: 40 })).toBe(1); // the clip begins there: nothing to fade in from
  });
  it('carries the trail along with the ground', () => {
    const p = trailAt([{ t: 1, x: 100, y: 50, manual: false }, { t: 3, x: 0, y: 0, manual: false }], 1.2, 0.25, (m) => ({ x: m.x - 30, y: m.y }));
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ x: 70, y: 50 });
    expect(p[0].opacity).toBeGreaterThan(0);
    expect(p[0].opacity).toBeLessThan(0.5);
  });
});

it('ghost: stands on the line and leaves it without a jump', () => {
  const g: Ghost = { id: 'g', label: '', color: '', curve: steadyCurve(wobbly, 100), distanceM: 100, finishTimeS: T, startType: 'blocks', heightM: 1.8 };
  const d = (f: number) => ghostStateAt(g, f / FPS).d;
  for (let f = -5; f < (T + 1) * FPS; f++) expect(kink(d(f - 1), d(f), d(f + 1))).toBeLessThan(0.012);
});

// (Rotation helpers must agree on direction, or the smoothing above would test itself.)
it('poses: transpose undoes', () => {
  const R = expSO3([0.1, -0.2, 0.05]);
  const v = apply(transpose(R), apply(R, [1, 2, 3]));
  expect(v[0]).toBeCloseTo(1, 9);
});

describe('nothing drawn or shown claims more than was measured', () => {
  const g: Ghost = { id: 'g', label: '', color: '', curve: clean, distanceM: 100, finishTimeS: T, startType: 'blocks', heightM: 1.8 };

  it('no box where only the coach placed the torso', () => {
    // Followed to frame 100, then keyframes by hand every ten frames; another one inside a gap.
    const x = (f: number) => 100 + 10 * f;
    const at = (f: number): TrackPoint => ({ frame: f, t: f / FPS, box: { x: x(f) - 20, y: 200, w: 40, h: 100 }, torso: { x: x(f), y: 240 }, footY: 300, source: 'detect', cost: 0 });
    const points = Array.from({ length: 51 }, (_, i) => at(2 * i)).filter((p) => p.frame < 40 || p.frame > 70);
    const manual = [55, 110, 120, 130, 140].map((frame) => ({ frame, x: x(frame) + 100, y: 240 }));
    const s = steadyTrack({ points, edits: { manual, deleted: [] }, frameTime: (f) => f / FPS, poses: [], k1: 0, width: W, height: H, slowMo: 1 })!;
    for (const f of [55, 110, 125, 140]) {
      const v = s.at(f / FPS)!;
      if (f !== 125) expect(v.seen).toBe(1);
      expect(v.box).toBeNull();
      expect(v.boxSeen).toBe(0);
    }
    expect(s.at(80 / FPS)).toMatchObject({ seen: 1, boxSeen: 1 });
  });

  it('a run shorter than the smoothing still starts at 0 and ends on the line: the final gap of a 10 m fly has a time', () => {
    const TF = 0.95;
    const fly: CurvePoint[] = Array.from({ length: 96 }, (_, i) => ({ t: i / 100, d: (10 * i) / 95 + 0.15 * Math.cos(i / 9), v: 10 / TF }));
    const s = steadyCurve(fly, 10);
    expect(s[0].d).toBeCloseTo(0, 9);
    expect(s[95].d).toBeCloseTo(10, 9);
    const gf: Ghost = { ...g, curve: s, distanceM: 10, finishTimeS: TF, startType: 'flying' };
    expect(gapAt(gf, 1, 10).timeS).toBeCloseTo(0.05, 9);
  });

  it('the gap stays what it was at the finish', () => {
    // Ghost 0.3 s faster. Left to run on, the runner "overtakes" it about a second after the line.
    const TR = T + 0.3;
    const runner = (t: number) => (t <= TR ? sampleCurve(clean, (t * T) / TR).d : 100 + 11 * (t - TR));
    for (const after of [0, 0.5, 1, 1.5, 4]) {
      const tg = gapMoment(TR + after, TR);
      const gap = gapAt(g, tg, runner(tg));
      expect(gap.timeS).toBeCloseTo(0.3, 6);
      expect(gap.runnerAhead).toBe(false);
    }
  });
});
