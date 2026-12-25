import { memo } from 'react';
import { Check, Trophy } from 'lucide-react';
import type { AnalysisDraft, Athlete, Run } from '../types';
import { eventLabel } from '../types';
import { mpsToKmh } from '../engine/kinematics';
import { decimalsFor } from '../engine/timing';
import type { PRComparison, RunnerResult } from '../state/analysis';
import { Button, ConfidenceBadge, Section } from './ui';
import { SpeedChart } from './SpeedChart';

export interface RunnerResultView {
  index: number;
  result: RunnerResult | null;
  athlete: Athlete | undefined;
  pr: Run | null;
  comparison: PRComparison | null;
  savedRun: Run | null;
  savedAsPR: boolean;
}

interface Props {
  draft: AnalysisDraft;
  views: RunnerResultView[];
  onSave: (index: number, approvePR: boolean) => void;
  busy: boolean;
}

/** Memoised: nothing in it depends on the frame shown, and its charts are the largest thing on the page. */
export const ResultsPanel = memo(function ResultsPanel({ draft, views, onSave, busy }: Props) {
  if (views.every((v) => !v.result)) {
    return (
      <div className="p-6 text-sm text-muted">
        Mark the start and finish frames in <span className="text-ink">Analyse</span> to see the time, speeds and splits here.
      </div>
    );
  }
  return (
    <div>
      {views.map((v) => (
        <RunnerBlock key={v.index} draft={draft} v={v} onSave={onSave} busy={busy} />
      ))}
    </div>
  );
});

function RunnerBlock({ draft, v, onSave, busy }: { draft: AnalysisDraft; v: RunnerResultView; onSave: Props['onSave']; busy: boolean }) {
  const r = v.result;
  const name = v.athlete?.name ?? `Runner ${v.index + 1} (unassigned)`;
  if (!r) {
    return (
      <Section title={name}>
        <p className="text-xs text-muted">Not fully marked yet.</p>
      </Section>
    );
  }
  const sd = Math.max(1, decimalsFor(r.uncertaintyS) - 1);
  const label = r.method === 'model-from-total' ? 'model est.' : r.method === 'tracked' ? (r.tracked?.leansOnModel ? 'model est.' : r.confidence === 'low' ? 'tracked est.' : 'tracked') : 'est.';
  return (
    <Section title={`${name} · ${eventLabel(draft.setup.event)}`}>
      <div className="mb-1 flex items-baseline gap-2" data-testid={`result-time-${v.index}`}>
        <span className="num text-4xl font-semibold tracking-tight">{r.formatted.value}</span>
        <span className="num text-lg text-muted">{r.formatted.uncertainty} s</span>
      </div>
      <div className="mb-3 text-xs text-muted">
        {draft.setup.event.startType === 'flying' ? 'Fly line to finish, torso.' : 'Timed from first movement to torso crossing.'} ± is one frame at {Math.round(draft.setup.captureFps)} fps on each mark, combined.
      </div>

      {v.comparison && v.athlete && !v.savedRun && (
        <div
          className={`mb-3 rounded-lg border-2 p-3 ${v.comparison.isNewPR ? 'border-ahead bg-ahead/10' : 'border-line bg-panel2'}`}
          data-testid={v.comparison.isNewPR ? 'pr-banner' : 'no-pr'}
        >
          {v.comparison.isNewPR ? (
            <>
              <div className="flex items-center gap-2 text-lg font-bold tracking-wider text-ahead">
                <Trophy size={20} /> NEW PR
              </div>
              <div className="num text-sm">{v.comparison.text}</div>
              {v.comparison.withinUncertainty && v.comparison.combinedUncertaintyS !== null && (
                <div className="mt-1 text-xs text-ghost2" data-testid="pr-within-uncertainty">
                  The improvement is smaller than the combined uncertainty (±{v.comparison.combinedUncertaintyS.toFixed(r.formatted.decimals)} s), so it may not be real. Your call.
                </div>
              )}
            </>
          ) : (
            <div className="num text-sm text-muted">{v.comparison.text} (PR stands)</div>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            {v.comparison.isNewPR && (
              <Button variant="primary" disabled={busy} onClick={() => onSave(v.index, true)} data-testid="approve-pr">
                Approve as PR
              </Button>
            )}
            <Button disabled={busy} onClick={() => onSave(v.index, false)} data-testid="save-run">
              {v.comparison.isNewPR ? 'Save as normal run' : 'Save run'}
            </Button>
          </div>
        </div>
      )}
      {!v.athlete && <p className="mb-3 rounded-md border border-line p-2 text-xs text-muted">Assign an athlete in Analyse to save this run.</p>}
      {v.savedRun && (
        <p className="mb-3 flex items-center gap-2 rounded-md border border-ahead/40 bg-ahead/10 p-2 text-xs text-ahead" data-testid="saved">
          <Check size={14} /> Saved{v.savedAsPR ? ' and approved as PR' : ''}.
        </p>
      )}

      <div className="mb-3 grid grid-cols-2 gap-2">
        <Stat label="Avg speed" value={`${r.stats.avgSpeedMps.toFixed(sd)} m/s`} sub={`${mpsToKmh(r.stats.avgSpeedMps).toFixed(sd)} km/h`} />
        <Stat
          label={`Peak speed · ${label}`}
          value={`${r.stats.peakSpeedMps.toFixed(1)} m/s`}
          sub={`${mpsToKmh(r.stats.peakSpeedMps).toFixed(1)} km/h · at ${r.stats.peakAtM.toFixed(0)} m`}
        />
      </div>

      <SpeedChart
        run={{ label: 'This run', curve: r.curve, color: '#F3F6FC' }}
        pr={v.pr && v.pr.id !== v.savedRun?.id ? { label: 'PR', curve: v.pr.curve, color: '#00E5FF', dashed: true } : null}
        estLabel={label}
      />

      <div className="mb-1 flex items-center justify-between">
        <div className="micro">Splits</div>
        <ConfidenceBadge level={r.confidence} label={label} />
      </div>
      <table className="num w-full text-xs">
        <thead>
          <tr className="text-muted">
            <th className="py-1 text-left font-normal">Dist</th>
            <th className="py-1 text-right font-normal">Time</th>
            <th className="py-1 text-right font-normal">Split</th>
            <th className="py-1 text-right font-normal">m/s</th>
          </tr>
        </thead>
        <tbody>
          {r.splits.map((s) => (
            <tr key={s.distanceM} className="border-t border-line">
              <td className="py-1">
                {s.distanceM} m {!s.direct && <span className="text-[10px] text-muted">{label}</span>}
              </td>
              <td className="py-1 text-right">{s.timeS.toFixed(s.direct ? r.formatted.decimals : Math.min(2, r.formatted.decimals))}</td>
              <td className="py-1 text-right">{s.segmentS.toFixed(Math.min(2, r.formatted.decimals))}</td>
              <td className="py-1 text-right">{s.segmentSpeedMps.toFixed(1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-muted">
        {r.method === 'tracked'
          ? `Splits and speeds ${r.tracked?.leansOnModel ? 'estimated' : 'measured'} from the tracked torso (${r.tracked?.mapping === 'projective-lines' ? 'exact line map' : r.tracked?.mapping === 'runner-relative' ? 'runner-relative fallback' : 'camera model'}${r.tracked && r.tracked.distanceSigmaM > 0 ? `, distances ±${r.tracked.distanceSigmaM.toFixed(r.tracked.distanceSigmaM < 0.1 ? 2 : 1)} m` : ''}). Speed is smoothed over ~1 s; the first 1.5 s blends in a sprint model fitted to the measured distances.`
          : r.method === 'model-from-total'
          ? `No tracking yet: splits and speeds come from a sprint model fitted to the total time, with τ = ${r.model.tau.toFixed(2)} s (${r.tauSource === 'history' ? 'from this athlete’s fitted runs' : 'default'}). Add an anchor to fit τ.`
          : `Splits from a sprint model fitted through the anchors (τ = ${r.model.tau.toFixed(2)} s).`}
      </p>
      {r.warnings.map((w) => (
        <p key={w} className="mt-1 text-xs text-ghost2">
          {w}
        </p>
      ))}
    </Section>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-md border border-line bg-bg p-2">
      <div className="micro mb-0.5 !text-[9.5px]">{label}</div>
      <div className="num text-base">{value}</div>
      {sub && <div className="num text-[11px] text-muted">{sub}</div>}
    </div>
  );
}
