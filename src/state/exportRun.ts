// A result as a table for a spreadsheet, or as a picture to share. Made on the device; nothing is uploaded.

import type { CurvePoint, EventKey } from '../types';
import { eventLabel } from '../types';
import type { Split } from '../engine/kinematics';

export interface ExportedRun {
  name: string;
  event: EventKey;
  recordedAt: number;
  timeText: string;
  uncertaintyText: string;
  totalTimeS: number;
  uncertaintyS: number;
  /** 'tracked', 'model est.', … */
  basis: string;
  confidence: string;
  curve: readonly CurvePoint[];
  splits: readonly Split[];
  peakMps: number;
  windMps?: number;
  isPR?: boolean;
}

/** Quotes where needed; a leading = + - @ would be run as a formula by spreadsheets, so text gets an apostrophe. */
const cell = (v: string | number) => {
  if (typeof v === 'number') return String(v);
  const s = /^[=+\-@\t]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export function runCsv(r: ExportedRun): string {
  const f = (x: number, n = 3) => Number(x.toFixed(n));
  const rows: (string | number)[][] = [
    ['Athlete', r.name],
    ['Event', eventLabel(r.event)],
    ['Date', new Date(r.recordedAt).toISOString().slice(0, 10)],
    ['Time (s)', f(r.totalTimeS)],
    ['Uncertainty (s)', f(r.uncertaintyS)],
    ['Timed from', r.event.startType === 'flying' ? 'fly line' : 'first movement (reaction time not included)'],
    ...(r.windMps === undefined ? [] : [['Wind (m/s)', r.windMps]]),
    ['Splits and speeds', `${r.basis}, confidence ${r.confidence}`],
    [],
    ['Distance (m)', 'Time (s)', 'Split (s)', 'Speed (m/s)'],
    ...r.splits.map((s) => [s.distanceM, f(s.timeS), f(s.segmentS), f(s.segmentSpeedMps, 2)]),
    [],
    ['t (s)', 'Distance (m)', 'Speed (m/s)'],
    ...r.curve.filter((_, i) => i % 10 === 0 || i === r.curve.length - 1).map((p) => [f(p.t, 2), f(p.d, 2), f(p.v, 2)]),
  ];
  return rows.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** A name that is safe in every file system. */
export const fileNameFor = (r: Pick<ExportedRun, 'event' | 'timeText' | 'recordedAt'>, ending: string) =>
  `ghostlane-${eventLabel(r.event)}-${r.timeText}-${new Date(r.recordedAt).toISOString().slice(0, 10)}.${ending}`.replace(/[^\w.-]+/g, '-');

const W = 1080;
const H = 1350;

/** Draws the result card (1080 × 1350). */
export function drawCard(ctx: CanvasRenderingContext2D, r: ExportedRun, showName: boolean) {
  const sans = '"Inter Variable", Inter, system-ui, sans-serif';
  const mono = '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace';
  const head = '"Barlow Condensed", "Arial Narrow", sans-serif';
  ctx.fillStyle = '#080A0F';
  ctx.fillRect(0, 0, W, H);
  // Lanes running away to the right.
  ctx.save();
  ctx.lineWidth = 3;
  for (let i = 0; i < 9; i++) {
    const g = ctx.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, 'rgba(0,229,255,0)');
    g.addColorStop(1, `rgba(0,229,255,${0.05 + 0.02 * i})`);
    ctx.strokeStyle = g;
    ctx.beginPath();
    ctx.moveTo(0, 60 + i * 74);
    ctx.lineTo(W, -120 + i * 46);
    ctx.stroke();
  }
  ctx.restore();
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#00E5FF';
  ctx.font = `italic 700 44px ${head}`;
  ctx.fillText('GHOSTLANE', 72, 116);
  if (r.isPR) {
    ctx.fillStyle = '#00E676';
    ctx.fillRect(W - 72 - 190, 72, 190, 60);
    ctx.fillStyle = '#080A0F';
    ctx.textAlign = 'center';
    ctx.font = `italic 700 42px ${head}`;
    ctx.fillText('NEW PR', W - 72 - 95, 117);
    ctx.textAlign = 'left';
  }
  ctx.fillStyle = '#F3F6FC';
  ctx.font = `italic 700 92px ${head}`;
  ctx.fillText(fit(ctx, showName ? r.name.toUpperCase() : eventLabel(r.event).toUpperCase(), W - 144), 72, 262);
  ctx.fillStyle = '#8B95A9';
  ctx.font = `500 32px ${sans}`;
  ctx.fillText(`${showName ? `${eventLabel(r.event)}  ·  ` : ''}${new Date(r.recordedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}`, 72, 316);
  ctx.fillStyle = '#F3F6FC';
  ctx.font = `700 230px ${mono}`;
  ctx.fillText(r.timeText, 60, 540);
  const w = ctx.measureText(r.timeText).width;
  ctx.fillStyle = '#8B95A9';
  ctx.font = `500 48px ${mono}`;
  ctx.fillText(`${r.uncertaintyText} s`, Math.min(76 + w, W - 280), 540);

  // Speed over distance.
  const x0 = 72;
  const x1 = W - 72;
  const y0 = 960;
  const y1 = 660;
  const vTop = Math.max(...r.curve.map((p) => p.v), 1) * 1.08;
  const X = (d: number) => x0 + (d / r.event.distanceM) * (x1 - x0);
  const Y = (v: number) => y0 - (v / vTop) * (y0 - y1);
  ctx.beginPath();
  ctx.moveTo(X(0), y0);
  for (const p of r.curve) ctx.lineTo(X(Math.min(p.d, r.event.distanceM)), Y(p.v));
  ctx.lineTo(X(r.event.distanceM), y0);
  const fill = ctx.createLinearGradient(0, y1, 0, y0);
  fill.addColorStop(0, 'rgba(0,229,255,0.35)');
  fill.addColorStop(1, 'rgba(0,229,255,0)');
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.beginPath();
  r.curve.forEach((p, i) => (i ? ctx.lineTo(X(Math.min(p.d, r.event.distanceM)), Y(p.v)) : ctx.moveTo(X(p.d), Y(p.v))));
  ctx.strokeStyle = '#00E5FF';
  ctx.lineWidth = 6;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.fillStyle = '#8B95A9';
  ctx.font = `600 24px ${sans}`;
  ctx.fillText(`SPEED  ·  ${r.basis.toUpperCase()}`, x0, y1 - 28);
  ctx.textAlign = 'right';
  ctx.fillStyle = '#F3F6FC';
  ctx.font = `600 30px ${mono}`;
  ctx.fillText(`peak ${r.peakMps.toFixed(1)} m/s`, x1, y1 - 28);
  ctx.textAlign = 'left';

  // Splits in two columns.
  const shown = r.splits.length > 10 ? r.splits.filter((_, i) => i % 2 === 1 || i === r.splits.length - 1) : r.splits;
  const rows = Math.ceil(shown.length / 2);
  shown.forEach((s, i) => {
    const col = Math.floor(i / rows);
    const x = 72 + col * 492;
    const y = 1034 + (i % rows) * Math.min(52, 240 / rows);
    ctx.fillStyle = '#8B95A9';
    ctx.font = `500 28px ${mono}`;
    ctx.fillText(`${s.distanceM} m`, x, y);
    ctx.fillStyle = '#F3F6FC';
    ctx.textAlign = 'right';
    ctx.fillText(s.timeS.toFixed(2), x + 270, y);
    ctx.fillStyle = '#8B95A9';
    ctx.fillText(s.segmentS.toFixed(2), x + 420, y);
    ctx.textAlign = 'left';
  });
  ctx.fillStyle = '#8B95A9';
  ctx.font = `500 24px ${sans}`;
  ctx.fillText(r.event.startType === 'flying' ? 'Timed from video, fly line to finish.' : 'Timed from video, from first movement (no reaction time). Not an official time.', 72, 1306);
}

function fit(ctx: CanvasRenderingContext2D, s: string, w: number): string {
  if (ctx.measureText(s).width <= w) return s;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > w) s = s.slice(0, -1);
  return `${s}…`;
}

export async function cardImage(r: ExportedRun, showName: boolean): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  await Promise.all(['italic 700 44px "Barlow Condensed"', '700 48px "JetBrains Mono Variable"', '500 32px "Inter Variable"'].map((f) => document.fonts.load(f).catch(() => [])));
  drawCard(c.getContext('2d')!, r, showName);
  return new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error('The picture could not be made.'))), 'image/png'));
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The phone's share sheet where there is one, otherwise a download. */
export async function shareOrDownload(blob: Blob, name: string): Promise<'shared' | 'saved' | 'cancelled'> {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try {
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled';
    }
  }
  download(blob, name);
  return 'saved';
}
