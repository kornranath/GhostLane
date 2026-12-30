import { FolderOpen, PlayCircle } from 'lucide-react';
import type { Athlete, PersonalRecord, Run } from '../types';
import { eventLabel } from '../types';
import { formatTimeWithUncertainty } from '../engine/timing';
import { Button } from './ui';

interface Props {
  loading: string | null;
  onOpen: () => void;
  onDemo: () => void;
  onGuide: () => void;
  onSquad: () => void;
  onAthlete: (id: string) => void;
  athletes: readonly Athlete[];
  runs: readonly Run[];
  prs: readonly PersonalRecord[];
}

const STEPS = [
  { title: 'Mark', text: 'Step to the first movement and the finish. You get the time with an honest ±.' },
  { title: 'Track', text: 'Tap the runner. Speed and splits are measured from the video, on this device.' },
  { title: 'Race', text: 'A ghost runs the PR, a teammate or a target time in the same lane.' },
];

/** Lanes seen from beside the track, with a runner's light chasing the ghost's. */
function Lanes() {
  // Every line runs through one vanishing point far to the right.
  const lanes = [0, 1, 2, 3, 4, 5, 6, 7];
  const at = (i: number, x: number) => 330 + (i - 1) * 52 * (1 - x / 1900);
  return (
    <svg className="lanes" viewBox="0 0 1200 700" preserveAspectRatio="xMidYMid slice" aria-hidden>
      <defs>
        {['ink', 'ghost1'].map((c) => (
          <linearGradient key={c} id={`streak-${c}`} x1="0" x2="1">
            <stop offset="0" stopColor={`var(--color-${c})`} stopOpacity="0" />
            <stop offset="1" stopColor={`var(--color-${c})`} />
          </linearGradient>
        ))}
        <linearGradient id="lane-fade" x1="0" x2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.12" />
          <stop offset="0.6" stopColor="#fff" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.5" />
        </linearGradient>
        <mask id="lane-mask">
          <rect width="1200" height="700" fill="url(#lane-fade)" />
        </mask>
      </defs>
      <g mask="url(#lane-mask)">
        {lanes.map((i) => (
          <line key={i} x1="0" x2="1200" y1={at(i, 0)} y2={at(i, 1200)} strokeWidth="2" />
        ))}
        <line x1="1010" x2="960" y1={at(0, 1010)} y2={at(7, 960)} strokeWidth="9" />
        <g className="streak">
          <polygon points={`0,${at(3.5, 0) - 1} 520,${at(3.5, 520) - 4} 520,${at(3.5, 520) + 4}`} fill="url(#streak-ghost1)" />
        </g>
        <g className="streak late">
          <polygon points={`0,${at(4.5, 0) - 1} 520,${at(4.5, 520) - 4} 520,${at(4.5, 520) + 4}`} fill="url(#streak-ink)" />
        </g>
      </g>
    </svg>
  );
}

export function StartPage(p: Props) {
  const name = new Map(p.athletes.map((a) => [a.id, a.name]));
  const isPR = new Set(p.prs.map((x) => x.runId));
  const recent = p.runs.filter((r) => name.has(r.athleteId) && !r.isDemo).slice(0, 4);
  return (
    <main className="relative flex flex-1 flex-col overflow-y-auto overflow-x-hidden">
      <div className="relative flex min-h-[430px] flex-1 items-center px-5 py-10 sm:px-12 lg:px-20">
        <Lanes />
        <div className="rise relative max-w-2xl">
          <h1 className="head mb-5 text-[clamp(3.4rem,11vw,7.5rem)] !leading-[0.86]">
            Time a rep. <span className="block text-ghost1">Race the ghost.</span>
          </h1>
          <p className="mb-7 max-w-md text-base text-muted">Film a sprint from the side, open the video and race the next rep against the PR. Your videos never leave this device.</p>
          {p.loading ? (
            <p className="flex min-h-12 items-center text-sm text-ghost1" role="status">
              {p.loading}
            </p>
          ) : (
            <div className="flex flex-wrap gap-3">
              <Button variant="primary" className="min-h-12 !px-5 !text-base" onClick={p.onOpen}>
                <FolderOpen size={18} /> Open a video
              </Button>
              <Button className="min-h-12 !px-5 !text-base" onClick={p.onDemo} data-testid="load-demo">
                <PlayCircle size={18} /> Load demo
              </Button>
            </div>
          )}
          <div className="mt-5 flex gap-5 text-sm text-muted">
            <button className="min-h-11 underline-offset-4 hover:text-ink hover:underline" onClick={p.onGuide}>
              How to film
            </button>
            <button className="min-h-11 underline-offset-4 hover:text-ink hover:underline" onClick={p.onSquad}>
              {p.athletes.length ? `Squad (${p.athletes.length})` : 'Set up your squad'}
            </button>
          </div>
        </div>
      </div>
      {recent.length > 0 ? (
        <div className="relative border-t border-line bg-panel px-5 py-5 sm:px-12 lg:px-20" data-testid="recent-runs">
          <h2 className="head mb-3 text-xl">Latest runs</h2>
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {recent.map((r) => (
              <li key={r.id} className="rounded-md border border-line">
                <button className="flex min-h-16 w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-tint" onClick={() => p.onAthlete(r.athleteId)}>
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{name.get(r.athleteId)}</span>
                    <span className="block text-xs text-muted">
                      {eventLabel(r.event)}
                      {isPR.has(r.id) && <span className="ml-1.5 font-semibold text-ahead">PR</span>}
                    </span>
                  </span>
                  <span className="num text-xl font-semibold">{formatTimeWithUncertainty(r.totalTimeS, r.uncertaintyS).value}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <ol className="relative grid border-t border-line bg-panel sm:grid-cols-3">
          {STEPS.map((s, i) => (
            <li key={s.title} className="border-line px-5 py-5 max-sm:border-b sm:px-8 sm:not-last:border-r">
              <div className="head mb-1 text-2xl">
                <span className="mr-2 text-ghost1">{i + 1}</span>
                {s.title}
              </div>
              <p className="max-w-xs text-sm text-muted">{s.text}</p>
            </li>
          ))}
        </ol>
      )}
    </main>
  );
}
