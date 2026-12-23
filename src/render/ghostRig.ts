// Canvas renderers for the overlay. M2: pace line, calibration handles, loupe.
// All drawing takes a transform from video pixels to canvas CSS pixels.

import type { CalibrationLine } from '../types';
import type { LaneMark } from './groundGhost';
import type { ProjectedLine } from '../state/lines';

export interface ViewTransform {
  /** canvas CSS px = t + k · video px */
  k: number;
  tx: number;
  ty: number;
}

export const toScreen = (v: ViewTransform, p: { x: number; y: number }) => ({ x: v.tx + v.k * p.x, y: v.ty + v.k * p.y });
export const toVideo = (v: ViewTransform, p: { x: number; y: number }) => ({ x: (p.x - v.tx) / v.k, y: (p.y - v.ty) / v.k });

export interface PaceLineDraw {
  distanceM: number;
  color: string;
  label: string;
  /** e.g. "+0.85 m · +0.09 s" */
  gapText: string | null;
  /** Shorter text (metres only) for the arrow shown when the ghost is out of shot. */
  edgeText?: string | null;
  gapColor: string | null;
  opacity: number;
  heightM: number;
}

const POSTURE = 0.9;

function hexA(hex: string, a: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${a})`;
}

/** Pace line: glowing perspective-angled line across the lane, translucent vertical beam, floating pill. */
export function drawPaceLine(ctx: CanvasRenderingContext2D, view: ViewTransform, at: LaneMark, g: PaceLineDraw, post = false): { onScreen: boolean } {
  const n = toScreen(view, at.near);
  const f = toScreen(view, at.far);
  const b = toScreen(view, at.base);
  const W = ctx.canvas.clientWidth || ctx.canvas.width;
  const onScreen = b.x > -20 && b.x < W + 20;
  if (!onScreen || g.opacity <= 0) return { onScreen };
  const beamH = Math.max(24, g.heightM * POSTURE * at.pxPerM * view.k);
  ctx.save();
  ctx.globalAlpha = g.opacity;

  // Beam
  const beamW = Math.max(6, beamH * 0.12);
  const grad = ctx.createLinearGradient(0, b.y, 0, b.y - beamH * 1.15);
  grad.addColorStop(0, hexA(g.color, 0.45));
  grad.addColorStop(1, hexA(g.color, 0));
  ctx.fillStyle = grad;
  ctx.fillRect(b.x - beamW / 2, b.y - beamH * 1.15, beamW, beamH * 1.15);

  // Solid post: readable when the lane is only a few pixels wide (long shots from the stand).
  if (post) {
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x, b.y - beamH);
    ctx.strokeStyle = 'rgba(8,10,15,0.7)';
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.strokeStyle = g.color;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.fillStyle = g.color;
    ctx.beginPath();
    ctx.arc(b.x, b.y - beamH, 4.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Glowing line across the lane (extended a little beyond the lane edges).
  const ex = { x: f.x - n.x, y: f.y - n.y };
  const n2 = { x: n.x - ex.x * 0.35, y: n.y - ex.y * 0.35 };
  const f2 = { x: f.x + ex.x * 0.35, y: f.y + ex.y * 0.35 };
  ctx.lineCap = 'round';
  ctx.shadowColor = g.color;
  ctx.shadowBlur = 14;
  ctx.strokeStyle = hexA(g.color, 0.9);
  ctx.lineWidth = Math.max(3, beamW * 0.5);
  ctx.beginPath();
  ctx.moveTo(n2.x, n2.y);
  ctx.lineTo(f2.x, f2.y);
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(n2.x, n2.y);
  ctx.lineTo(f2.x, f2.y);
  ctx.stroke();

  // Pill
  const text = g.gapText ? `${g.label}  ${g.gapText}` : g.label;
  ctx.font = '600 12px ui-monospace, "JetBrains Mono", Menlo, monospace';
  const tw = ctx.measureText(text).width;
  const pw = tw + 18;
  const ph = 24;
  const px = Math.min(Math.max(4, b.x - pw / 2), W - pw - 4);
  const py = Math.max(4, b.y - beamH * 1.15 - ph - 6);
  ctx.fillStyle = 'rgba(8,10,15,0.82)';
  roundRect(ctx, px, py, pw, ph, 12);
  ctx.fill();
  ctx.strokeStyle = g.gapColor ?? g.color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = '#F3F6FC';
  ctx.textBaseline = 'middle';
  ctx.fillText(g.label, px + 9, py + ph / 2 + 0.5);
  if (g.gapText) {
    ctx.fillStyle = g.gapColor ?? g.color;
    ctx.fillText(g.gapText, px + 9 + ctx.measureText(`${g.label}  `).width, py + ph / 2 + 0.5);
  }
  ctx.restore();
  return { onScreen };
}

/** The ghost is out of shot: an arrow at the edge pointing to it, with the gap. */
export function drawEdgeArrow(ctx: CanvasRenderingContext2D, view: ViewTransform, edge: { x: number; y: number; angle: number }, g: PaceLineDraw) {
  if (g.opacity <= 0) return;
  const p = toScreen(view, edge);
  const W = ctx.canvas.clientWidth || ctx.canvas.width;
  ctx.save();
  ctx.globalAlpha = g.opacity;
  ctx.translate(p.x, p.y);
  ctx.rotate(edge.angle);
  ctx.beginPath();
  ctx.moveTo(12, 0);
  ctx.lineTo(-8, -10);
  ctx.lineTo(-3, 0);
  ctx.lineTo(-8, 10);
  ctx.closePath();
  ctx.strokeStyle = 'rgba(8,10,15,0.85)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = g.color;
  ctx.fill();
  ctx.restore();
  ctx.save();
  ctx.globalAlpha = g.opacity;
  ctx.font = '600 12px ui-monospace, "JetBrains Mono", Menlo, monospace';
  ctx.textBaseline = 'middle';
  const gap = g.edgeText ? `  ${g.edgeText}` : '';
  const w = ctx.measureText(g.label + gap).width + 18;
  const px = Math.min(Math.max(4, p.x + (Math.cos(edge.angle) >= 0 ? -w - 16 : 16)), W - w - 4);
  ctx.fillStyle = 'rgba(8,10,15,0.82)';
  roundRect(ctx, px, p.y - 12, w, 24, 12);
  ctx.fill();
  ctx.strokeStyle = g.gapColor ?? g.color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = '#F3F6FC';
  ctx.fillText(g.label, px + 9, p.y + 0.5);
  if (gap) {
    ctx.fillStyle = g.gapColor ?? g.color;
    ctx.fillText(gap, px + 9 + ctx.measureText(g.label).width, p.y + 0.5);
  }
  ctx.restore();
}

/** Placed lines as the solved camera sees them on this frame: thin, no handles (not editable here). */
export function drawProjectedLines(ctx: CanvasRenderingContext2D, view: ViewTransform, lines: readonly ProjectedLine[]) {
  ctx.save();
  ctx.strokeStyle = 'rgba(255,184,0,0.75)';
  ctx.fillStyle = '#FFB800';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([3, 4]);
  ctx.font = '600 11px ui-monospace, Menlo, monospace';
  ctx.textBaseline = 'bottom';
  for (const l of lines) {
    const n = toScreen(view, l.near);
    const f = toScreen(view, l.far);
    ctx.beginPath();
    ctx.moveTo(n.x, n.y);
    ctx.lineTo(f.x, f.y);
    ctx.stroke();
    ctx.setLineDash([]);
    outlined(ctx, `${l.distanceM} m`, f.x + 6, f.y - 2);
    ctx.setLineDash([3, 4]);
    ctx.lineWidth = 1.5;
  }
  ctx.restore();
}

/** Where the coach tapped the runner. */
export function drawSeed(ctx: CanvasRenderingContext2D, view: ViewTransform, at: { x: number; y: number }) {
  const s = toScreen(view, at);
  ctx.save();
  ctx.strokeStyle = '#00E5FF';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(s.x, s.y, 12, 0, Math.PI * 2);
  ctx.moveTo(s.x - 18, s.y);
  ctx.lineTo(s.x - 6, s.y);
  ctx.moveTo(s.x + 6, s.y);
  ctx.lineTo(s.x + 18, s.y);
  ctx.stroke();
  ctx.restore();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Text with a dark edge, readable over any picture. Uses the current fill colour. */
function outlined(ctx: CanvasRenderingContext2D, text: string, x: number, y: number) {
  ctx.save();
  ctx.strokeStyle = 'rgba(8,10,15,0.85)';
  ctx.lineWidth = 3;
  ctx.lineJoin = 'round';
  ctx.strokeText(text, x, y);
  ctx.restore();
  ctx.fillText(text, x, y);
}

export const HANDLE_RADIUS = 11;

/** @param stretchTo  while the second end is being chosen: the point under the finger (video pixels) */
export function drawCalibration(ctx: CanvasRenderingContext2D, view: ViewTransform, lines: readonly CalibrationLine[], active: number | null, stretchTo: { x: number; y: number } | null = null) {
  ctx.save();
  lines.forEach((l, i) => {
    if (!Number.isFinite(l.near.x)) return;
    const hot = i === active;
    const farPt = hot && stretchTo ? stretchTo : l.far;
    const whole = Number.isFinite(farPt.x);
    const n = toScreen(view, l.near);
    const f = whole ? toScreen(view, farPt) : n;
    ctx.strokeStyle = hot ? '#00E5FF' : 'rgba(255,184,0,0.95)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(n.x, n.y);
    ctx.lineTo(f.x, f.y);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const [p, filled] of [
      [n, true],
      [f, false],
    ] as const) {
      if (!filled && !whole) continue;
      ctx.beginPath();
      ctx.arc(p.x, p.y, HANDLE_RADIUS, 0, Math.PI * 2);
      ctx.fillStyle = filled ? 'rgba(255,184,0,0.35)' : 'rgba(8,10,15,0.5)';
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 1.5, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
    }
    ctx.font = '600 11px ui-monospace, Menlo, monospace';
    ctx.fillStyle = '#FFB800';
    ctx.textBaseline = 'bottom';
    outlined(ctx, whole ? `${l.distanceM} m` : `${l.distanceM} m · tap the other end`, f.x + 14, f.y - 4);
  });
  ctx.restore();
}

/** Magnifier loupe: a zoomed view of the frame around a video-pixel point, drawn near the finger. */
export function drawLoupe(ctx: CanvasRenderingContext2D, source: CanvasImageSource, view: ViewTransform, at: { x: number; y: number }, zoom = 4) {
  const W = ctx.canvas.clientWidth;
  const r = 56;
  const s = toScreen(view, at);
  // Place above the finger, or below if near the top edge.
  let cx = s.x;
  let cy = s.y - r - 36;
  if (cy - r < 4) cy = s.y + r + 36;
  cx = Math.min(Math.max(r + 4, cx), W - r - 4);
  const srcR = r / (view.k * zoom);
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.closePath();
  ctx.fillStyle = '#000';
  ctx.fill();
  ctx.clip();
  try {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, at.x - srcR, at.y - srcR, srcR * 2, srcR * 2, cx - r, cy - r, r * 2, r * 2);
  } catch {
    /* source not ready */
  }
  ctx.strokeStyle = '#00E5FF';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cx - 10, cy);
  ctx.lineTo(cx + 10, cy);
  ctx.moveTo(cx, cy - 10);
  ctx.lineTo(cx, cy + 10);
  ctx.stroke();
  ctx.restore();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = '#00E5FF';
  ctx.lineWidth = 2;
  ctx.stroke();
}

// ---------------- Tracking overlay (M3) ----------------

export interface TrackDraw {
  boxes: { box: { x: number; y: number; w: number; h: number }; color: string; label?: string }[];
  /** Torso keyframes of the active runner, in video pixels. */
  path: { x: number; y: number; manual: boolean }[];
  /** Torso point at the current frame (interpolated), if inside the tracked range. */
  current: { x: number; y: number; manual: boolean; /** Not seen around this moment: filled in between. */ guessed?: boolean } | null;
  editable: boolean;
}

export function drawTracking(ctx: CanvasRenderingContext2D, v: ViewTransform, t: TrackDraw): void {
  ctx.save();
  for (const b of t.boxes) {
    const p0 = toScreen(v, { x: b.box.x, y: b.box.y });
    const p1 = toScreen(v, { x: b.box.x + b.box.w, y: b.box.y + b.box.h });
    ctx.strokeStyle = b.color;
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
    ctx.setLineDash([]);
    if (b.label) {
      ctx.font = '600 11px system-ui, sans-serif';
      const w = ctx.measureText(b.label).width + 10;
      ctx.fillStyle = 'rgba(0,0,0,0.7)';
      ctx.fillRect(p0.x, p0.y - 18, w, 16);
      ctx.fillStyle = b.color;
      ctx.fillText(b.label, p0.x + 5, p0.y - 6);
    }
  }
  ctx.globalAlpha = t.editable ? 0.95 : 0.55;
  for (const p of t.path) {
    const s = toScreen(v, p);
    if (p.manual) {
      ctx.fillStyle = '#FFB800';
      ctx.fillRect(s.x - 3, s.y - 3, 6, 6);
    } else {
      ctx.fillStyle = '#00E5FF';
      ctx.beginPath();
      ctx.arc(s.x, s.y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  if (t.current) {
    const s = toScreen(v, t.current);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = t.current.manual ? '#FFB800' : t.current.guessed ? '#8B95A9' : '#F3F6FC';
    ctx.lineWidth = 2;
    if (t.current.guessed) {
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.fillStyle = '#FFB800';
      outlined(ctx, 'not seen here · est.', s.x + 16, s.y - 8);
      ctx.setLineDash([3, 3]);
    }
    ctx.beginPath();
    ctx.arc(s.x, s.y, t.editable ? 9 : 6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(s.x - 14, s.y);
    ctx.lineTo(s.x + 14, s.y);
    ctx.moveTo(s.x, s.y - 14);
    ctx.lineTo(s.x, s.y + 14);
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.restore();
}
