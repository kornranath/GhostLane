import { memo, useState } from 'react';
import { Check, Download, Footprints, Share2, TriangleAlert, Trophy, X } from 'lucide-react';
import type { AnalysisDraft, Athlete, Run, RunnerDraft } from '../types';
import { eventLabel } from '../types';
import { compareSplits, gunTime, racePhases, stepsFromContacts, stepsFromCount } from '../engine/compare';
import { mpsToKmh } from '../engine/kinematics';
import { decimalsFor, formatTimeWithUncertainty } from '../engine/timing';
import type { PRComparison, RunnerResult } from '../state/analysis';
import { cardImage, download, fileNameFor, runCsv, shareOrDownload, type ExportedRun } from '../state/exportRun';
import { Button, ConfidenceBadge, Section, inputCls } from './ui';
import { RunDetails } from './RunDetails';
import { SpeedChart, type ChartGhost } from './SpeedChart';

export interface RunnerResultView {
  index: number;
  runner: RunnerDraft;
  result: RunnerResult | null;
  athlete: Athlete | undefined;
  pr: Run | null;
  comparison: PRComparison | null;
  savedRun: Run | null;
  savedAsPR: boolean;
  /** What the run is compared with: the ghosts of the active runner, the PR of the others. */
  ghosts: ChartGhost[];
  /** Race times of the marked ground contacts, s. */
  contactTimes: number[];
  active: boolean;
}

interface Props {
  draft: AnalysisDraft;
  views: RunnerResultView[];
  onSave: (index: number, approvePR: boolean) => void;
  busy: boolean;
  /** The active runner's chart is under the video already. */
  chartInDeck: boolean;
  onSeekTime: (t: number) => void;
  onPatch: (index: number, patch: Partial<RunnerDraft>) => void;
  onContact: () => void;
  onChanged: () => void;
  /** Takes the coach to where an athlete is assigned. */
  onAssign: () => void;
}

export const basisLabel = (r: RunnerResult) => (r.method === 'model-from-total' ? 'model est.' : r.method === 'tracked' ? (r.tracked?.leansOnModel ? 'model est.' : r.confidence === 'low' ? 'tracked est.' : 'tracked') : 'est.');

/** Memoised: nothing in it depends on the frame shown (the playhead gets it by context), and its charts are the largest
 *  thing on the page. */
export const ResultsPanel = memo(function ResultsPanel(p: Props) {
  if (p.views.every((v) => !v.result)) {
    return (
      <div className="px-6 py-10 text-center text-sm text-muted">
        <p className="head mb-2 text-2xl text-ink">No time yet</p>
        Mark the start and finish frames in <span className="text-ink">Analyse</span> to see the time, speeds and splits here.
      </div>
    );
  }
  return (
    <div>
      {p.views.map((v) => (
        <RunnerBlock key={v.runner.id} p={p} v={v} />
      ))}
    </div>
  );
});

const signed = (x: number, n = 2) => `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(n)}`;

function RunnerBlock({ p, v }: { p: Props; v: RunnerResultView }) {
  const { draft, onSave, busy } = p;
  const r = v.result;
  const name = v.athlete?.name ?? `Runner ${v.index + 1} (unassigned)`;
  if (!r) {
    return (
      <Section title={name}>
        <p className="text-xs text-muted">Not fully marked yet.</p>
      </Section>
    );
  }
  const event = draft.setup.event;
  const sd = Math.max(1, decimalsFor(r.uncertaintyS) - 1);
  const label = basisLabel(r);
  const other = v.ghosts[0];
  const against = other ? new Map(compareSplits(r.curve, other.curve, r.splits.map((s) => s.distanceM)).map((s) => [s.distanceM, s])) : null;
  const widest = against ? Math.max(0.03, ...[...against.values()].map((s) => Math.abs(s.gapS))) : 1;
  const phases = racePhases(r.curve, event.distanceM);
  const gun = event.startType === 'flying' ? null : gunTime(r.totalTimeS, r.uncertaintyS, v.runner.reactionS);
  const gunText = gun && formatTimeWithUncertainty(gun.timeS, gun.uncertaintyS);
  return (
    <Section title={name} right={<span className="micro">{eventLabel(event)}</span>}>
      <div className="mb-1 flex items-baseline gap-2" data-testid={`result-time-${v.index}`}>
        <span className="num text-6xl font-bold leading-none tracking-tighter">{r.formatted.value}</span>
        <span className="num text-lg text-muted">{r.formatted.uncertainty} s</span>
      </div>
      <div className="mb-3 text-xs text-muted">
        {event.startType === 'flying' ? 'Fly line to finish, torso.' : 'Timed from first movement to torso crossing.'} ± is one frame at {Math.round(draft.setup.captureFps)} fps on each mark, combined.
      </div>
      {/* People know official times, which start at the gun: beside the measured time, or it looks wrong. */}
      {gunText && (
        <p className="mb-3 text-sm" data-testid="gun-headline">
          From the gun, as official clocks count: about <span className="num font-semibold">{gunText.value}</span> <span className="num text-muted">{gunText.uncertainty} s · est.</span>
        </p>
      )}

      {r.tracked && r.tracked.finishMarkOffS !== null && (
        <label className="mb-3 flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" className="h-5 w-5" checked={!!v.runner.finishByMark} onChange={(e) => p.onPatch(v.index, { finishByMark: e.target.checked || undefined })} data-testid="finish-by-mark" />
          Time to my marked finish frame instead
        </label>
      )}

      {/* Above the buttons that save: a wrong mark makes a wrong PR, and a wrong ghost. */}
      {r.tracked?.markWarnings.map((w) => (
        <p key={w} className="mb-3 flex gap-2 rounded-md border border-ghost2/60 bg-ghost2/10 p-2 text-xs text-ghost2" role="alert" data-testid="mark-warning">
          <TriangleAlert size={16} className="shrink-0" /> <span>{w}</span>
        </p>
      ))}

      {v.comparison && v.athlete && !v.savedRun && (
        <div className={`mb-3 rounded-lg border-2 p-3 ${v.comparison.isNewPR ? 'border-ahead bg-ahead/10' : 'border-line bg-panel2'}`} data-testid={v.comparison.isNewPR ? 'pr-banner' : 'no-pr'}>
          {v.comparison.isNewPR ? (
            <>
              <div className="head flex items-center gap-2 text-4xl text-ahead">
                <Trophy size={26} /> NEW PR
              </div>
              <div className="num mt-1 text-sm">{v.comparison.text}</div>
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
      {!v.athlete && <p className="mb-3 rounded-md border border-line p-2 text-xs text-muted"><button type="button" className="min-h-11 text-left text-ink underline" onClick={p.onAssign}>Assign an athlete in Analyse</button> to save this run.</p>}
      {v.savedRun && (
        <div className="mb-4">
          <p className="mb-3 flex items-center gap-2 rounded-md border border-ahead/40 bg-ahead/10 p-2 text-xs text-ahead" data-testid="saved">
            <Check size={14} /> Saved{v.savedAsPR ? ' and approved as PR' : ''}.
          </p>
          <RunDetails key={v.savedRun.id} run={v.savedRun} onChanged={p.onChanged} />
        </div>
      )}

      <dl className="mb-4 grid grid-cols-2 gap-px overflow-hidden rounded-md border border-line bg-line">
        <Stat label={`Peak speed · ${label}`} value={r.stats.peakSpeedMps.toFixed(1)} unit="m/s" sub={`${mpsToKmh(r.stats.peakSpeedMps).toFixed(1)} km/h at ${r.stats.peakAtM.toFixed(0)} m`} />
        <Stat label="Average speed" value={r.stats.avgSpeedMps.toFixed(sd)} unit="m/s" sub={`${mpsToKmh(r.stats.avgSpeedMps).toFixed(sd)} km/h`} />
        {phases && event.startType !== 'flying' && phases.to30S !== null && event.distanceM > 30 && <Stat label={`First 30 m · ${label}`} value={phases.to30S.toFixed(2)} unit="s" sub={`near top speed ${phases.nearPeakFromM.toFixed(0)}–${phases.nearPeakToM.toFixed(0)} m`} />}
        {/* A model fitted to the total alone knows nothing about this runner's fading. */}
        {phases && r.method === 'tracked' && event.startType !== 'flying' && event.distanceM >= 60 && r.stats.peakAtM <= event.distanceM - 10 && <Stat label={`Lost by the finish · ${label}`} value={(100 * phases.fadeShare).toFixed(0)} unit="%" sub="of top speed" />}
      </dl>

      {!(p.chartInDeck && v.active) && <SpeedChart curve={r.curve} distanceM={event.distanceM} ghosts={v.ghosts} estLabel={label} live={v.active} onSeekTime={v.active ? p.onSeekTime : undefined} />}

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
            {against && (
              <th className="max-w-24 truncate py-1 pl-3 text-right font-normal" title={other.label}>
                vs {other.label}
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {r.splits.map((s) => {
            const g = against?.get(s.distanceM);
            const level = !g || Math.abs(g.gapS) < 0.005;
            return (
              <tr key={s.distanceM} className="border-t border-line">
                <td className="py-1.5">
                  {s.distanceM} m {!s.direct && <span className="text-[10px] text-muted">{label}</span>}
                </td>
                <td className="py-1.5 text-right">{s.timeS.toFixed(s.direct ? r.formatted.decimals : Math.min(2, r.formatted.decimals))}</td>
                <td className="py-1.5 text-right">{s.segmentS.toFixed(Math.min(2, r.formatted.decimals))}</td>
                <td className="py-1.5 text-right">{s.segmentSpeedMps.toFixed(1)}</td>
                {against && (
                  <td className={`relative py-1.5 pl-3 text-right ${level ? 'text-muted' : g.gapS < 0 ? 'text-ahead' : 'text-behind'}`}>
                    {g ? signed(g.gapS) : '–'}
                    {g && !level && <span className="absolute bottom-0 right-0 h-0.5 bg-current" style={{ width: `${(100 * Math.abs(g.gapS)) / widest}%` }} />}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-muted">
        {r.method === 'tracked'
          ? `Splits and speeds ${r.tracked?.leansOnModel ? 'estimated' : 'measured'} from the tracked torso (${r.tracked?.mapping === 'projective-lines' ? 'exact line map' : r.tracked?.mapping === 'runner-relative' ? 'runner-relative fallback' : 'camera model'}${r.tracked && r.tracked.distanceSigmaM > 0 ? `, distances ±${r.tracked.distanceSigmaM.toFixed(r.tracked.distanceSigmaM < 0.1 ? 2 : 1)} m` : ''}). Speed is smoothed over ~1 s; the first 1.5 s blends in a sprint model fitted to the measured distances.`
          : r.method === 'model-from-total'
            ? `No tracking yet: splits and speeds come from a sprint model fitted to the total time, with τ = ${r.model.tau.toFixed(2)} s (${r.tauSource === 'history' ? 'from this athlete’s fitted runs' : 'default'}). Add an anchor to fit τ.`
            : `Splits from a sprint model fitted through the anchors (τ = ${r.model.tau.toFixed(2)} s).`}
      </p>
      {r.warnings
        .filter((w) => !r.tracked?.markWarnings.includes(w))
        .map((w) => (
          <p key={w} className="mt-1 text-xs text-ghost2">
            {w}
          </p>
        ))}

      {gun && gunText && (
        <div className="mt-4 flex items-end justify-between gap-3 border-t border-line pt-4" data-testid="gun-time">
          <div>
            <div className="micro">From the gun · est.</div>
            <div className="num text-2xl font-semibold">
              {gunText.value} <span className="text-sm font-normal text-muted">{gunText.uncertainty} s</span>
            </div>
            <p className="mt-1 text-xs text-muted">{gun.assumed ? 'Official clocks start at the gun. This adds a typical reaction of 0.16 s.' : 'With the reaction time you entered.'} Not an official time.</p>
          </div>
          <NumberBox label="Reaction s" step="0.001" placeholder="0.16" value={v.runner.reactionS} valid={(x) => x >= 0 && x < 1} onChange={(reactionS) => p.onPatch(v.index, { reactionS })} />
        </div>
      )}
      <Steps p={p} v={v} r={r} />
      <ExportButtons v={v} r={r} name={name} label={label} draft={draft} />
    </Section>
  );
}

function Stat({ label, value, unit, sub }: { label: string; value: string; unit: string; sub?: string }) {
  return (
    <div className="bg-panel p-3 last:odd:col-span-2">
      <dt className="mb-1 text-[11px] text-muted">{label}</dt>
      <dd className="num text-2xl font-semibold leading-none">
        {value}
        <span className="ml-1.5 font-sans text-xs font-normal text-muted">{unit}</span>
      </dd>
      {sub && <dd className="mt-1 text-[11px] text-muted">{sub}</dd>}
    </div>
  );
}

function NumberBox({ label, value, valid, onChange, step, placeholder }: { label: string; value: number | undefined; valid: (x: number) => boolean; onChange: (x: number | undefined) => void; step: string; placeholder?: string }) {
  return (
    <label className="w-24 shrink-0">
      <span className="micro mb-1 block">{label}</span>
      <input
        type="number"
        min="0"
        step={step}
        placeholder={placeholder}
        className={`${inputCls} num`}
        value={value ?? ''}
        onChange={(e) => {
          const x = Number(e.target.value);
          if (e.target.value === '') onChange(undefined);
          else if (Number.isFinite(x) && valid(x)) onChange(x);
        }}
      />
    </label>
  );
}

function Steps({ p, v, r }: { p: Props; v: RunnerResultView; r: RunnerResult }) {
  const D = p.draft.setup.event.distanceM;
  const height = v.athlete?.heightM ?? 1.75;
  const n = v.runner.contacts?.length ?? 0;
  const part = stepsFromContacts(v.contactTimes, r.curve, height);
  const all = v.runner.steps ? stepsFromCount(v.runner.steps, D, r.totalTimeS, height) : null;
  const line = (s: NonNullable<typeof all>) => (
    <span className="num">
      {s.lengthM.toFixed(2)} m · {s.ratePerS.toFixed(2)} steps/s <span className="text-muted">({s.lengthPerHeight.toFixed(2)} × height)</span>
    </span>
  );
  return (
    <div className="mt-4 border-t border-line pt-4" data-testid="steps">
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0 text-sm">
          <div className="micro mb-1">Step length and rate</div>
          {all ? line(all) : <p className="text-xs text-muted">Count the steps from start to finish and enter them (halves are fine).</p>}
        </div>
        <NumberBox label="Steps" step="0.5" value={v.runner.steps} valid={(x) => x > 0 && x < 400} onChange={(steps) => p.onPatch(v.index, { steps })} />
      </div>
      {v.active && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button className="text-xs" onClick={p.onContact} data-testid="mark-contact">
              <Footprints size={15} /> Foot down here (K)
            </Button>
            {n > 0 && (
              <Button variant="ghost" className="text-xs" onClick={() => p.onPatch(v.index, { contacts: undefined })}>
                <X size={14} /> Clear {n}
              </Button>
            )}
          </div>
          <p className="mt-2 text-xs text-muted">
            {part ? (
              <span className="text-sm text-ink">
                {part.fromM.toFixed(0)}–{part.toM.toFixed(0)} m: {line(part)}
              </span>
            ) : (
              'For one part of the run: step to each ground contact and mark it, at least three in a row.'
            )}
          </p>
        </div>
      )}
    </div>
  );
}

function ExportButtons({ v, r, name, label, draft }: { v: RunnerResultView; r: RunnerResult; name: string; label: string; draft: AnalysisDraft }) {
  const [showName, setShowName] = useState(false);
  const [state, setState] = useState<string | null>(null);
  const data = (): ExportedRun => ({
    name, event: draft.setup.event, recordedAt: v.savedRun?.recordedAt ?? Date.now(), timeText: r.formatted.value, uncertaintyText: r.formatted.uncertainty, totalTimeS: r.totalTimeS, uncertaintyS: r.uncertaintyS,
    basis: label, confidence: r.confidence, curve: r.curve, splits: r.splits, peakMps: r.stats.peakSpeedMps, windMps: v.savedRun?.windMps, isPR: v.savedAsPR,
  });
  return (
    <div className="mt-4 border-t border-line pt-4">
      <div className="flex flex-wrap gap-2">
        <Button
          className="text-xs"
          data-testid="share-card"
          onClick={async () => {
            try {
              const d = data();
              const done = await shareOrDownload(await cardImage(d, showName), fileNameFor(d, 'png'));
              setState(done === 'saved' ? 'Picture saved to your downloads.' : null);
            } catch (e) {
              setState(e instanceof Error ? e.message : 'The picture could not be made.');
            }
          }}
        >
          <Share2 size={15} /> Result picture
        </Button>
        <Button
          className="text-xs"
          data-testid="export-csv"
          onClick={() => {
            const d = data();
            download(new Blob(['\ufeff', runCsv(d)], { type: 'text/csv;charset=utf-8' }), fileNameFor(d, 'csv'));
            setState('Table saved to your downloads.');
          }}
        >
          <Download size={15} /> Table (CSV)
        </Button>
      </div>
      <label className="mt-1 flex min-h-11 items-center gap-2 text-xs text-muted">
        <input type="checkbox" className="h-4 w-4 accent-ghost1" checked={showName} onChange={(e) => setShowName(e.target.checked)} /> Show the athlete’s name on the picture
      </label>
      {state && (
        <p className="text-xs text-muted" role="status">
          {state}
        </p>
      )}
    </div>
  );
}
