import { Plus, RotateCcw, X } from 'lucide-react';
import type { AnalysisDraft } from '../types';
import type { Placing } from '../state/lines';
import { GHOST_COLORS, MAX_GHOSTS, type GhostOption, type TargetInfo } from '../state/ghosts';
import { LinesEditor } from './LinesEditor';
import { Button, Field, Section, Segmented, inputCls } from './ui';

interface Props {
  draft: AnalysisDraft;
  options: GhostOption[];
  choices: string[];
  setChoices: (k: string[]) => void;
  /** Label of the ghost behind each choice; null where there is none. */
  labels: (string | null)[];
  targetText: string;
  setTargetText: (v: string) => void;
  target: TargetInfo | null;
  figure: boolean;
  setFigure: (v: boolean) => void;
  targetOfficial: boolean;
  setTargetOfficial: (v: boolean) => void;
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
  /** This run's time, offered as a target while there is no saved run to race. */
  suggestedTarget: string | null;
}

const onOff = [
  { value: 'on' as const, label: 'On' },
  { value: 'off' as const, label: 'Off' },
];

/** Ghost choice, display options, and the line placement the pace line needs. */
export function GhostPanel(p: Props) {
  const { draft } = p;
  const pan = draft.setup.cameraKind === 'pan';
  const set = (i: number, v: string) => p.setChoices(p.choices.map((c, j) => (j === i ? v : c)));
  const groups = [...new Set(p.options.map((o) => o.group))];
  return (
    <div>
      <Section title="Race against">
        {p.choices.map((choice, i) => (
          <div key={i} className="mb-3">
            <div className="flex items-center gap-2">
              <span className="h-9 w-1.5 shrink-0 -skew-x-12" style={{ background: `var(--color-ghost${i + 1})` }} aria-hidden />
              <select aria-label={i ? `Ghost ${i + 1} source` : 'Ghost source'} className={inputCls} value={choice} onChange={(e) => set(i, e.target.value)} data-testid={i ? `ghost-source-${i + 1}` : 'ghost-source'}>
                <option value="auto">Athlete’s PR (default)</option>
                {groups.map((g) => (
                  <optgroup key={g} label={g}>
                    {p.options
                      .filter((o) => o.group === g)
                      .map((o) => (
                        <option key={o.key} value={o.key}>
                          {o.label}
                        </option>
                      ))}
                  </optgroup>
                ))}
                <option value="best">Fastest in the squad</option>
                <option value="target">Target time…</option>
                {i === 0 && <option value="none">No ghost</option>}
              </select>
              {i > 0 && (
                <Button variant="ghost" aria-label={`Remove ghost ${i + 1}`} className="shrink-0" onClick={() => p.setChoices(p.choices.filter((_, j) => j !== i))}>
                  <X size={16} />
                </Button>
              )}
            </div>
            {choice === 'target' && (
              <div className="ml-3.5 mt-2">
                <label className="flex items-center gap-2 text-sm">
                  <input aria-label="Target time in seconds" type="number" step="0.01" min="1" placeholder="e.g. 11.20" className={`${inputCls} num !w-32`} value={p.targetText} onChange={(e) => p.setTargetText(e.target.value)} data-testid="target-time" />
                  <span className="text-muted">seconds</span>
                </label>
                {draft.setup.event.startType !== 'flying' && (
                  <label className="flex min-h-11 items-center gap-2 text-sm">
                    <input type="checkbox" className="h-5 w-5" checked={p.targetOfficial} onChange={(e) => p.setTargetOfficial(e.target.checked)} data-testid="target-official" />
                    Official time (from the gun)
                  </label>
                )}
                {p.target && (
                  <p className={`mt-1 text-xs ${p.target.warning ? 'text-ghost2' : 'text-muted'}`}>
                    {p.target.warning ?? (p.target.basis === 'pr' ? 'Runs like the athlete’s PR, evenly sped up to this time.' : 'Runs like a typical sprint over this distance (model est.).')}
                  </p>
                )}
              </div>
            )}
            {choice !== 'none' && choice !== 'target' && !p.labels[i] && <p className="ml-3.5 mt-1 text-xs text-muted">{i ? 'Nothing to show here: no such run, or it is already racing.' : 'No saved run for this event yet.'}</p>}
          </div>
        ))}
        {p.choices.length < MAX_GHOSTS && p.choices[0] !== 'none' && (
          <Button className="w-full text-xs" onClick={() => p.setChoices([...p.choices, p.choices.includes('target') ? 'best' : 'target'])} data-testid="add-ghost">
            <Plus size={15} /> Add a ghost ({p.choices.length} of {GHOST_COLORS.length})
          </Button>
        )}
        {p.notice && (
          <p className="mt-3 rounded-md border border-ghost2/40 bg-ghost2/10 p-2 text-xs text-ghost2" data-testid="ghost-notice">
            {p.notice}
          </p>
        )}
        {p.notice && p.suggestedTarget && !p.options.length && !p.choices.includes('target') && (
          <Button
            className="mt-2"
            onClick={() => {
              p.setTargetOfficial(false);
              p.setTargetText(p.suggestedTarget!);
              p.setChoices(['target']);
            }}
            data-testid="race-target"
          >
            Race a target of {p.suggestedTarget} s
          </Button>
        )}
      </Section>

      <Section title="Display">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Show ghosts (G)">
            <Segmented<'on' | 'off'> ariaLabel="Ghost visibility" value={p.ghostsOn ? 'on' : 'off'} onChange={(v) => p.setGhostsOn(v === 'on')} options={onOff} />
          </Field>
          <Field label="Clock and speed">
            <Segmented<'on' | 'off'> ariaLabel="HUD" value={p.hud ? 'on' : 'off'} onChange={(v) => p.setHud(v === 'on')} options={onOff} />
          </Field>
        </div>
        <Field label={`Opacity · ${Math.round(p.opacity * 100)}%`}>
          <input aria-label="Ghost opacity" type="range" min={0.2} max={1} step={0.05} value={p.opacity} onChange={(e) => p.setOpacity(Number(e.target.value))} className="w-full" />
        </Field>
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
        <div className="mt-1 text-xs text-muted">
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
