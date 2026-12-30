import { useMemo, useState } from 'react';
import { ArrowLeft, Download, Star, Trash2 } from 'lucide-react';
import type { Athlete, EventKey, PersonalRecord, Run } from '../types';
import { eventLabel, prKey } from '../types';
import { approvePR, deleteRun } from '../storage/db';
import { formatTimeWithUncertainty } from '../engine/timing';
import { LEGAL_WIND_MPS, RunDetails, windText } from './RunDetails';
import { Button } from './ui';

const timeOf = (r: Run) => formatTimeWithUncertainty(r.totalTimeS, r.uncertaintyS);
export const dayOf = (t: number) => new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

interface Props {
  athlete: Athlete;
  runs: readonly Run[];
  prs: readonly PersonalRecord[];
  onBack: () => void;
  onExport: () => void;
  onChanged: () => void;
}

/** One athlete: records, progress and every run, by event. */
export function AthletePage({ athlete, runs, prs, onBack, onExport, onChanged }: Props) {
  const events = useMemo(() => {
    const m = new Map<string, EventKey>();
    for (const r of runs) m.set(prKey(athlete.id, r.event), r.event);
    return [...m.entries()].sort((a, b) => a[1].distanceM - b[1].distanceM);
  }, [runs, athlete.id]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [doomed, setDoomed] = useState<string | null>(null);
  const key = events.some(([k]) => k === chosen) ? chosen : prs[0]?.key ?? events[0]?.[0] ?? null;
  const pr = prs.find((p) => p.key === key);
  const shown = runs.filter((r) => prKey(athlete.id, r.event) === key);
  return (
    <div data-testid="athlete-page">
      <div className="mb-4 flex items-center gap-2">
        <Button variant="ghost" onClick={onBack} aria-label="Back to the squad">
          <ArrowLeft size={18} />
        </Button>
        <div className="min-w-0 flex-1">
          <h3 className="head truncate text-3xl">{athlete.name}</h3>
          <p className="text-xs text-muted">
            {athlete.group ?? 'No group'} · {athlete.heightM.toFixed(2)} m{athlete.heightSet ? '' : ' (height not set)'}
          </p>
        </div>
        <Button className="text-xs" onClick={onExport} aria-label={`Export ${athlete.name}`}>
          <Download size={15} /> Export
        </Button>
      </div>
      {!events.length && <p className="py-8 text-center text-sm text-muted">No runs saved yet. Time a rep and save it from Results.</p>}
      {events.length > 0 && (
        <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Events">
          {events.map(([k, e]) => {
            const best = prs.find((p) => p.key === k);
            const run = best && runs.find((r) => r.id === best.runId);
            return (
              <button key={k} role="tab" aria-selected={k === key} onClick={() => setChosen(k)} className={`min-h-14 rounded-md border px-3 py-2 text-left ${k === key ? 'border-ghost1 bg-ghost1/10' : 'border-line hover:border-muted/60'}`}>
                <span className="block text-xs text-muted">{eventLabel(e)}</span>
                <span className="num text-lg font-semibold leading-tight">{run ? timeOf(run).value : '–'}</span>
              </button>
            );
          })}
        </div>
      )}
      {shown.length > 1 && <Progress runs={shown} prId={pr?.runId} />}
      <ul className="divide-y divide-line border-y border-line empty:hidden">
        {shown.map((r) => {
          const t = timeOf(r);
          const isPR = pr?.runId === r.id;
          return (
            <li key={r.id}>
              <button className="flex min-h-14 w-full items-center gap-3 px-1 py-2 text-left hover:bg-tint" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">{dayOf(r.recordedAt)}</span>
                  <span className="block truncate text-xs text-muted">
                    {[...(r.windMps === undefined ? [] : [`wind ${windText(r.windMps)}`]), ...r.tags, ...(r.notes ? [r.notes] : [])].join(' · ') || 'Add tags, wind or notes'}
                  </span>
                </span>
                {isPR && <span className="head rounded-sm bg-ahead px-2 py-1 text-sm text-bg">PR</span>}
                <span className="num text-right text-lg font-semibold">
                  {t.value}
                  <span className="ml-1 text-xs font-normal text-muted">{t.uncertainty}</span>
                </span>
              </button>
              {open === r.id && (
                <div className="rise space-y-3 px-1 pb-4 pt-1">
                  <RunDetails run={r} onChanged={onChanged} />
                  <p className="text-xs text-muted">
                    {r.method === 'tracked' ? 'Tracked from video' : 'Timed from marks; speeds are model est.'} · {Math.round(r.source.captureFps)} fps · {r.source.fileName}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {!isPR && (
                      <Button
                        className="text-xs"
                        onClick={async () => {
                          await approvePR(r);
                          onChanged();
                        }}
                      >
                        <Star size={15} /> Make this the PR
                      </Button>
                    )}
                    {doomed === r.id ? (
                      <>
                        <Button
                          variant="danger"
                          className="text-xs"
                          data-testid="confirm-delete-run"
                          onClick={async () => {
                            await deleteRun(r.id);
                            setDoomed(null);
                            onChanged();
                          }}
                        >
                          Delete {t.value} for good
                        </Button>
                        <Button variant="ghost" className="text-xs" onClick={() => setDoomed(null)}>
                          Keep it
                        </Button>
                      </>
                    ) : (
                      <Button variant="ghost" className="text-xs text-muted" onClick={() => setDoomed(r.id)}>
                        <Trash2 size={15} /> Delete run
                      </Button>
                    )}
                  </div>
                  {doomed === r.id && isPR && <p className="text-xs text-ghost2">This is the PR. The PR before it takes its place, if there is one.</p>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const W = 640;
const H = 150;

/** Times by date, faster is higher, each with its ±. The list below is the table view. */
function Progress({ runs, prId }: { runs: readonly Run[]; prId?: string }) {
  const s = [...runs].sort((a, b) => a.recordedAt - b.recordedAt);
  const lo = Math.min(...s.map((r) => r.totalTimeS - r.uncertaintyS));
  const hi = Math.max(...s.map((r) => r.totalTimeS + r.uncertaintyS));
  const span = Math.max(0.05, hi - lo);
  const t0 = s[0].recordedAt;
  const t1 = s[s.length - 1].recordedAt;
  // Runs of one day lie side by side.
  const x = (i: number) => 56 + (W - 80) * (t1 - t0 > 2 * 864e5 ? (s[i].recordedAt - t0) / (t1 - t0) : i / (s.length - 1));
  const y = (t: number) => 14 + ((t - lo) / span) * (H - 44);
  let best = Infinity;
  const bests = s.map((r) => (best = Math.min(best, r.totalTimeS)));
  return (
    <figure className="mb-4" data-testid="progress-chart">
      <figcaption className="micro mb-1">Progress · faster is higher</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`${s.length} runs from ${dayOf(t0)} to ${dayOf(t1)}, fastest ${Math.min(...s.map((r) => r.totalTimeS)).toFixed(2)} seconds`}>
        {[lo, (lo + hi) / 2, hi].map((t) => (
          <g key={t}>
            <line x1="52" x2={W - 8} y1={y(t)} y2={y(t)} stroke="var(--color-line)" />
            <text x="46" y={y(t) + 4} textAnchor="end" className="num" fontSize="12" fill="var(--color-muted)">
              {t.toFixed(2)}
            </text>
          </g>
        ))}
        <path d={bests.map((b, i) => (i ? `H${x(i)}V${y(b)}` : `M${x(0)},${y(b)}`)).join('')} fill="none" stroke="var(--color-ghost1)" strokeWidth="2" />
        {s.map((r, i) => (
          <g key={r.id}>
            <title>{`${dayOf(r.recordedAt)}: ${timeOf(r).value} ${timeOf(r).uncertainty} s`}</title>
            <line x1={x(i)} x2={x(i)} y1={y(r.totalTimeS - r.uncertaintyS)} y2={y(r.totalTimeS + r.uncertaintyS)} stroke="var(--color-muted)" strokeWidth="2" />
            <circle cx={x(i)} cy={y(r.totalTimeS)} r={r.id === prId ? 7 : 5} fill={r.id === prId ? 'var(--color-ahead)' : 'var(--color-ink)'} stroke="var(--color-panel)" strokeWidth="2" />
          </g>
        ))}
        <text x="56" y={H - 4} fontSize="12" fill="var(--color-muted)">
          {dayOf(t0)}
        </text>
        <text x={W - 8} y={H - 4} textAnchor="end" fontSize="12" fill="var(--color-muted)">
          {dayOf(t1)}
        </text>
      </svg>
      <p className="text-xs text-muted">The line is the best time so far; bars show the ±.</p>
    </figure>
  );
}

/** The fastest saved run of everybody, for one event. */
export function Leaderboard({ athletes, runs, onAthlete }: { athletes: readonly Athlete[]; runs: readonly Run[]; onAthlete: (id: string) => void }) {
  const byId = new Map(athletes.map((a) => [a.id, a]));
  const events = [...new Map(runs.map((r) => [prKey('', r.event), r.event])).entries()].sort((a, b) => a[1].distanceM - b[1].distanceM);
  const groups = [...new Set(athletes.flatMap((a) => (a.group ? [a.group] : [])))].sort();
  const [chosen, setChosen] = useState<string | null>(null);
  const [group, setGroup] = useState('');
  const [days, setDays] = useState(0);
  const [legal, setLegal] = useState(false);
  const count = (k: string) => runs.filter((r) => prKey('', r.event) === k).length;
  const key = chosen ?? (events.length ? events.reduce((a, b) => (count(b[0]) > count(a[0]) ? b : a))[0] : null);
  const best = new Map<string, Run>();
  for (const r of runs) {
    if (prKey('', r.event) !== key || (group && byId.get(r.athleteId)?.group !== group) || !byId.has(r.athleteId)) continue;
    if (days && r.recordedAt < Date.now() - days * 864e5) continue;
    if (legal && ((r.windMps ?? 0) > LEGAL_WIND_MPS || r.tags.includes('wind-aided'))) continue;
    const b = best.get(r.athleteId);
    if (!b || r.totalTimeS < b.totalTimeS) best.set(r.athleteId, r);
  }
  const rows = [...best.values()].sort((a, b) => a.totalTimeS - b.totalTimeS);
  if (!events.length) return <p className="py-8 text-center text-sm text-muted">Save a few runs and the squad is ranked here.</p>;
  const select = 'min-h-11 rounded-md border border-line bg-bg px-2 text-sm';
  return (
    <div data-testid="leaderboard">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <select aria-label="Leaderboard event" className={select} value={key ?? ''} onChange={(e) => setChosen(e.target.value)}>
          {events.map(([k, e]) => (
            <option key={k} value={k}>
              {eventLabel(e)}
            </option>
          ))}
        </select>
        {groups.length > 0 && (
          <select aria-label="Leaderboard group" className={select} value={group} onChange={(e) => setGroup(e.target.value)}>
            <option value="">All groups</option>
            {groups.map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        )}
        <select aria-label="Leaderboard period" className={select} value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={0}>All time</option>
          <option value={30}>Last 30 days</option>
          <option value={365}>Last year</option>
        </select>
        <label className="flex min-h-11 items-center gap-2 text-xs text-muted">
          <input type="checkbox" className="h-4 w-4 accent-ghost1" checked={legal} onChange={(e) => setLegal(e.target.checked)} /> Without wind-aided
        </label>
      </div>
      <ol className="divide-y divide-line border-y border-line empty:hidden">
        {rows.map((r, i) => (
          <li key={r.id}>
            <button className="flex min-h-14 w-full items-center gap-3 px-1 text-left hover:bg-tint" onClick={() => onAthlete(r.athleteId)}>
              <span className={`head w-8 text-3xl ${i ? 'text-muted' : 'text-ghost1'}`}>{i + 1}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{byId.get(r.athleteId)!.name}</span>
                <span className="block text-xs text-muted">
                  {dayOf(r.recordedAt)}
                  {r.windMps !== undefined && ` · wind ${windText(r.windMps)}`}
                </span>
              </span>
              <span className="num text-right">
                <span className="block text-lg font-semibold leading-tight">{timeOf(r).value}</span>
                <span className="block text-xs text-muted">{i ? `+${(r.totalTimeS - rows[0].totalTimeS).toFixed(2)}` : timeOf(r).uncertainty}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
      {!rows.length && <p className="py-6 text-center text-sm text-muted">Nobody matches these filters.</p>}
    </div>
  );
}
