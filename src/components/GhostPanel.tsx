import { useState } from 'react';
import { MapPin, RotateCcw } from 'lucide-react';
import type { AnalysisDraft, CalibrationLine } from '../types';
import { Button, Field, Section, Segmented, inputCls } from './ui';

export interface GhostOption {
  key: string;
  label: string;
  color: string;
}

interface Props {
  draft: AnalysisDraft;
  options: GhostOption[];
  choice: string;
  setChoice: (k: string) => void;
  resolvedKey: string | null;
  ghostsOn: boolean;
  setGhostsOn: (v: boolean) => void;
  opacity: number;
  setOpacity: (v: number) => void;
  hud: boolean;
  setHud: (v: boolean) => void;
  placing: number | null;
  setPlacing: (i: number | null) => void;
  updateDraft: (fn: (d: AnalysisDraft) => AnalysisDraft) => void;
  geometryKind: 'linear' | 'projective' | null;
  notice: string | null;
}

/** Calibration line slots: start, optional middle, finish. Placed lines live in draft.calibration. */
export function GhostPanel(p: Props) {
  const { draft } = p;
  const D = draft.setup.event.distanceM;
  const [midDist, setMidDist] = useState(String(Math.round(D / 2)));
  const findLine = (role: CalibrationLine['role']) => draft.calibration.findIndex((l) => l.role === role);

  const beginPlace = (role: CalibrationLine['role'], distanceM: number) => {
    const existing = findLine(role);
    const idx = existing >= 0 ? existing : draft.calibration.length;
    p.updateDraft((d) => {
      const lines = [...d.calibration];
      const i = lines.findIndex((l) => l.role === role);
      if (i >= 0) lines[i] = { ...lines[i], distanceM };
      else lines.push({ role, distanceM, near: { x: NaN, y: NaN }, far: { x: NaN, y: NaN } });
      return { ...d, calibration: lines };
    });
    p.setPlacing(idx);
  };

  const slots: { role: CalibrationLine['role']; label: string; distance: number }[] = [
    { role: 'start', label: draft.setup.event.startType === 'flying' ? 'Fly line' : 'Start line', distance: 0 },
    { role: 'mid', label: 'Middle line (optional, for perspective)', distance: Number(midDist) || D / 2 },
    { role: 'finish', label: 'Finish line', distance: D },
  ];

  return (
    <div>
      <Section title="Ghost">
        <Field label="Race against">
          <select aria-label="Ghost source" className={inputCls} value={p.choice} onChange={(e) => p.setChoice(e.target.value)} data-testid="ghost-source">
            <option value="auto">Athlete’s PR (default)</option>
            {p.options.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))}
            <option value="none">No ghost</option>
          </select>
        </Field>
        <Field label="Show ghost (G)">
          <Segmented<'on' | 'off'>
            ariaLabel="Ghost visibility"
            value={p.ghostsOn ? 'on' : 'off'}
            onChange={(v) => p.setGhostsOn(v === 'on')}
            options={[
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' },
            ]}
          />
        </Field>
        <Field label={`Opacity · ${Math.round(p.opacity * 100)}%`}>
          <input aria-label="Ghost opacity" type="range" min={0.2} max={1} step={0.05} value={p.opacity} onChange={(e) => p.setOpacity(Number(e.target.value))} className="w-full" />
        </Field>
        <Field label="HUD">
          <Segmented<'on' | 'off'>
            ariaLabel="HUD"
            value={p.hud ? 'on' : 'off'}
            onChange={(v) => p.setHud(v === 'on')}
            options={[
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' },
            ]}
          />
        </Field>
        <p className="text-xs text-muted">Render mode: pace line. Silhouette and skeleton modes, up to three ghosts, teammate and target ghosts come in the Ghost Studio milestone.</p>
        {p.notice && <p className="mt-2 rounded-md border border-ghost2/40 bg-ghost2/10 p-2 text-xs text-ghost2" data-testid="ghost-notice">{p.notice}</p>}
      </Section>

      <Section
        title="Place the ghost · tripod clips"
        right={
          draft.calibration.length > 0 ? (
            <Button variant="ghost" className="!min-h-9 text-xs" onClick={() => p.updateDraft((d) => ({ ...d, calibration: [] }))}>
              <RotateCcw size={13} /> Clear
            </Button>
          ) : undefined
        }
      >
        <p className="mb-2 text-xs text-muted">
          Tap where each painted line crosses the runner’s lane (near edge), then drag the hollow handle along the line to the lane’s far edge. Two lines map distance linearly; a third makes it perspective-correct.
        </p>
        {slots.map((s) => {
          const idx = findLine(s.role);
          const line = idx >= 0 ? draft.calibration[idx] : null;
          const placed = line !== null && Number.isFinite(line.near.x);
          const active = p.placing !== null && p.placing === idx;
          return (
            <div key={s.role} className={`mb-2 rounded-md border p-2 ${active ? 'border-ghost1' : 'border-line'}`}>
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">{s.label}</div>
                  <div className="num text-[11px] text-muted">
                    {s.role === 'mid' ? (
                      <span className="inline-flex items-center gap-1">
                        at
                        <input aria-label="Middle line distance" type="number" min={1} max={D - 1} value={midDist} onChange={(e) => setMidDist(e.target.value)} className="num h-7 w-16 rounded border border-line bg-bg px-1 text-ink" />
                        m
                      </span>
                    ) : (
                      `${s.distance} m`
                    )}
                    {placed ? ' · placed' : ' · not placed'}
                  </div>
                </div>
                <Button
                  variant={active ? 'primary' : 'subtle'}
                  className="!min-h-10 text-xs"
                  onClick={() => (active ? p.setPlacing(null) : beginPlace(s.role, s.distance))}
                  disabled={draft.setup.cameraKind === 'pan'}
                >
                  <MapPin size={14} />
                  {active ? 'Tap the frame…' : placed ? 'Re-place' : 'Place'}
                </Button>
              </div>
            </div>
          );
        })}
        <div className="micro mt-1">
          Mapping: {p.geometryKind === 'projective' ? 'perspective-correct (3 lines)' : p.geometryKind === 'linear' ? 'linear (2 lines)' : 'needs start and finish lines'}
        </div>
      </Section>
    </div>
  );
}
