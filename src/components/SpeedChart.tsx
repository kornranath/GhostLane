// Speed–time curve of a run, optionally against the PR (dashed, ghost colour). One axis (m/s), thin
// lines, direct end labels, crosshair + tooltip on hover/touch. The splits table below is the table view.

import { useMemo, useRef, useState } from 'react';
import type { CurvePoint } from '../types';
import { sampleCurve } from '../engine/kinematics';

interface Series {
  label: string;
  curve: CurvePoint[];
  color: string;
  dashed?: boolean;
}

const W = 320;
const H = 150;
const M = { l: 30, r: 44, t: 10, b: 22 };

export function SpeedChart({ run, pr, estLabel }: { run: Series; pr?: Series | null; estLabel: string }) {
  const series = pr ? [run, pr] : [run];
  const tMax = Math.max(...series.map((s) => s.curve[s.curve.length - 1].t));
  const vMax = Math.max(...series.flatMap((s) => s.curve.map((p) => p.v)));
  const yTop = Math.max(4, Math.ceil(vMax + 0.5));
  const x = (t: number) => M.l + (t / tMax) * (W - M.l - M.r);
  const y = (v: number) => H - M.b - (v / yTop) * (H - M.t - M.b);
  const paths = useMemo(
    () =>
      series.map((s) => {
        const step = Math.max(1, Math.floor(s.curve.length / 200));
        const pts = s.curve.filter((_, i) => i % step === 0 || i === s.curve.length - 1);
        return pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [run.curve, pr?.curve, tMax, yTop],
  );
  const svgRef = useRef<SVGSVGElement>(null);
  const [hoverT, setHoverT] = useState<number | null>(null);
  const onMove = (e: React.PointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const t = ((px - M.l) / (W - M.l - M.r)) * tMax;
    setHoverT(t >= 0 && t <= tMax ? t : null);
  };
  const yTicks = Array.from({ length: Math.floor(yTop / 2) + 1 }, (_, i) => i * 2);
  const xStep = tMax > 8 ? 2 : 1;
  const xTicks = Array.from({ length: Math.floor(tMax / xStep) + 1 }, (_, i) => i * xStep);
  const ends = series.map((s) => s.curve[s.curve.length - 1]);
  // Keep the two end labels apart vertically.
  const labelY = ends.map((p) => y(p.v));
  if (labelY.length === 2 && Math.abs(labelY[0] - labelY[1]) < 11) {
    const mid = (labelY[0] + labelY[1]) / 2;
    const up = labelY[0] <= labelY[1] ? 0 : 1;
    labelY[up] = mid - 6;
    labelY[1 - up] = mid + 6;
  }
  const hv = hoverT !== null ? series.map((s) => (hoverT <= s.curve[s.curve.length - 1].t ? sampleCurve(s.curve, hoverT).v : null)) : null;

  return (
    <figure className="relative mb-3" data-testid="speed-chart">
      <figcaption className="mb-1 flex items-center justify-between">
        <span className="micro">Speed · m/s · {estLabel}</span>
        {pr && (
          <span className="flex items-center gap-3 text-[10px] text-muted">
            {series.map((s) => (
              <span key={s.label} className="inline-flex items-center gap-1">
                <svg width="16" height="6" aria-hidden>
                  <line x1="0" y1="3" x2="16" y2="3" stroke={s.color} strokeWidth="2" strokeDasharray={s.dashed ? '4 3' : undefined} />
                </svg>
                {s.label}
              </span>
            ))}
          </span>
        )}
      </figcaption>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        className="w-full touch-none"
        role="img"
        aria-label={`Speed over time, peaking at ${vMax.toFixed(1)} m/s`}
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={() => setHoverT(null)}
      >
        {yTicks.map((v) => (
          <g key={`y${v}`}>
            <line x1={M.l} x2={W - M.r} y1={y(v)} y2={y(v)} stroke="#1E2534" strokeWidth="1" />
            <text x={M.l - 5} y={y(v) + 3} textAnchor="end" className="num" fontSize="9" fill="#8B95A9">
              {v}
            </text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={`x${t}`} x={x(t)} y={H - 7} textAnchor="middle" className="num" fontSize="9" fill="#8B95A9">
            {t}s
          </text>
        ))}
        {series.map((s, i) => (
          <path key={s.label} d={paths[i]} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" strokeDasharray={s.dashed ? '5 4' : undefined} />
        ))}
        {series.map((s, i) => (
          <text key={`l${s.label}`} x={x(ends[i].t) + 5} y={labelY[i] + 3} fontSize="9" fill="#F3F6FC">
            {i === 0 ? 'this run' : 'PR'}
          </text>
        ))}
        {hoverT !== null && hv && (
          <g pointerEvents="none">
            <line x1={x(hoverT)} x2={x(hoverT)} y1={M.t} y2={H - M.b} stroke="#8B95A9" strokeWidth="1" />
            {hv.map((v, i) => (v === null ? null : <circle key={i} cx={x(hoverT)} cy={y(v)} r="4" fill={series[i].color} stroke="#11151E" strokeWidth="2" />))}
          </g>
        )}
      </svg>
      {hoverT !== null && hv && (
        <div
          className="num pointer-events-none absolute top-6 rounded border border-line bg-bg/95 px-2 py-1 text-[11px]"
          style={{ left: `${Math.min(70, (x(hoverT) / W) * 100)}%` }}
          data-testid="speed-tooltip"
        >
          <div className="text-muted">t {hoverT.toFixed(2)} s</div>
          {hv.map((v, i) =>
            v === null ? null : (
              <div key={i}>
                {i === 0 ? 'This run' : 'PR'} {v.toFixed(1)} m/s
              </div>
            ),
          )}
        </div>
      )}
    </figure>
  );
}
