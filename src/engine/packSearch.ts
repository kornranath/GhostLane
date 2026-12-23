// Where to look for the pack in the next frame. The detector only sees small, distant runners when it is given
// small windows, and a window per person per frame is too slow, so the pack is covered with as few as possible.
// Runners are told from spectators by moving against the background, which the camera path makes measurable.

import type { Box, Detection } from './tracker';

interface Person {
  /** Centre of the box and its height, in the current frame. */
  x: number;
  y: number;
  h: number;
  /** Speed against the background, body heights per second. */
  vx: number;
  vy: number;
  seen: number;
  lastT: number;
  /** Has moved like a runner: stays true (they stand still again in the blocks when going back in time). */
  runner: boolean;
}

/** Run at least this fast against the background, body heights per second (about 2 m/s). */
const RUNNING = 1.1;
/** A runner nobody has seen for this long is no longer looked for closely. */
const KEEP_S = 1;

/** Pack speed below which people still stand or have just left the blocks. */
const AT_SPEED = 4;
const VX = 11;
const VY = 3;
const STEP = 0.5;

export class PackWatch {
  private people: Person[] = [];
  /** Last frame's readings, carried along with the background, and votes for the speed most of them share. */
  private before: { x: number; y: number; h: number }[] = [];
  private dt = 0;
  private votes = new Float64Array((2 * VX) / STEP + 1);
  private votesY = new Float64Array(this.votes.length);
  private pairs = 0;
  /** Speed shared by the pack against the background (body heights per second); 0 while they stand. */
  private pace = { x: 0, y: 0 };
  private readonly t0: number;
  private tap: Person;
  private t: number;

  constructor(seed: Box, t: number) {
    this.t = t;
    this.t0 = t;
    this.tap = { x: seed.x + seed.w / 2, y: seed.y + seed.h / 2, h: seed.h, vx: 0, vy: 0, seen: 1, lastT: t, runner: false };
    this.people = [this.tap];
  }

  /** Move everybody to time t with the background (`map`, `zoom`) plus their own speed. */
  advance(t: number, map: (x: number, y: number) => { x: number; y: number }, zoom: number) {
    const dt = Math.abs(t - this.t);
    this.t = t;
    this.dt = dt;
    for (const b of this.before) {
      const q = map(b.x, b.y);
      b.x = q.x;
      b.y = q.y;
      b.h *= zoom;
    }
    for (const p of this.people) {
      if (this.age(p) < 0.15 || (p !== this.tap && !p.runner)) continue;
      p.vx = this.pace.x;
      p.vy = this.pace.y;
    }
    for (const p of this.people) {
      const q = map(p.x, p.y);
      p.h *= zoom;
      p.x = q.x + p.vx * p.h * dt;
      p.y = q.y + p.vy * p.h * dt;
    }
  }

  private age(p: Person, t = this.t) {
    return Math.abs(t - p.lastT);
  }

  /** Runners all run the same way at much the same speed: find it from all readings together, whoever is who. */
  private vote(dets: readonly Detection[]) {
    if (this.before.length && this.dt > 0) {
      const keep = Math.exp(-this.dt / 0.3);
      for (let k = 0; k < this.votes.length; k++) {
        const v = k * STEP - VX;
        let n = 0;
        let vy = 0;
        for (const b of this.before) {
          let near = 0;
          let at = 0;
          for (const d of dets) {
            const ex = (d.box.x + d.box.w / 2 - b.x) / b.h - v * this.dt;
            const ey = (d.box.y + d.box.h / 2 - b.y) / b.h;
            if (Math.abs(ey) > 0.12 + VY * this.dt || Math.abs(Math.log(d.box.h / b.h)) > 0.25) continue;
            const g = Math.exp(-((ex / 0.07) ** 2));
            if (g > near) {
              near = g;
              at = ey / this.dt;
            }
          }
          n += near;
          vy += near * at;
        }
        this.votes[k] = keep * this.votes[k] + n;
        this.votesY[k] = keep * this.votesY[k] + vy;
      }
      this.pairs = keep * this.pairs + 1;
      // Speed changes gradually: a jump is more likely one runner taken for the next.
      const trust = (k: number) => this.votes[k] * (this.pace.x ? Math.exp(-(((k * STEP - VX - this.pace.x) / 3) ** 2)) : 1);
      let best = -1;
      for (let k = 0; k < this.votes.length; k++) {
        if (Math.abs(k * STEP - VX) > RUNNING && (best < 0 || trust(k) > trust(best))) best = k;
      }
      const chance = [...this.votes].sort((a, b) => a - b)[this.votes.length >> 1];
      if (this.pairs > 2.5 && this.votes[best] > Math.max(1.2 * this.pairs, 1.5 * chance))
        this.pace = { x: best * STEP - VX, y: clamp(this.votesY[best] / this.votes[best], VY) };
      else if (this.pairs > 2.5 && this.votes[best] < 0.6 * this.pairs) this.pace = { x: 0, y: 0 };
    }
    this.before = dets.map((d) => ({ x: d.box.x + d.box.w / 2, y: d.box.y + d.box.h / 2, h: d.box.h }));
  }

  /**
   * Search windows for the current frame. The camera follows the race, so a runner may be anywhere across the
   * picture: large windows cover its whole width at the height where the pack runs. Smaller ones where runners are
   * known: a body that one crop splits or fuses often comes out right in the other.
   */
  windows(width: number, height: number): Box[] {
    const inView = (p: Person) => p.x > -0.5 * p.h && p.x < width + 0.5 * p.h && p.y > -0.5 * p.h && p.y < height + 0.5 * p.h;
    const runners = this.people.filter((p) => p.runner && inView(p));
    const fresh = runners.filter((p) => this.age(p) < 0.4);
    const guide = fresh.length ? fresh : inView(this.tap) ? [this.tap] : runners;
    if (!guide.length) return [];
    const h = [...guide].map((p) => p.h).sort((x, y) => x - y)[guide.length >> 1];
    // In the blocks and the first strides nobody counts as a runner yet, and people are bent double.
    const slow = Math.hypot(this.pace.x, this.pace.y) < AT_SPEED;
    // Near the tap only one person's height in the picture is known; the other lanes are higher and lower.
    const early = Math.abs(this.t - this.t0) < 0.5 || fresh.length < 2;
    const out = cover(guide, h, 2.7 * h, 0, width, early ? 0.9 : slow ? 0.45 : 0.15);
    if (!slow) for (const [x0, x1] of stretches(runners, 1.9 * h)) out.push(...cover(runners.filter((p) => p.x >= x0 && p.x <= x1), h, 1.9 * h, Math.max(0, x0 - 0.6 * h), Math.min(width, x1 + 0.6 * h), 0));
    return out;
  }

  /** Spectators and officials, once the pack is at speed: no need to look at their bodies closely. */
  bystanders(): Box[] {
    if (Math.hypot(this.pace.x, this.pace.y) < AT_SPEED) return [];
    return this.people
      .filter((p) => !p.runner && p !== this.tap && p.seen >= 4 && this.age(p) < 0.25 && Math.hypot(p.vx, p.vy) < 0.5 * RUNNING)
      .map((p) => ({ x: p.x - 0.2 * p.h, y: p.y - 0.5 * p.h, w: 0.4 * p.h, h: p.h }));
  }

  /** What was found in those windows. */
  update(dets: readonly Detection[]) {
    this.vote(dets);
    const known = this.pace.x !== 0;
    const pairs: { p: Person; d: Detection; e: number }[] = [];
    for (const p of this.people) {
      const age = Math.abs(this.t - p.lastT);
      for (const d of dets) {
        const dx = (d.box.x + d.box.w / 2 - p.x) / p.h;
        const dy = (d.box.y + d.box.h / 2 - p.y) / p.h;
        // Somebody seen once stands still or runs with the others.
        const e = p.seen === 1 && known ? Math.min(Math.hypot(dx, dy), Math.hypot(dx - this.pace.x * age, dy - this.pace.y * age)) : Math.hypot(dx, dy);
        if (e < (p.seen < 3 && !known ? 0.15 + 8 * age : 0.25 + 0.8 * age) && Math.abs(Math.log(d.box.h / p.h)) < 0.35) pairs.push({ p, d, e });
      }
    }
    pairs.sort((a, b) => a.e - b.e);
    const donePeople = new Set<Person>();
    const doneDets = new Set<Detection>();
    for (const { p, d } of pairs) {
      if (donePeople.has(p) || doneDets.has(d)) continue;
      donePeople.add(p);
      doneDets.add(d);
      const dt = Math.max(1e-3, Math.abs(this.t - p.lastT));
      const ex = (d.box.x + d.box.w / 2 - p.x) / p.h;
      const ey = (d.box.y + d.box.h / 2 - p.y) / p.h;
      const a = Math.max(0.6, 1 / p.seen);
      p.x += a * ex * p.h;
      p.y += a * ey * p.h;
      const b = Math.max(0.15, 1 / p.seen);
      p.vx = clamp(p.vx + (b * ex) / dt, VX);
      p.vy = clamp(p.vy + (b * ey) / dt, 4);
      p.h *= Math.exp(0.2 * Math.log(d.box.h / p.h));
      p.seen++;
      p.lastT = this.t;
      // Neighbours run at nearly the same speed: lean on it, one body is easily read a little off.
      if (this.pace.x) p.vx += 0.1 * (this.pace.x - p.vx);
      if (p.seen >= 8 && Math.hypot(p.vx, p.vy) > RUNNING) p.runner = true;
    }
    for (const d of dets) {
      if (doneDets.has(d) || d.score < 0.35) continue;
      const x = d.box.x + d.box.w / 2;
      const y = d.box.y + d.box.h / 2;
      if (this.people.some((p) => Math.hypot(p.x - x, p.y - y) < 0.2 * p.h)) continue;
      this.people.push({ x, y, h: d.box.h, vx: 0, vy: 0, seen: 1, lastT: this.t, runner: false });
    }
    this.people = this.people.filter((p) => p === this.tap || Math.abs(this.t - p.lastT) < (p.runner ? KEEP_S : 0.25));
  }
}

const clamp = (v: number, m: number) => Math.max(-m, Math.min(m, v));

/** Runners close enough together to be searched as one stretch. */
function stretches(people: readonly { x: number }[], gap: number): [number, number][] {
  const out: [number, number][] = [];
  for (const x of people.map((p) => p.x).sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && x - last[1] < gap) last[1] = x;
    else out.push([x, x]);
  }
  return out;
}

/** Square windows of size z from x0 to x1 at the height of the people nearest each, overlapping so that everybody
 *  is whole in one of them. `slack`: extra height either way, in body heights. */
function cover(people: readonly { x: number; y: number }[], h: number, z: number, x0: number, x1: number, slack: number): Box[] {
  const out: Box[] = [];
  const cols = x1 - x0 <= z ? 1 : Math.ceil((x1 - x0 - z) / (z - 0.8 * h)) + 1;
  for (let i = 0; i < cols; i++) {
    const x = cols === 1 ? (x0 + x1 - z) / 2 : x0 + (i * (x1 - x0 - z)) / (cols - 1);
    const here = people.filter((p) => p.x > x && p.x < x + z);
    const near = [...people].sort((a, b) => Math.abs(a.x - x - z / 2) - Math.abs(b.x - x - z / 2)).slice(0, 2);
    const ys = [...here, ...near].map((p) => p.y);
    const lo = Math.min(...ys) - (0.65 + slack) * h;
    const hi = Math.max(...ys) + (0.65 + slack) * h;
    const rows = hi - lo <= z ? 1 : Math.ceil((hi - lo - z) / (z - 1.15 * h)) + 1;
    for (let j = 0; j < rows; j++) out.push({ x, y: rows === 1 ? (lo + hi - z) / 2 : lo + (j * (hi - lo - z)) / (rows - 1), w: z, h: z });
  }
  return out;
}
