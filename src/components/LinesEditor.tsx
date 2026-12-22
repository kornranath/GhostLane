import { useState } from 'react';
import { MapPin, Plus, Trash2 } from 'lucide-react';
import type { AnalysisDraft, CalibrationLine } from '../types';
import { Button } from './ui';

interface Props {
  draft: AnalysisDraft;
  placing: number | null;
  setPlacing: (i: number | null) => void;
  updateDraft: (fn: (d: AnalysisDraft) => AnalysisDraft) => void;
  /** Panning clips: each line is placed on a frame where it is visible (the frame is recorded). */
  hint?: string;
}

/**
 * Painted lines on the track, tapped where they meet the runner's lane: start (or fly line), finish, and
 * any marks in between. Used by the ghost pace line (tripod) and by tracking (distance anchors).
 */
export function LinesEditor({ draft, placing, setPlacing, updateDraft, hint }: Props) {
  const D = draft.setup.event.distanceM;
  const [newDist, setNewDist] = useState(String(Math.round(D / 2)));
  const indexOf = (role: CalibrationLine['role'], distanceM?: number) =>
    draft.calibration.findIndex((l) => l.role === role && (role !== 'mid' || Math.abs(l.distanceM - (distanceM ?? NaN)) < 1e-6));

  const beginPlace = (role: CalibrationLine['role'], distanceM: number) => {
    const existing = indexOf(role, distanceM);
    const idx = existing >= 0 ? existing : draft.calibration.length;
    if (existing < 0) updateDraft((d) => ({ ...d, calibration: [...d.calibration, { role, distanceM, near: { x: NaN, y: NaN }, far: { x: NaN, y: NaN } }] }));
    setPlacing(idx);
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
        const placed = line !== null && Number.isFinite(line.near.x);
        const active = placing !== null && placing === s.idx;
        return (
          <div key={s.key} className={`mb-2 rounded-md border p-2 ${active ? 'border-ghost1' : 'border-line'}`} data-testid={`line-${s.role}`}>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium">{s.label}</div>
                <div className="num text-[11px] text-muted">
                  {s.distance} m{placed ? ` · placed${line?.frame !== undefined ? ` on #${line.frame}` : ''}` : ' · not placed'}
                </div>
              </div>
              <Button variant={active ? 'primary' : 'subtle'} className="!min-h-10 text-xs" onClick={() => (active ? setPlacing(null) : beginPlace(s.role, s.distance))}>
                <MapPin size={14} />
                {active ? 'Tap the frame…' : placed ? 'Re-place' : 'Place'}
              </Button>
              {s.removable && (
                <Button variant="ghost" className="!min-h-10 !px-2" aria-label={`Remove ${s.label}`} onClick={() => remove(s.idx)}>
                  <Trash2 size={14} />
                </Button>
              )}
            </div>
          </div>
        );
      })}
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted">Add a mark at</span>
        <input aria-label="New mark distance" type="number" min={1} max={D - 1} value={newDist} onChange={(e) => setNewDist(e.target.value)} className="num h-10 w-20 rounded border border-line bg-bg px-2 text-sm" />
        <span className="text-xs text-muted">m</span>
        <Button variant="subtle" className="!min-h-10 text-xs" disabled={!canAdd} onClick={() => beginPlace('mid', nd)}>
          <Plus size={14} /> Add
        </Button>
      </div>
    </div>
  );
}
