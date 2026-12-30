// Speed of a run against the ghosts, and below (or beside) it the time gap to the first ghost. Two plots with an axis each,
// one shared cursor. The playhead follows the video; pressing or dragging on a plot moves the video. The splits table is
// the table view.

import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { CurvePoint } from '../types';
import { gapAlong } from '../engine/compare';
import { distanceAtTime, sampleCurve, timeAtDistance } from '../engine/kinematics';
import { LiveFrame } from './LiveFrame';
import { LiveContext } from './live';

export interface ChartGhost {
  label: string;
  curve: CurvePoint[];
  /** CSS colour. */
  color: string;
}

type XAxis = 'time' | 'distance';

interface Props {
  curve: CurvePoint[];
  distanceM: number;
  ghosts: readonly ChartGhost[];
  estLabel: string;
  /** Side by side and low, for the strip under the video. */
  wide?: boolean;
  /** Show the playhead (only the active runner's chart). */
  live?: boolean;
  onSeekTime?: (t: number) => void;
}

const RUN_COLOR = 'var(--color-ink)';

export function SpeedChart({ curve, distanceM, ghosts, estLabel, wide, live, onSeekTime }: Props) {
  const [axis, setAxis] = useState<XAxis>('time');
  const [hover, setHover] = useState<number | null>(null);
  const T = curve[curve.length - 1].t;
  const byTime = axis === 'time';
  const xMax = byTime ? Math.max(T, ...ghosts.map((g) => g.curve[g.curve.length - 1].t)) : distanceM;

  const speed = useMemo(() => {
    const line = (c: readonly CurvePoint[]) => thin(c).map((p): [number, number] => [byTime ? p.t : Math.min(p.d, distanceM), p.v]);
    return [...ghosts.map((g) => ({ key: g.label, color: g.color, dashed: true, points: line(g.curve) })), { key: 'run', color: RUN_COLOR, dashed: false, points: line(curve) }];
  }, [curve, ghosts, byTime, distanceM]);
  const top = useMemo(() => Math.max(4, Math.ceil(Math.max(...speed.flatMap((s) => s.points.map((p) => p[1]))) + 0.4)), [speed]);

  const first = ghosts[0];
  const gap = useMemo(() => (first ? gapAlong(curve, first.curve, distanceM, Math.max(0.5, distanceM / 160)).map((g): [number, number] => [byTime ? timeAtDistance(curve, g.d) ?? 0 : g.d, g.gapS]) : null), [curve, first, distanceM, byTime]);
  const gapTop = gap ? niceGap(Math.max(0.02, ...gap.map((g) => Math.abs(g[1])))) : 1;

  const toTime = (x: number) => (byTime ? Math.min(x, T) : timeAtDistance(curve, x) ?? 0);
  const speedAt = (c: readonly CurvePoint[], x: number) => {
    const t = byTime ? x : timeAtDistance(c, x);
    return t === null || t > c[c.length - 1].t ? null : sampleCurve(c, t).v;
  };
  const seek = onSeekTime && ((x: number) => onSeekTime(toTime(x)));
  const xText = (x: number) => (byTime ? `${x.toFixed(2)} s` : `${x.toFixed(1)} m`);
  const gapHere = hover !== null && gap ? at(gap, hover) : null;
  const common = { xMax, xUnit: byTime ? 's' : 'm', hover, setHover, onSeek: seek };
  const playhead = live ? (x: (v: number) => number, h: number) => <Playhead x={x} h={h} toX={(t) => (byTime ? t : distanceAtTime(curve, t))} max={T} /> : undefined;

  return (
    <figure className={wide ? 'px-4 py-2' : 'mb-4'} data-testid="speed-chart">
      <figcaption className="mb-1 flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="micro">Speed · {estLabel}</span>
        <span className="flex flex-wrap gap-x-3 text-[11px] text-muted">
          <Key color={RUN_COLOR}>This run</Key>
          {ghosts.map((g) => (
            <Key key={g.label} color={g.color} dashed>
              {g.label}
            </Key>
          ))}
        </span>
        <span className="ml-auto flex rounded border border-line" role="radiogroup" aria-label="Chart axis">
          {(['time', 'distance'] as const).map((a) => (
            <button
              key={a}
              role="radio"
              aria-checked={axis === a}
              className={`min-h-8 px-2.5 text-[11px] ${axis === a ? 'bg-ghost1/15 text-ink' : 'text-muted hover:text-ink'}`}
              onClick={() => {
                setAxis(a);
                setHover(null);
              }}
            >
              {a === 'time' ? 'Time' : 'Distance'}
            </button>
          ))}
        </span>
      </figcaption>
      <div className={wide ? 'flex gap-6' : ''}>
        <div className={wide ? 'min-w-0 flex-[3]' : ''}>
          <Plot {...common} height={wide ? 128 : 156} yMin={0} yMax={top} yTicks={ticks(top, 4)} yFormat={(v) => `${v}`} yUnit="m/s" series={speed} label={`Speed of this run, at most ${Math.max(...curve.map((p) => p.v)).toFixed(1)} metres per second`} playhead={playhead} />
        </div>
        {gap && (
          <div className={wide ? 'min-w-0 flex-[2]' : 'mt-1'}>
            <Plot {...common} height={wide ? 128 : 92} yMin={-gapTop} yMax={gapTop} yTicks={[-gapTop, 0, gapTop]} yFormat={(v) => (v === 0 ? '0' : `${v > 0 ? '+' : '−'}${Math.abs(v)}`)} yUnit={`s to ${first.label}`} flip area series={[{ key: 'gap', color: RUN_COLOR, dashed: false, points: gap }]} label={`Time gap to ${first.label}; up means this run is ahead`} playhead={playhead} />
          </div>
        )}
      </div>
      <div className="num min-h-5 text-[11px] text-muted" data-testid="speed-tooltip" aria-live="off">
        {hover === null ? (
          onSeekTime ? 'Press or drag on the chart to move the video.' : ''
        ) : (
          <span className="flex flex-wrap gap-x-3">
            <span>{xText(hover)}</span>
            <span className="text-ink">{speedAt(curve, hover)?.toFixed(1) ?? '–'} m/s</span>
            {ghosts.map((g) => (
              <span key={g.label}>
                {g.label}: {speedAt(g.curve, hover)?.toFixed(1) ?? '–'}
              </span>
            ))}
            {gapHere !== null && <span className={Math.abs(gapHere) < 0.005 ? '' : gapHere < 0 ? 'text-ahead' : 'text-behind'}>{`${gapHere < 0 ? '−' : '+'}${Math.abs(gapHere).toFixed(2)} s`}</span>}
          </span>
        )}
      </div>
    </figure>
  );
}

const thin = (c: readonly CurvePoint[]) => {
  const step = Math.max(1, Math.floor(c.length / 240));
  return c.filter((_, i) => i % step === 0 || i === c.length - 1);
};
const ticks = (top: number, step: number) => Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => i * step);
const niceGap = (v: number) => [0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10].find((n) => n >= v) ?? Math.ceil(v);
function at(points: readonly [number, number][], x: number): number | null {
  if (!points.length || x > points[points.length - 1][0]) return null;
  const i = Math.max(1, points.findIndex((p) => p[0] >= x));
  const [a, b] = [points[i - 1], points[i]];
  return b[0] > a[0] ? a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]) : b[1];
}

function Key({ color, dashed, children }: { color: string; dashed?: boolean; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="16" height="6" aria-hidden>
        <line x1="0" y1="3" x2="16" y2="3" stroke={color} strokeWidth="2" strokeDasharray={dashed ? '4 3' : undefined} />
      </svg>
      {children}
    </span>
  );
}

function Playhead({ x, h, toX, max }: { x: (v: number) => number; h: number; toX: (t: number) => number; max: number }) {
  const live = useContext(LiveContext);
  if (!live) return null;
  return (
    <LiveFrame source={live.source} frame={live.frame}>
      {(f) => {
        const t = live.timeAt(f);
        if (t === null || t < 0 || t > max) return null;
        return <line x1={x(toX(t))} x2={x(toX(t))} y1={4} y2={h} stroke="var(--color-ghost1)" strokeWidth="2" data-testid="playhead" />;
      }}
    </LiveFrame>
  );
}

interface PlotProps {
  height: number;
  xMax: number;
  xUnit: string;
  yMin: number;
  yMax: number;
  yTicks: number[];
  yFormat: (v: number) => string;
  yUnit: string;
  series: { key: string; color: string; dashed: boolean; points: [number, number][] }[];
  /** Fill towards zero: green above the line, red below it. */
  area?: boolean;
  /** Negative values up. */
  flip?: boolean;
  label: string;
  hover: number | null;
  setHover: (x: number | null) => void;
  onSeek?: (x: number) => void;
  playhead?: (x: (v: number) => number, bottom: number) => ReactNode;
}

const M = { l: 32, r: 10, t: 14, b: 18 };

function Plot(p: PlotProps) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(340);
  useEffect(() => {
    const o = new ResizeObserver(([e]) => setW(Math.max(160, Math.round(e.contentRect.width))));
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);
  const bottom = p.height - M.b;
  const x = (v: number) => M.l + (v / p.xMax) * (W - M.l - M.r);
  const y = (v: number) => {
    const u = (v - p.yMin) / (p.yMax - p.yMin);
    return p.flip ? M.t + u * (bottom - M.t) : bottom - u * (bottom - M.t);
  };
  const paths = useMemo(
    () => p.series.map((s) => s.points.map((q, i) => `${i ? 'L' : 'M'}${x(q[0]).toFixed(1)},${y(q[1]).toFixed(1)}`).join('')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.series, W, p.xMax, p.yMin, p.yMax, p.height, p.flip],
  );
  const raw = p.xMax / Math.max(2, (W - M.l - M.r) / 56);
  const step = [0.5, 1, 2, 5, 10, 20, 50, 100].find((s) => s >= raw) ?? 200;
  const xTicks = Array.from({ length: Math.floor(p.xMax / step + 1e-6) + 1 }, (_, i) => i * step);
  const from = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(p.xMax, ((e.clientX - r.left - M.l) / (W - M.l - M.r)) * p.xMax));
  };
  const pts = p.series[0].points;
  const id = `clip-${p.series[0].key}-${p.height}`;
  return (
    <div ref={box}>
      <svg
        width={W}
        height={p.height}
        className="block max-w-full select-none"
        style={{ touchAction: 'pan-y', cursor: p.onSeek ? 'ew-resize' : 'crosshair' }}
        role="img"
        aria-label={p.label}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          p.setHover(from(e));
          p.onSeek?.(from(e));
        }}
        onPointerMove={(e) => {
          p.setHover(from(e));
          if (e.buttons & 1) p.onSeek?.(from(e));
        }}
        onPointerLeave={() => p.setHover(null)}
      >
        {p.yTicks.map((v) => (
          <g key={v}>
            <line x1={M.l} x2={W - M.r} y1={y(v)} y2={y(v)} stroke="var(--color-line)" strokeWidth={p.area && v === 0 ? 2 : 1} />
            <text x={M.l - 6} y={y(v) + 3.5} textAnchor="end" className="num" fontSize="10" fill="var(--color-muted)">
              {p.yFormat(v)}
            </text>
          </g>
        ))}
        <text x={M.l + 2} y={9} fontSize="10" fill="var(--color-muted)">
          {p.yUnit}
        </text>
        {xTicks.map((v) => (
          <text key={v} x={x(v)} y={p.height - 4} textAnchor="middle" className="num" fontSize="10" fill="var(--color-muted)">
            {v}
            {v === 0 ? '' : ` ${p.xUnit}`}
          </text>
        ))}
        {p.area && pts.length > 1 && (
          <>
            <clipPath id={`${id}-up`}>
              <rect x={0} y={0} width={W} height={y(0)} />
            </clipPath>
            <clipPath id={`${id}-down`}>
              <rect x={0} y={y(0)} width={W} height={p.height} />
            </clipPath>
            {(['up', 'down'] as const).map((side) => (
              <path key={side} d={`${paths[0]}L${x(pts[pts.length - 1][0]).toFixed(1)},${y(0)}L${x(pts[0][0]).toFixed(1)},${y(0)}Z`} clipPath={`url(#${id}-${side})`} fill={side === 'up' ? 'var(--color-ahead)' : 'var(--color-behind)'} opacity="0.3" />
            ))}
          </>
        )}
        {p.series.map((s, i) => (
          <path key={s.key} d={paths[i]} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" strokeDasharray={s.dashed ? '5 4' : undefined} />
        ))}
        {p.playhead?.(x, bottom)}
        {p.hover !== null && (
          <g pointerEvents="none">
            <line x1={x(p.hover)} x2={x(p.hover)} y1={M.t} y2={bottom} stroke="var(--color-muted)" strokeWidth="1" />
            {p.series.map((s) => {
              const v = at(s.points, p.hover!);
              return v === null ? null : <circle key={s.key} cx={x(p.hover!)} cy={y(v)} r="4" fill={s.color} stroke="var(--color-panel)" strokeWidth="2" />;
            })}
          </g>
        )}
      </svg>
    </div>
  );
}
