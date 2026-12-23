import { RotateCcw } from 'lucide-react';
import type { AnalysisDraft } from '../types';
import type { Placing } from '../state/lines';
import { LinesEditor } from './LinesEditor';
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
  placing: Placing | null;
  setPlacing: (p: Placing | null) => void;
  frame: number;
  frameFor: (role: 'start' | 'finish' | 'mid', distanceM: number) => number | null;
  onSeek: (frame: number) => void;
  updateDraft: (fn: (d: AnalysisDraft) => AnalysisDraft) => void;
  mapping: 'linear' | 'projective' | 'camera' | null;
  notice: string | null;
}

/** Ghost choice, display options, and the line placement the pace line needs. */
export function GhostPanel(p: Props) {
  const { draft } = p;
  const pan = draft.setup.cameraKind === 'pan';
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
        title="Track lines"
        right={
          draft.calibration.length > 0 ? (
            <Button
              variant="ghost"
              className="text-xs"
              onClick={() => {
                p.setPlacing(null);
                p.updateDraft((d) => ({ ...d, calibration: [] }));
              }}
            >
              <RotateCcw size={13} /> Clear
            </Button>
          ) : undefined
        }
      >
        <p className="mb-2 text-xs text-muted">
          {pan
            ? 'The ghost is drawn through the measured camera movement, so it needs these lines and a tracked runner. Thin dotted lines show where the camera model puts each line on the frame you are viewing: they should sit on the paint.'
            : 'Tap where each painted line meets the near edge of the runner’s lane, then where it meets the far edge. Two lines map distance linearly; a third makes it perspective-correct. Tracking uses the same lines as distance anchors.'}
        </p>
        <LinesEditor draft={draft} placing={p.placing} setPlacing={p.setPlacing} updateDraft={p.updateDraft} frame={p.frame} frameFor={p.frameFor} onSeek={p.onSeek} />
        <div className="micro mt-1">
          Mapping:{' '}
          {p.mapping === 'camera'
            ? 'solved camera (model est.)'
            : p.mapping === 'projective'
              ? 'perspective-correct (3 lines)'
              : p.mapping === 'linear'
                ? 'linear (2 lines)'
                : pan
                  ? 'needs both lines and tracking'
                  : 'needs start and finish lines'}
        </div>
      </Section>
    </div>
  );
}
