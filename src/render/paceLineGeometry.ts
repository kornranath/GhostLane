// M2 tripod ghost placement: coach-tapped calibration lines → screen geometry of a pace line at any
// track distance. Pure (no DOM). Each calibration line is a segment along a painted line across the
// runner's lane (near end, far end). The near ends and the far ends each lie on a straight line in
// the image (projections of the lane edges), so: x(s) from a 1D projective map per edge (exact with
// 3 lines, linear with 2), and y from the straight image line through that edge's points.

import type { CalibrationLine } from '../types';
import { fitProjective1D, type Projective1D } from '../engine/cameraModel';

export interface PaceLineGeometry {
  kind: 'linear' | 'projective';
  near: Projective1D;
  far: Projective1D;
  /** Screen points of the pace line at track distance s (video pixels). */
  at(s: number): { near: { x: number; y: number }; far: { x: number; y: number }; base: { x: number; y: number }; pxPerM: number };
  /** Track distance seen at a screen x along the near edge. */
  sAtX(x: number): number;
}

function lineFit(points: { x: number; y: number }[]): (x: number) => number {
  const n = points.length;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const p of points) {
    sxx += (p.x - mx) ** 2;
    sxy += (p.x - mx) * (p.y - my);
  }
  const b = sxx > 1e-9 ? sxy / sxx : 0;
  return (x) => my + b * (x - mx);
}

export function buildPaceLineGeometry(lines: readonly CalibrationLine[]): PaceLineGeometry | null {
  const valid = lines.filter((l) => Number.isFinite(l.distanceM) && Number.isFinite(l.near.x) && Number.isFinite(l.far.x));
  const distinct = new Set(valid.map((l) => l.distanceM));
  if (distinct.size < 2) return null;
  const near = fitProjective1D(valid.map((l) => ({ s: l.distanceM, x: l.near.x })));
  const far = fitProjective1D(valid.map((l) => ({ s: l.distanceM, x: l.far.x })));
  const nearY = lineFit(valid.map((l) => l.near));
  const farY = lineFit(valid.map((l) => l.far));
  return {
    kind: near.kind === 'projective' && far.kind === 'projective' ? 'projective' : 'linear',
    near,
    far,
    at(s) {
      const xn = near.toX(s);
      const xf = far.toX(s);
      const n = { x: xn, y: nearY(xn) };
      const f = { x: xf, y: farY(xf) };
      return { near: n, far: f, base: { x: 0.5 * (n.x + f.x), y: 0.5 * (n.y + f.y) }, pxPerM: 0.5 * (near.pxPerM(s) + far.pxPerM(s)) };
    },
    sAtX: (x) => near.toS(x),
  };
}
