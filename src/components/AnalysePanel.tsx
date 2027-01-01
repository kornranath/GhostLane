import { AlertTriangle, Check, Crosshair, Flag, Plus, Trash2, UserPlus } from 'lucide-react';
import { rememberEvent } from '../state/lastEvent';
import type { AnalysisDraft, Athlete, CameraPosition, ClipSetup, RunnerDraft, StartType } from '../types';
import { SLOWMO_REALTIME_THRESHOLD_FPS } from '../engine/timing';
import type { TimingMode } from '../sources/FrameSource';
import { Button, Field, Section, Segmented, inputCls } from './ui';

const EVENTS: { id: string; label: string; distanceM: number; startType?: StartType }[] = [
  { id: '30fly', label: '30 m fly', distanceM: 30, startType: 'flying' },
  { id: '40', label: '40 m', distanceM: 40 },
  { id: '60', label: '60 m', distanceM: 60 },
  { id: '100', label: '100 m', distanceM: 100 },
  { id: '150', label: '150 m', distanceM: 150 },
  { id: '200', label: '200 m', distanceM: 200 },
  { id: '400', label: '400 m', distanceM: 400 },
];

interface Props {
  draft: AnalysisDraft;
  fileFps: number;
  timingMode: TimingMode;
  athletes: Athlete[];
  activeRunner: number;
  setActiveRunner: (i: number) => void;
  updateDraft: (fn: (d: AnalysisDraft) => AnalysisDraft) => void;
  frame: number;
  /** Real seconds since the active runner's start mark, if marked. */
  formatFrame: (n: number) => string;
  onSeek: (n: number) => void;
  onMarkStart: () => void;
  onMarkFinish: () => void;
  onAddAnchor: (distanceM: number) => void;
  anchorDist: string;
  setAnchorDist: (v: string) => void;
  openSquad: () => void;
  /** The one thing to do next, or null. */
  next: string | null;
  /** What is done, in order. */
  steps: { label: string; done: boolean }[];
}

const NEW_ATHLETE = '__new';

export function AnalysePanel(p: Props) {
  const { draft, updateDraft } = p;
  const setup = draft.setup;
  const setSetup = (patch: Partial<ClipSetup>) => {
    if (patch.event) rememberEvent(patch.event);
    updateDraft((d) => ({ ...d, setup: { ...d.setup, ...patch } }));
  };
  const runner = draft.runners[p.activeRunner];
  const { anchorDist, setAnchorDist } = p;
  const eventId = EVENTS.find((e) => e.distanceM === setup.event.distanceM && (e.startType ?? null) === (setup.event.startType === 'flying' ? 'flying' : null))?.id ?? 'custom';

  const updateRunner = (i: number, patch: Partial<RunnerDraft>) =>
    updateDraft((d) => ({ ...d, runners: d.runners.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));

  const realTimeFile = p.fileFps >= SLOWMO_REALTIME_THRESHOLD_FPS;

  return (
    <div>
      <div className="border-b border-line px-4 pb-4 pt-3">
        <ol className="flex gap-1" aria-label="Progress">
          {p.steps.map((s, i) => {
            const now = !s.done && p.steps.slice(0, i).every((x) => x.done);
            return (
              <li key={s.label} className="flex-1" aria-current={now ? 'step' : undefined}>
                <span className={`block h-1.5 -skew-x-12 ${s.done ? 'bg-ahead' : now ? 'bg-ghost1' : 'bg-line'}`} />
                <span className={`mt-1.5 flex items-center gap-1 text-[11px] ${s.done || now ? 'text-ink' : 'text-muted'}`}>
                  {s.label}
                  {s.done && <Check size={12} className="text-ahead" aria-label="done" />}
                </span>
              </li>
            );
          })}
        </ol>
        {p.next && (
          <p className="mt-3 text-sm" data-testid="next-step">
            <span className="font-semibold text-ghost1">Next:</span> {p.next}
          </p>
        )}
      </div>
      <Section title="Clip">
        <Field label="Event">
          <div className="flex gap-2">
            <select
              aria-label="Event"
              className={inputCls}
              value={setup.eventAnswered === false ? '' : eventId}
              onChange={(e) => {
                const ev = EVENTS.find((x) => x.id === e.target.value);
                if (ev) setSetup({ eventAnswered: true, event: { distanceM: ev.distanceM, startType: ev.startType ?? (setup.event.startType === 'flying' ? 'blocks' : setup.event.startType) } });
              }}
            >
              {setup.eventAnswered === false && <option value="">Choose the distance…</option>}
              {EVENTS.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.label}
                </option>
              ))}
              <option value="custom">Custom…</option>
            </select>
            {eventId === 'custom' && (
              <input
                aria-label="Custom distance in metres"
                type="number"
                min={5}
                max={400}
                step={1}
                className={`${inputCls} !w-28 num`}
                value={setup.event.distanceM}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v > 0) setSetup({ event: { ...setup.event, distanceM: v } });
                }}
              />
            )}
          </div>
          {setup.event.distanceM > 100 && (
            <span className="mt-1 block text-xs text-muted">Timing and records work for {setup.event.distanceM} m. The ghost overlay is straights-only in v1.</span>
          )}
        </Field>
        <Field label="Start type" hint={setup.event.startType === 'flying' ? 't = 0 when the torso crosses the fly line.' : 'Timed from first movement (reaction time not included).'}>
          <Segmented<StartType>
            ariaLabel="Start type"
            value={setup.event.startType}
            onChange={(v) => setSetup({ event: { ...setup.event, startType: v } })}
            options={[
              { value: 'blocks', label: 'Blocks' },
              { value: 'standing', label: 'Standing' },
              { value: 'flying', label: 'Flying' },
            ]}
          />
        </Field>
        {realTimeFile ? (
          <Field label="Frame rate">
            <div className="num text-sm">
              {p.fileFps.toFixed(p.fileFps % 1 ? 2 : 0)} fps real-time file <span className="text-muted">(no slow-mo factor)</span>
            </div>
          </Field>
        ) : (
          <Field label="Was this filmed in slow motion?" hint={<SlowMoHint />}>
            <Segmented<string>
              ariaLabel="Slow motion factor"
              value={setup.slowMoAnswered ? String(setup.slowMoFactor) : ''}
              onChange={(v) => {
                const f = Number(v);
                setSetup({ slowMoFactor: f, captureFps: p.fileFps * f, slowMoAnswered: true });
              }}
              options={[
                { value: '1', label: 'No' },
                { value: '4', label: '4× (120→30)' },
                { value: '8', label: '8× (240→30)' },
              ]}
            />
            <div className="mt-2 flex items-center gap-2 text-xs text-muted">
              <span>Custom capture fps</span>
              <input
                aria-label="Custom capture frame rate"
                type="number"
                min={p.fileFps}
                step={1}
                className={`${inputCls} !min-h-9 !w-24 num`}
                value={Math.round(setup.captureFps)}
                onChange={(e) => {
                  const cap = Number(e.target.value);
                  if (cap >= p.fileFps) setSetup({ captureFps: cap, slowMoFactor: cap / p.fileFps, slowMoAnswered: true });
                }}
              />
              <span className="num">→ {setup.slowMoFactor.toFixed(2)}×</span>
            </div>
          </Field>
        )}
        {p.timingMode === 'observed' && (
          <p className="mb-3 flex gap-2 rounded-md border border-ghost2/40 bg-ghost2/10 p-2 text-xs text-ghost2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            Frame timestamps could not be read from this file, so frame times are measured while you play and step. Play the clip once at 1× before marking.
          </p>
        )}
        <Field label="Camera" hint="Panning: the camera turns, tilts or zooms to follow the runner. Tripod: it does not move at all.">
          <Segmented<string>
            ariaLabel="Camera"
            value={setup.cameraAnswered === false ? '' : setup.cameraKind}
            onChange={(v) => setSetup({ cameraKind: v === 'tripod' ? 'tripod' : 'pan', cameraAnswered: true })}
            options={[
              { value: 'tripod', label: 'Tripod' },
              { value: 'pan', label: 'Panning' },
            ]}
          />
        </Field>
        <Field label="Where was the camera?">
          <Segmented<CameraPosition>
            ariaLabel="Camera position"
            value={setup.cameraPosition}
            onChange={(v) => setSetup({ cameraPosition: v })}
            options={[
              { value: 'nearStart', label: 'Near start' },
              { value: 'middle', label: 'Middle' },
              { value: 'nearFinish', label: 'Near finish' },
            ]}
          />
        </Field>
      </Section>

      <Section
        title="Athletes in clip"
        right={
          <Button
            variant="ghost"
            className="!min-h-9 text-xs"
            onClick={() =>
              updateDraft((d) => ({ ...d, runners: [...d.runners, { id: crypto.randomUUID?.() ?? String(Date.now()), athleteId: null, startFrame: d.runners[0]?.startFrame ?? null, finishFrame: null, anchors: [] }] }))
            }
          >
            <Plus size={14} /> Runner
          </Button>
        }
      >
        {p.athletes.length === 0 && (
          <Button className="mb-2 w-full" onClick={p.openSquad}>
            <UserPlus size={16} /> Add athletes to your squad
          </Button>
        )}
        {draft.runners.map((r, i) => (
          <div key={r.id} className={`mb-2 flex items-center gap-2 rounded-md border p-1.5 ${i === p.activeRunner ? 'border-ghost1/60 bg-ghost1/5' : 'border-line'}`}>
            <button
              aria-label={`Select runner ${i + 1}`}
              onClick={() => p.setActiveRunner(i)}
              className={`num flex h-9 w-9 shrink-0 items-center justify-center rounded text-xs font-bold ${i === p.activeRunner ? 'bg-ghost1 text-on1' : 'bg-panel2 text-muted'}`}
            >
              {i + 1}
            </button>
            <select
              aria-label={`Athlete for runner ${i + 1}`}
              className={`${inputCls} !min-h-9`}
              value={r.athleteId ?? ''}
              onChange={(e) => (e.target.value === NEW_ATHLETE ? p.openSquad() : updateRunner(i, { athleteId: e.target.value || null, savedRunId: undefined }))}
            >
              <option value="">Unassigned</option>
              {p.athletes.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
              <option value={NEW_ATHLETE}>New athlete…</option>
            </select>
            {draft.runners.length > 1 && (
              <Button variant="ghost" aria-label={`Remove runner ${i + 1}`} className="!min-h-9 !min-w-9" onClick={() => {
                updateDraft((d) => ({ ...d, runners: d.runners.filter((_, j) => j !== i) }));
                p.setActiveRunner(0);
              }}>
                <Trash2 size={14} />
              </Button>
            )}
          </div>
        ))}
      </Section>

      {runner && (
        <Section title={`Mark runner ${p.activeRunner + 1}`}>
          {runner.suggested && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-ghost2/40 bg-ghost2/10 p-2 text-xs text-ghost2">
              <span>Start and finish are suggestions. Step through and confirm or re-mark.</span>
              <Button className="!min-h-9 text-xs" onClick={() => updateRunner(p.activeRunner, { suggested: false })}>
                Confirm
              </Button>
            </div>
          )}
          <MarkRow
            label={setup.event.startType === 'flying' ? 'Start · torso on fly line' : 'Start · first movement'}
            frame={runner.startFrame}
            shortcut="S"
            onMark={p.onMarkStart}
            onGo={() => runner.startFrame !== null && p.onSeek(runner.startFrame)}
            formatFrame={p.formatFrame}
            icon={<Crosshair size={15} />}
            testId="mark-start"
          />
          <MarkRow
            label="Finish · torso crosses"
            frame={runner.finishFrame}
            shortcut="F"
            onMark={p.onMarkFinish}
            onGo={() => runner.finishFrame !== null && p.onSeek(runner.finishFrame)}
            formatFrame={p.formatFrame}
            icon={<Flag size={15} />}
            testId="mark-finish"
          />
          <div className="mt-3">
            <div className="micro mb-1">Extra anchors (optional)</div>
            {runner.anchors.map((a, i) => (
              <div key={i} className="mb-1 flex items-center gap-2 text-xs">
                <span className="num w-14">{a.distanceM} m</span>
                <button className="num text-muted underline-offset-2 hover:underline" onClick={() => p.onSeek(a.frame)}>
                  {p.formatFrame(a.frame)}
                </button>
                <Button variant="ghost" aria-label="Remove anchor" className="!min-h-8 !min-w-8 ml-auto" onClick={() => updateRunner(p.activeRunner, { anchors: runner.anchors.filter((_, j) => j !== i) })}>
                  <Trash2 size={13} />
                </Button>
              </div>
            ))}
            <div className="flex items-center gap-2">
              <input aria-label="Anchor distance in metres" type="number" min={1} max={setup.event.distanceM - 1} className={`${inputCls} !min-h-10 !w-20 num`} value={anchorDist} onChange={(e) => setAnchorDist(e.target.value)} />
              <span className="text-xs text-muted">m</span>
              <Button className="!min-h-10 flex-1 text-xs" onClick={() => Number(anchorDist) > 0 && Number(anchorDist) < setup.event.distanceM && p.onAddAnchor(Number(anchorDist))}>
                <Plus size={14} /> Torso crosses line here (A)
              </Button>
            </div>
            <p className="mt-1 text-xs text-muted">Relay marks or another event’s start line. One anchor lets the speed curve be fitted rather than assumed.</p>
          </div>
        </Section>
      )}
    </div>
  );
}

function MarkRow(props: { label: string; frame: number | null; shortcut: string; onMark: () => void; onGo: () => void; formatFrame: (n: number) => string; icon: React.ReactNode; testId: string }) {
  return (
    <div className="mb-2 flex items-center gap-2">
      <Button className="flex-1 justify-start" onClick={props.onMark} data-testid={props.testId}>
        {props.icon}
        <span className="text-left text-xs">
          {props.label}
          <span className="ml-1 text-muted">({props.shortcut})</span>
        </span>
      </Button>
      <button
        onClick={props.onGo}
        disabled={props.frame === null}
        className="num min-h-11 w-28 rounded-md border border-line px-2 text-right text-xs text-muted hover:text-ink disabled:opacity-50"
        aria-label={`Go to ${props.label}`}
      >
        {props.frame === null ? 'not marked' : props.formatFrame(props.frame)}
      </button>
    </div>
  );
}

function SlowMoHint() {
  return (
    <>
      iPhone “Slo-mo” exports can contain speed ramps (normal → slow → normal), which make a single factor wrong. Share the original file where possible.
    </>
  );
}
