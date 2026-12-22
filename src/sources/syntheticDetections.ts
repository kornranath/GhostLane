// Ground-truth runner boxes and torso points from the synthetic scene, degraded to look like a real
// detector: pixel noise, per-frame jitter, occasional dropouts and false positives (brief §10). MediaPipe
// does not detect simple drawn figures, so these stand in for detection in the demo and in the M3 tests.

import type { Detection } from '../engine/tracker';
import { gaussian, mulberry32 } from '../engine/numeric';
import type { SyntheticScene } from './syntheticScene';

export interface DetectionNoise {
  /** σ of box edge / torso noise, in pixels at 720p. */
  noisePx: number;
  /** Probability that a runner is missed in a frame. */
  dropout: number;
  /** Probability of one spurious person box in a frame. */
  falsePositive: number;
  seed: number;
}

export const REALISTIC_NOISE: DetectionNoise = { noisePx: 1.0, dropout: 0.06, falsePositive: 0.04, seed: 1234 };

function colourHist(hex: string, rand: () => number): number[] {
  // 8-bin hue/brightness signature with noise; enough to tell two kit colours apart.
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const v = [r, g, b, (r + g + b) / 3, r - g, g - b, b - r, Math.max(r, g, b) - Math.min(r, g, b)].map((x) => Math.max(0.01, Math.abs(x) + 0.05 * rand()));
  const s = v.reduce((a, c) => a + c, 0);
  return v.map((x) => x / s);
}

/** Deterministic per-frame detections (same frame → same output). */
export function syntheticDetections(scene: SyntheticScene, frame: number, noise: DetectionNoise = REALISTIC_NOISE): Detection[] {
  const rand = mulberry32((noise.seed * 100003 + frame * 7919) >>> 0);
  const scale = scene.cfg.height / 720;
  const n = () => gaussian(rand) * noise.noisePx * scale;
  const out: Detection[] = [];
  const truth = scene.truthAt(frame);
  truth.forEach((t, i) => {
    if (rand() < noise.dropout) return;
    const spec = scene.cfg.runners[i];
    const box = { x: t.box.x + n(), y: t.box.y + n(), w: Math.max(2, t.box.w + n()), h: Math.max(4, t.box.h + n()) };
    if (box.x + box.w < 0 || box.x > scene.cfg.width) return;
    out.push({ box, score: 0.8 + 0.15 * rand(), torso: { x: t.torso.x + n(), y: t.torso.y + n() }, footY: t.footY + n(), hist: colourHist(spec.color, rand) });
  });
  if (rand() < noise.falsePositive) {
    const w = 15 + 30 * rand();
    out.push({ box: { x: rand() * scene.cfg.width, y: scene.cfg.height * (0.3 + 0.3 * rand()), w, h: w * 2.2 }, score: 0.5, hist: colourHist('#5b6170', rand) });
  }
  return out;
}
