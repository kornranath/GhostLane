// Canvas renderers for the overlay. M2: pace line, calibration handles, loupe.
// All drawing takes a transform from video pixels to canvas CSS pixels.

import { drawFigure, figurePoint, figurePose, type Stance } from './ghostFigure';
import type { CalibrationLine } from '../types';
import { HALF_LANE_M, smoothstep, softClamp, type EdgeArrow, type GhostPlacement, type LaneMark } from './groundGhost';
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
  /** Clock and speed are shown at the top of the stage and would cover the label: it stays below them. */
  underHud?: boolean;
  /** Several ghosts: their labels lie above each other, so that they can be read when the ghosts are close together. */
  row?: number;
  rows?: number;
  /** Draw the ghost as a runner's figure instead of a post (moving camera and track views). */
  figure?: boolean;
  /** A start from blocks: the figure starts crouched. */
  blocks?: boolean;
}

const POSTURE = 0.9;

/** Where the readouts at the top end, CSS px (App.tsx: hud-clock, speed); on narrow screens (Tailwind's max-sm) the clock is one row. */
const HUD_BOTTOM = 80;
const HUD_BOTTOM_NARROW = 50;
const NARROW = 640;

function hexA(hex: string, a: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${a})`;
}

const LABEL_FONT = '600 12px ui-monospace, "JetBrains Mono", Menlo, monospace';
const LABEL_H = 24;
const ROW_H = LABEL_H + 4;

/** Small pictures of labels, by what they show. */
const sprites = new Map<string, HTMLCanvasElement>();

/**
 * Draws a label with its top left corner at (x, y), at fractions of a pixel. Browsers put letters on whole pixels, so text
 * written straight onto the overlay hops while the ghost beside it glides; a small picture of the text does not.
 */
function drawSprite(ctx: CanvasRenderingContext2D, key: string, w: number, h: number, x: number, y: number, paint: (c: CanvasRenderingContext2D) => void) {
  if (typeof document === 'undefined') {
    ctx.save();
    ctx.translate(x, y);
    paint(ctx);
    ctx.restore();
    return;
  }
  const PAD = 3;
  // Twice the resolution of the screen: stays sharp between two pixels.
  const res = 2 * Math.max(1, ctx.getTransform().a);
  const id = `${res}|${key}`;
  let c = sprites.get(id);
  if (!c) {
    c = document.createElement('canvas');
    c.width = Math.ceil((w + 2 * PAD) * res);
    c.height = Math.ceil((h + 2 * PAD) * res);
    const q = c.getContext('2d')!;
    q.scale(res, res);
    q.translate(PAD, PAD);
    paint(q);
    if (sprites.size >= 64) sprites.delete(sprites.keys().next().value!);
    sprites.set(id, c);
  }
  ctx.drawImage(c, x - PAD, y - PAD, c.width / res, c.height / res);
}

function pillWidth(ctx: CanvasRenderingContext2D, label: string, gap: string | null): number {
  ctx.font = LABEL_FONT;
  return ctx.measureText(gap ? `${label}  ${gap}` : label).width + 18;
}

function drawPill(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, g: PaceLineDraw, gap: string | null) {
  const edge = g.gapColor ?? g.color;
  drawSprite(ctx, `pill|${w}|${g.label}|${gap}|${edge}|${g.color}`, w, LABEL_H, x, y, (c) => {
    c.font = LABEL_FONT;
    c.fillStyle = 'rgba(8,10,15,0.82)';
    roundRect(c, 0, 0, w, LABEL_H, 3);
    c.fill();
    c.fillStyle = g.color;
    c.fillRect(0, 0, 3, LABEL_H);
    c.textBaseline = 'middle';
    c.fillStyle = '#F3F6FC';
    c.fillText(g.label, 9, LABEL_H / 2 + 0.5);
    if (gap) {
      c.fillStyle = edge;
      c.fillText(gap, 9 + c.measureText(`${g.label}  `).width, LABEL_H / 2 + 0.5);
    }
  });
}

/** The ghost through a moving camera: mark on the track, arrow at the edge, or one turning into the other. */
export function drawGhost(ctx: CanvasRenderingContext2D, view: ViewTransform, p: GhostPlacement, g: PaceLineDraw) {
  if (p.kind === 'none') return;
  const leaving = p.kind === 'edge' ? 1 : p.leaving;
  // Also just outside the picture: the ends of the line and its glow reach further than the lane.
  if (p.at) drawPaceLine(ctx, view, p.at, g, true, 1 - leaving);
  const arrow = p.kind === 'edge' ? p : p.edge;
  if (arrow && leaving > 0) drawEdgeArrow(ctx, view, arrow, { ...g, opacity: g.opacity * leaving });
}

/**
 * Pace line: perspective-angled line across the lane, translucent vertical beam, floating pill.
 * @param post  moving camera: a solid post as well; the caller says how visible the pill is (pillOpacity)
 */
export function drawPaceLine(ctx: CanvasRenderingContext2D, view: ViewTransform, at: LaneMark, g: PaceLineDraw, post = false, pillOpacity = 1): { onScreen: boolean } {
  const n = toScreen(view, at.near);
  const f = toScreen(view, at.far);
  const b = toScreen(view, at.base);
  const W = ctx.canvas.clientWidth || ctx.canvas.width;
  const H = ctx.canvas.clientHeight || ctx.canvas.height;
  const M = 80; // reach of the glow and of the line's ends
  const xs = [n.x, f.x, b.x];
  const onScreen = Math.max(...xs) > -M && Math.min(...xs) < W + M && Math.max(n.y, f.y, b.y) > -M && b.y - 1.15 * g.heightM * at.pxPerM * view.k < H + M;
  if (!onScreen || g.opacity <= 0) return { onScreen };
  const beamH = Math.max(24, g.heightM * POSTURE * at.pxPerM * view.k);
  ctx.save();
  ctx.globalAlpha = g.opacity;

  // Beam and post lean as an upright thing does in this view, so that they run through a torso at the same distance.
  const lean = at.lean ?? 0;
  ctx.save();
  ctx.transform(1, 0, -lean, 1, lean * b.y, 0);
  // Beam (not behind a figure, which it would wash out)
  const beamW = Math.max(6, beamH * 0.12);
  const grad = ctx.createLinearGradient(0, b.y, 0, b.y - beamH * 1.15);
  grad.addColorStop(0, hexA(g.color, 0.45));
  grad.addColorStop(1, hexA(g.color, 0));
  ctx.fillStyle = grad;
  if (!g.figure) ctx.fillRect(b.x - beamW / 2, b.y - beamH * 1.15, beamW, beamH * 1.15);

  // The figure heads where the lane goes: its forward step is a body height of ground along the lane, as seen here. A
  // level step is never seen much longer than an upright one, so a poor camera solve cannot stretch the figure far.
  const figureH = Math.max(8, g.heightM * at.pxPerM * view.k);
  const fwd = at.forward ?? { x: at.pxPerM, y: 0 };
  const scale = Math.min(figureH / Math.max(1e-6, at.pxPerM), (1.3 * figureH) / Math.max(1e-6, Math.hypot(fwd.x, fwd.y)));
  // Across the lane: its two edges, away from the camera. Without them (a tripod line) the figure is seen from the side.
  const across = Math.hypot(f.x - n.x, f.y - n.y);
  const side = across > 0 ? Math.min(figureH, (across * g.heightM) / (2 * HALF_LANE_M)) / across : 0;
  const stance: Stance = { fx: fwd.x * scale, fy: fwd.y * scale, lean, sx: (f.x - n.x) * side, sy: (f.y - n.y) * side };

  // Solid post: readable when the lane is only a few pixels wide (long shots from the stand).
  if (!g.figure && post) {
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

  ctx.restore();
  if (g.figure) drawFigure(ctx, b.x, b.y, figureH, stance, g.distanceM, g.color, g.blocks);

  // The line across the lane, from edge to edge and no further: beyond them it looks like the neighbour's ghost too.
  ctx.lineCap = 'butt';
  const lineW = Math.max(3, beamW * 0.5);
  ctx.beginPath();
  ctx.moveTo(n.x, n.y);
  ctx.lineTo(f.x, f.y);
  if (!g.figure) {
    ctx.strokeStyle = 'rgba(8,10,15,0.8)';
    ctx.lineWidth = lineW + 2;
    ctx.stroke();
  }
  ctx.strokeStyle = g.color;
  ctx.lineWidth = g.figure ? 1.5 : lineW;
  ctx.globalAlpha = g.opacity * (g.figure ? 0.5 : 1);
  ctx.stroke();
  ctx.globalAlpha = g.opacity;

  // Pill: kept inside the picture, and faded out as its ghost leaves it.
  const alpha = g.opacity * (post ? pillOpacity : smoothstep(-20, 0, Math.min(b.x, W - b.x)));
  if (alpha > 0) {
    const pw = pillWidth(ctx, g.label, g.gapText);
    const row = g.row ?? 0;
    const top = (!g.underHud ? 4 : W < NARROW ? HUD_BOTTOM_NARROW : HUD_BOTTOM) + ((g.rows ?? 1) - 1) * ROW_H;
    ctx.globalAlpha = alpha;
    // A post carries its tag above its tip; a figure just above its head, which is low in the blocks.
    const head = g.figure ? figurePose(g.distanceM, g.blocks).head : null;
    const headAt = head && figurePoint([head[0], head[1] + 0.07], b.x, b.y, figureH, stance);
    const tip = headAt ? { x: headAt[0], y: headAt[1] } : { x: b.x + lean * beamH * 1.15, y: b.y - beamH * 1.15 };
    const wanted = tip.y - LABEL_H - (head ? 10 : 6);
    const y = softClamp(wanted, top, H, 20) - row * ROW_H;
    const x = softClamp(tip.x - pw / 2, 4, W - pw - 4, 40);
    if (head && Math.abs(y - wanted) < 8) {
      ctx.fillStyle = g.color;
      ctx.fillRect(tip.x - 0.5, y + LABEL_H, 1, tip.y - y - LABEL_H);
    }
    drawPill(ctx, x, y, pw, g, g.gapText);
  }
  ctx.restore();
  return { onScreen };
}

/** The ghost is out of shot: an arrow at the edge pointing to it, with the gap. */
export function drawEdgeArrow(ctx: CanvasRenderingContext2D, view: ViewTransform, edge: EdgeArrow, g: PaceLineDraw) {
  if (g.opacity <= 0) return;
  const at = toScreen(view, edge);
  const p = { x: at.x, y: at.y + (g.row ?? 0) * ROW_H };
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
  // The pill sits behind the arrow: beside it, or above/below it while the arrow points nearly straight down or up.
  const w = pillWidth(ctx, g.label, g.edgeText ?? null);
  const side = 2 * smoothstep(-0.5, 0.5, Math.cos(edge.angle)) - 1;
  const x = p.x - w / 2 - side * (w / 2 + 16);
  const y = p.y - LABEL_H / 2 - Math.sign(Math.sin(edge.angle)) * (1 - side * side) * (LABEL_H / 2 + 16);
  drawPill(ctx, softClamp(x, 4, W - w - 4, 20), y, w, g, g.edgeText ?? null);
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
  /** opacity: 1 where the runner was seen, fading out into gaps. */
  boxes: { box: { x: number; y: number; w: number; h: number }; color: string; label?: string; opacity: number }[];
  /** Torso keyframes of the active runner, in video pixels of the frame shown. */
  path: { x: number; y: number; manual: boolean; opacity: number }[];
  /** Torso point at the current frame (interpolated), if inside the tracked range. */
  current: { x: number; y: number; manual: boolean; /** 1: seen around this moment. 0: filled in between. */ seen: number; opacity: number } | null;
  editable: boolean;
}

const TAG_FONT = '600 11px system-ui, sans-serif';

export function drawTracking(ctx: CanvasRenderingContext2D, v: ViewTransform, t: TrackDraw): void {
  ctx.save();
  for (const b of t.boxes) {
    if (b.opacity <= 0) continue;
    const p0 = toScreen(v, { x: b.box.x, y: b.box.y });
    const p1 = toScreen(v, { x: b.box.x + b.box.w, y: b.box.y + b.box.h });
    ctx.strokeStyle = b.color;
    ctx.globalAlpha = 0.9 * b.opacity;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
    ctx.setLineDash([]);
    if (b.label) {
      const { label, color } = b;
      ctx.font = TAG_FONT;
      const w = ctx.measureText(label).width + 10;
      drawSprite(ctx, `tag|${label}|${color}`, w, 16, p0.x, p0.y - 18, (c) => {
        c.font = TAG_FONT;
        c.fillStyle = 'rgba(0,0,0,0.7)';
        c.fillRect(0, 0, w, 16);
        c.fillStyle = color;
        c.fillText(label, 5, 12);
      });
    }
  }
  for (const p of t.path) {
    ctx.globalAlpha = (t.editable ? 0.95 : 0.55) * p.opacity;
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
    const r = t.editable ? 9 : 6;
    const cross = (color: string, opacity: number) => {
      if (opacity <= 0) return;
      ctx.globalAlpha = opacity;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(s.x - 14, s.y);
      ctx.lineTo(s.x + 14, s.y);
      ctx.moveTo(s.x, s.y - 14);
      ctx.lineTo(s.x, s.y + 14);
      ctx.lineWidth = 1;
      ctx.stroke();
    };
    const { manual, opacity } = t.current;
    const seen = manual ? 1 : t.current.seen;
    cross(manual ? '#FFB800' : '#F3F6FC', opacity * seen);
    if (seen < 1) {
      ctx.setLineDash([3, 3]);
      cross('#8B95A9', opacity * (1 - seen));
      ctx.setLineDash([]);
      drawSprite(ctx, 'not-seen', 130, 18, s.x + 16, s.y - 20, (c) => {
        c.font = TAG_FONT;
        c.fillStyle = '#FFB800';
        outlined(c, 'not seen here · est.', 0, 12);
      });
    }
  }
  ctx.restore();
}
