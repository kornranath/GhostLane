import { useState } from 'react';
import { Check, MapPin, Plus, Trash2 } from 'lucide-react';
import type { AnalysisDraft, CalibrationLine } from '../types';
import { hasFar, lineState, type Placing } from '../state/lines';
import { Button } from './ui';

interface Props {
  draft: AnalysisDraft;
  placing: Placing | null;
  setPlacing: (p: Placing | null) => void;
  updateDraft: (fn: (d: AnalysisDraft) => AnalysisDraft) => void;
  frame: number;
  /** Frame where a line is probably in view (the runner is near it), if known. */
  frameFor: (role: CalibrationLine['role'], distanceM: number) => number | null;
  onSeek: (frame: number) => void;
  hint?: string;
}

/**
 * Painted lines on the track: start (or fly line), finish, and any marks in between. Each is tapped at its two
 * ends. Used by the ghost and by tracking (distance anchors). On panning clips a line belongs to the frame it
 * was tapped on.
 */
export function LinesEditor({ draft, placing, setPlacing, updateDraft, frame, frameFor, onSeek, hint }: Props) {
  const D = draft.setup.event.distanceM;
  const pan = draft.setup.cameraKind === 'pan';
  const [newDist, setNewDist] = useState(String(Math.round(D / 2)));
  const indexOf = (role: CalibrationLine['role'], distanceM?: number) =>
    draft.calibration.findIndex((l) => l.role === role && (role !== 'mid' || Math.abs(l.distanceM - (distanceM ?? NaN)) < 1e-6));

  const beginPlace = (role: CalibrationLine['role'], distanceM: number) => {
    const existing = indexOf(role, distanceM);
    if (existing < 0) updateDraft((d) => ({ ...d, calibration: [...d.calibration, { role, distanceM, near: { x: NaN, y: NaN }, far: { x: NaN, y: NaN } }] }));
    setPlacing({ line: existing >= 0 ? existing : draft.calibration.length, end: 'near' });
  };
  const remove = (idx: number) => {
    setPlacing(null);
    updateDraft((d) => ({ ...d, calibration: d.calibration.filter((_, i) => i !== idx) }));
  };

  const mids = draft.calibration
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.role === 'mid')
    .sort((a, b) => a.l.distanceM - b.l.distanceM);
  const slots: { key: string; role: CalibrationLine['role']; label: string; distance: number; idx: number; removable: boolean }[] = [
    { key: 'start', role: 'start', label: draft.setup.event.startType === 'flying' ? 'Fly line' : 'Start line', distance: 0, idx: indexOf('start'), removable: false },
    ...mids.map(({ l, i }) => ({ key: `mid-${i}`, role: 'mid' as const, label: `${l.distanceM} m mark`, distance: l.distanceM, idx: i, removable: true })),
    { key: 'finish', role: 'finish', label: 'Finish line', distance: D, idx: indexOf('finish'), removable: false },
  ];
  const nd = Number(newDist);
  const canAdd = nd > 0 && nd < D && indexOf('mid', nd) < 0;

  return (
    <div>
      {hint && <p className="mb-2 text-xs text-muted">{hint}</p>}
      {slots.map((s) => {
        const line = s.idx >= 0 ? draft.calibration[s.idx] : null;
        const state = lineState(line, pan);
        const active = placing !== null && placing.line === s.idx;
        const half = state === 'needs-second-end';
        const onFrame = line?.frame !== undefined ? ` on #${line.frame}` : '';
        const target = state === 'empty' ? frameFor(s.role, s.distance) : pan ? line?.frame ?? null : null;
        return (
          <div key={s.key} className={`mb-2 rounded-md border p-2 ${active ? 'border-ghost1' : half ? 'border-ghost2/60' : 'border-line'}`} data-testid={`line-${s.role}`} data-state={state}>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1 text-xs font-medium">
                  {s.label}
                  {state === 'placed' && <Check size={13} className="text-ahead" aria-label="placed" />}
                </div>
                <div className={`num text-[11px] ${half ? 'text-ghost2' : 'text-muted'}`}>
                  {s.distance} m
                  {state === 'empty' ? ' · not placed' : half ? ` · 1 of 2 ends${onFrame}` : line && !hasFar(line) ? ` · 1 end placed${onFrame} (2nd optional)` : ` · both ends${onFrame}`}
                </div>
              </div>
              {active ? (
                <Button variant="primary" className="text-xs" onClick={() => setPlacing(null)}>
                  {placing.end === 'far' && !pan ? 'Done' : 'Stop'}
                </Button>
              ) : half ? (
                <Button
                  variant="primary"
                  className="text-xs"
                  onClick={() => {
                    if (line?.frame !== undefined) onSeek(line.frame);
                    setPlacing({ line: s.idx, end: 'far' });
                  }}
                >
                  <MapPin size={14} /> 2nd end
                </Button>
              ) : (
                <Button className="text-xs" onClick={() => beginPlace(s.role, s.distance)}>
                  <MapPin size={14} /> {state === 'placed' ? 'Re-place' : 'Place'}
                </Button>
              )}
              {s.removable && (
                <Button variant="ghost" className="!px-2" aria-label={`Remove ${s.label}`} onClick={() => remove(s.idx)}>
                  <Trash2 size={14} />
                </Button>
              )}
            </div>
            {active && (
              <p className="mt-1 text-[11px] text-ghost1">
                {placing.end === 'near'
                  ? pan
                    ? 'Step to a frame where the line is in view, then tap one end of it.'
                    : 'Tap where the line meets the near edge of the lane.'
                  : 'Now tap the other end of the same line.'}
              </p>
            )}
            {pan && target !== null && target !== frame && (
              <button className="num min-h-11 text-left text-[11px] text-ghost1 underline-offset-2 hover:underline" onClick={() => onSeek(target)}>
                {state === 'empty' ? `Go to #${target}, where the runner is near it` : `Show it on #${target}`}
              </button>
            )}
          </div>
        );
      })}
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted">Add a mark at</span>
        <input aria-label="New mark distance" type="number" min={1} max={D - 1} value={newDist} onChange={(e) => setNewDist(e.target.value)} className="num h-11 w-20 rounded border border-line bg-bg px-2 text-sm" />
        <span className="text-xs text-muted">m</span>
        <Button className="text-xs" disabled={!canAdd} onClick={() => beginPlace('mid', nd)}>
          <Plus size={14} /> Add
        </Button>
      </div>
    </div>
  );
}
