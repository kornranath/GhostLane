import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, FolderOpen, PanelRight, PlayCircle, Users, X } from 'lucide-react';
import type { AnalysisDraft, CalibrationLine } from './types';
import { eventLabel } from './types';
import type { FrameSource } from './sources/FrameSource';
import { VideoFileSource } from './sources/VideoFileSource';
import { SyntheticSource } from './sources/SyntheticSource';
import type { SyntheticFps, SyntheticVariantId } from './sources/syntheticScene';
import { getDraft, putRun, approvePR, saveDraft, uuid, hasDemoData } from './storage/db';
import { decimalsFor, detectSlowMo } from './engine/timing';
import { gapAt, ghostStateAt, formatGapDistance, formatGapTime, type Gap } from './engine/ghost';
import { mpsToKmh } from './engine/kinematics';
import { modelV } from './engine/sprintModel';
import { buildPaceLineGeometry } from './render/paceLineGeometry';
import { buildRun, comparePR, computeRunnerResult, ghostFromRun, runnerDistanceAt } from './state/analysis';
import { ensureDemoDraft, seedDemoData } from './state/demo';
import { useSquad } from './state/useSquad';
import { VideoStage, type StageOverlay } from './components/VideoStage';
import { Transport } from './components/Transport';
import { AnalysePanel } from './components/AnalysePanel';
import { GhostPanel, type GhostOption } from './components/GhostPanel';
import { ResultsPanel, type RunnerResultView } from './components/ResultsPanel';
import { SquadDialog } from './components/SquadDialog';
import { FilmingGuide } from './components/FilmingGuide';
import { Button, Tabs } from './components/ui';
import { formatTimeWithUncertainty } from './engine/timing';

type Tab = 'analyse' | 'ghosts' | 'results';
const GHOST_COLOR = '#00E5FF';

const DEMOS: { id: string; variant: SyntheticVariantId; fps: SyntheticFps; label: string }[] = [
  { id: 'tripod60-60', variant: 'tripod60', fps: 60, label: 'Tripod 60 m · 60 fps' },
  { id: 'tripod60-30', variant: 'tripod60', fps: 30, label: 'Tripod 60 m · 30 fps' },
  { id: 'tripod60-240', variant: 'tripod60', fps: 240, label: 'Tripod 60 m · 240 fps' },
  { id: 'pan100-60', variant: 'pan100', fps: 60, label: 'Panning 100 m · 60 fps' },
];

export default function App() {
  const squad = useSquad();
  const [source, setSource] = useState<FrameSource | null>(null);
  const [draft, setDraft] = useState<AnalysisDraft | null>(null);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState(1);
  const [active, setActive] = useState(0);
  const [tab, setTab] = useState<Tab>('analyse');
  const [ghostChoice, setGhostChoice] = useState('auto');
  const [ghostsOn, setGhostsOn] = useState(true);
  const [opacity, setOpacity] = useState(0.85);
  const [hud, setHud] = useState(true);
  const [placing, setPlacing] = useState<number | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<'squad' | 'guide' | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [anchorDist, setAnchorDist] = useState('30');
  const fileInput = useRef<HTMLInputElement>(null);

  // ---------------- Source lifecycle ----------------

  const replaceSource = useCallback((s: FrameSource, d: AnalysisDraft) => {
    setSource((old) => {
      if (old && old !== s) old.dispose();
      return s;
    });
    setDraft(d);
    setFrame(s.currentFrame());
    setActive(0);
    setPlacing(null);
    setGhostChoice('auto');
    setPlaying(false);
  }, []);

  useEffect(() => {
    if (!source) return;
    const off = source.onFrame((f) => {
      setFrame(f);
      setPlaying(source.isPlaying());
    });
    const el = source.element;
    const sync = () => setPlaying(source.isPlaying());
    el.addEventListener('pause', sync);
    el.addEventListener('play', sync);
    el.addEventListener('ended', sync);
    return () => {
      off();
      el.removeEventListener('pause', sync);
      el.removeEventListener('play', sync);
      el.removeEventListener('ended', sync);
    };
  }, [source]);

  const openFile = useCallback(
    async (file: File) => {
      setError(null);
      setLoading('Opening video…');
      try {
        const s = await VideoFileSource.open(file, setLoading);
        const existing = await getDraft(s.fingerprint.id);
        const ask = detectSlowMo(s.fileFps).ask;
        const d: AnalysisDraft = existing ?? {
          fingerprint: s.fingerprint.id,
          fileName: file.name,
          setup: { event: { distanceM: 60, startType: 'blocks' }, slowMoFactor: 1, captureFps: s.fileFps, cameraPosition: 'middle', cameraKind: 'tripod', slowMoAnswered: !ask },
          runners: [{ id: uuid(), athleteId: null, startFrame: null, finishFrame: null, anchors: [] }],
          calibration: [],
          step: 'setup',
          updatedAt: Date.now(),
        };
        replaceSource(s, d);
        setTab('analyse');
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(null);
      }
    },
    [replaceSource],
  );

  const loadDemo = useCallback(
    async (variant: SyntheticVariantId = 'tripod60', fps: SyntheticFps = 60) => {
      setError(null);
      setLoading('Preparing demo…');
      try {
        if (!(await hasDemoData())) await seedDemoData();
        await squad.refresh();
        const s = new SyntheticSource(variant, fps);
        const d = await ensureDemoDraft(variant, fps, await getDraft(s.fingerprint.id));
        replaceSource(s, d);
        setTab(variant === 'tripod60' ? 'results' : 'analyse');
      } finally {
        setLoading(null);
      }
    },
    [replaceSource, squad],
  );

  // Autosave the draft at every change.
  useEffect(() => {
    if (!draft) return;
    const id = setTimeout(() => void saveDraft(draft), 300);
    return () => clearTimeout(id);
  }, [draft]);

  const updateDraft = useCallback((fn: (d: AnalysisDraft) => AnalysisDraft) => setDraft((d) => (d ? fn(d) : d)), []);

  // ---------------- Transport ----------------

  const seekState = useRef<{ busy: boolean; pending: number | null }>({ busy: false, pending: null });
  const seek = useCallback(
    async (n: number) => {
      if (!source) return;
      const clamped = Math.max(0, Math.min(source.frameCount() - 1, Math.round(n)));
      setFrame(clamped);
      const st = seekState.current;
      st.pending = clamped;
      if (st.busy) return;
      st.busy = true;
      try {
        while (st.pending !== null) {
          const t = st.pending;
          st.pending = null;
          await source.seekToFrame(t);
        }
      } finally {
        st.busy = false;
        setPlaying(false);
      }
    },
    [source],
  );

  const togglePlay = useCallback(() => {
    if (!source) return;
    if (source.isPlaying()) source.pause();
    else source.play(rate);
    setPlaying(source.isPlaying());
  }, [source, rate]);

  const step = useCallback((delta: number) => void seek((source?.currentFrame() ?? frame) + delta), [seek, source, frame]);

  // ---------------- Marks ----------------

  const patchActive = useCallback(
    (fn: (r: AnalysisDraft['runners'][number]) => AnalysisDraft['runners'][number]) =>
      updateDraft((d) => ({ ...d, step: d.step === 'setup' ? 'mark' : d.step, runners: d.runners.map((r, i) => (i === active ? { ...fn(r), savedRunId: undefined } : r)) })),
    [updateDraft, active],
  );
  const markStart = useCallback(() => patchActive((r) => ({ ...r, startFrame: frame, suggested: false })), [patchActive, frame]);
  const markFinish = useCallback(() => patchActive((r) => ({ ...r, finishFrame: frame, suggested: false })), [patchActive, frame]);
  const addAnchor = useCallback(
    (distanceM: number) => patchActive((r) => ({ ...r, anchors: [...r.anchors.filter((a) => a.distanceM !== distanceM), { distanceM, frame }].sort((a, b) => a.frame - b.frame) })),
    [patchActive, frame],
  );

  // ---------------- Derived: results ----------------

  const setup = draft?.setup;
  const results = useMemo(() => {
    if (!source || !draft) return [];
    return draft.runners.map((r) =>
      computeRunnerResult({ pts: source.pts, frameTime: (n) => source.frameTime(n), runner: r, setup: draft.setup, historyTaus: squad.historyTaus(r.athleteId) }),
    );
  }, [source, draft, squad]);

  const views: RunnerResultView[] = useMemo(() => {
    if (!draft) return [];
    return draft.runners.map((r, i) => {
      const result = results[i] ?? null;
      const athlete = r.athleteId ? squad.athleteById.get(r.athleteId) : undefined;
      const pr = squad.prRunFor(r.athleteId, draft.setup.event);
      const savedRun = r.savedRunId ? squad.runById.get(r.savedRunId) ?? null : null;
      return {
        index: i,
        result,
        athlete,
        pr,
        comparison: result ? comparePR(result.totalTimeS, result.uncertaintyS, pr) : null,
        savedRun,
        savedAsPR: !!savedRun && pr?.id === savedRun.id,
      };
    });
  }, [draft, results, squad]);

  const onSave = useCallback(
    async (index: number, approve: boolean) => {
      if (!draft || !source) return;
      const r = draft.runners[index];
      const result = results[index];
      if (!r?.athleteId || !result) return;
      setBusy(true);
      try {
        const run = buildRun(uuid(), r.athleteId, result, draft.setup, { fileName: draft.fileName, fingerprint: draft.fingerprint, fileFps: source.fileFps, isDemo: source.kind === 'synthetic' });
        await putRun(run);
        if (approve) await approvePR(run);
        updateDraft((d) => ({ ...d, step: 'results', runners: d.runners.map((x, j) => (j === index ? { ...x, savedRunId: run.id } : x)) }));
        await squad.refresh();
      } finally {
        setBusy(false);
      }
    },
    [draft, source, results, updateDraft, squad],
  );

  // ---------------- Derived: ghost ----------------

  const activeRunner = draft?.runners[active];
  const ghostOptions: (GhostOption & { runId: string; athleteId: string })[] = useMemo(() => {
    if (!draft) return [];
    return squad.prs
      .filter((p) => p.event.distanceM === draft.setup.event.distanceM && p.event.startType === draft.setup.event.startType)
      .flatMap((p) => {
        const run = squad.runById.get(p.runId);
        const a = squad.athleteById.get(p.athleteId);
        if (!run || !a) return [];
        const t = formatTimeWithUncertainty(run.totalTimeS, run.uncertaintyS).value;
        const own = p.athleteId === activeRunner?.athleteId;
        return [{ key: p.key, label: own ? `PR ${t}` : `${a.name.split(' ')[0].toUpperCase()} ${t}`, color: GHOST_COLOR, runId: run.id, athleteId: a.id }];
      });
  }, [draft, squad, activeRunner?.athleteId]);

  const resolvedGhostKey = useMemo(() => {
    if (ghostChoice === 'none') return null;
    if (ghostChoice === 'auto') return ghostOptions.find((o) => o.athleteId === activeRunner?.athleteId)?.key ?? null;
    return ghostOptions.some((o) => o.key === ghostChoice) ? ghostChoice : null;
  }, [ghostChoice, ghostOptions, activeRunner?.athleteId]);

  const ghost = useMemo(() => {
    const opt = ghostOptions.find((o) => o.key === resolvedGhostKey);
    if (!opt) return null;
    const run = squad.runById.get(opt.runId)!;
    return ghostFromRun(run, squad.athleteById.get(opt.athleteId), GHOST_COLOR, opt.label);
  }, [ghostOptions, resolvedGhostKey, squad]);

  const calibration: CalibrationLine[] = useMemo(() => {
    if (!draft) return [];
    // Start/finish lines follow the current event distance.
    return draft.calibration.map((l) => ({ ...l, distanceM: l.role === 'start' ? 0 : l.role === 'finish' ? draft.setup.event.distanceM : l.distanceM }));
  }, [draft]);
  const geometry = useMemo(() => (draft?.setup.cameraKind === 'tripod' ? buildPaceLineGeometry(calibration) : null), [calibration, draft?.setup.cameraKind]);

  const activeResult = results[active] ?? null;
  const tReal = source && setup && activeRunner?.startFrame != null ? (source.frameTime(frame) - source.frameTime(activeRunner.startFrame)) / setup.slowMoFactor : null;
  const ghostState = ghost && tReal !== null ? ghostStateAt(ghost, tReal) : null;
  const gap: Gap | null = ghost && tReal !== null && tReal >= 0 && activeResult && setup ? gapAt(ghost, tReal, runnerDistanceAt(activeResult, setup, tReal)) : null;
  const gapColor = gap ? (gap.runnerAhead ? '#00E676' : '#FF3B5C') : null;
  const gapText = gap ? `${formatGapDistance(gap.distanceM)} · ${formatGapTime(gap.timeS)}` : null;

  const ghostNotice = (() => {
    if (!draft) return null;
    if (draft.setup.cameraKind === 'pan') return 'On panning clips the ghost overlay needs tracking (Milestone 3). Gaps still show in the HUD.';
    if (!ghost) return ghostOptions.length ? 'No ghost selected.' : `No PR saved for ${eventLabel(draft.setup.event)} yet. Save and approve a run first.`;
    if (activeRunner?.startFrame == null) return 'Mark the runner’s start so the ghost can sync to t = 0.';
    if (!geometry) return 'Place the start and finish lines below to draw the ghost on the video.';
    if (!activeResult) return 'Mark the finish to see the live gap (model est.).';
    return null;
  })();

  const overlay: StageOverlay = {
    geometry,
    paceLines:
      ghost && ghostState && ghostsOn && geometry
        ? [{ distanceM: ghostState.d, color: ghost.color, label: ghost.label, gapText: gapText ? `${gapText} est.` : null, gapColor, opacity: ghostState.opacity * opacity, heightM: ghost.heightM }]
        : [],
    calibration,
    showCalibration: tab === 'ghosts' || placing !== null,
    placing,
  };

  // ---------------- Keyboard ----------------

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA') && (t as HTMLInputElement).type !== 'range') return;
      if (!source || modal) return;
      if (e.key === ' ') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        step((e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1));
      } else if (e.key === 's' || e.key === 'S') markStart();
      else if (e.key === 'f' || e.key === 'F') markFinish();
      else if (e.key === 'a' || e.key === 'A') {
        const d = Number(anchorDist);
        if (d > 0 && setup && d < setup.event.distanceM) addAnchor(d);
      } else if (e.key === 'g' || e.key === 'G') setGhostsOn((v) => !v);
      else if (e.key === 'Escape') setPlacing(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [source, modal, togglePlay, step, markStart, markFinish, addAnchor, anchorDist, setup]);

  // ---------------- Render helpers ----------------

  const formatFrame = useCallback((n: number) => (source ? `#${n} · ${source.frameTime(n).toFixed(3)}s` : `#${n}`), [source]);
  const clockDec = setup ? Math.min(2, decimalsFor(1 / setup.captureFps)) : 2;
  const clock = (() => {
    if (tReal === null) return { text: '—', tag: 'MARK START' };
    if (tReal < 0) return { text: (0).toFixed(clockDec), tag: setup?.event.startType === 'flying' ? 'APPROACH' : 'SET' };
    if (activeResult && tReal >= activeResult.totalTimeS) return { text: activeResult.formatted.value, tag: 'FINISH' };
    return { text: tReal.toFixed(clockDec), tag: 'RUNNING' };
  })();
  const liveSpeed = activeResult && tReal !== null && tReal >= 0 && tReal <= activeResult.totalTimeS && setup ? modelV(activeResult.model, setup.event.startType, tReal) : null;

  const markers = activeRunner
    ? [
        ...(activeRunner.startFrame != null ? [{ frame: activeRunner.startFrame, color: '#00E5FF', label: 'Start' }] : []),
        ...(activeRunner.finishFrame != null ? [{ frame: activeRunner.finishFrame, color: '#F3F6FC', label: 'Finish' }] : []),
        ...activeRunner.anchors.map((a) => ({ frame: a.frame, color: '#FFB800', label: `${a.distanceM} m` })),
      ]
    : [];

  return (
    <div
      className="app-shell"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const f = e.dataTransfer.files[0];
        if (f) void openFile(f);
      }}
    >
      <header className="app-header flex min-w-0 items-center gap-2 overflow-hidden border-b border-line bg-bg px-3 py-1.5">
        <div className="mr-auto flex items-center gap-2">
          <img src="/favicon.svg" alt="" className="h-7 w-7" />
          <span className="hidden text-sm font-semibold tracking-[0.2em] min-[400px]:inline">GHOSTLANE</span>
        </div>
        <input ref={fileInput} type="file" accept="video/*,.mp4,.mov,.m4v,.webm" className="hidden" onChange={(e) => e.target.files?.[0] && void openFile(e.target.files[0])} />
        <Button onClick={() => fileInput.current?.click()} aria-label="Open video">
          <FolderOpen size={16} /> <span className="hidden sm:inline">Open video</span>
        </Button>
        <select
          aria-label="Load a demo clip"
          className="h-11 w-[5.75rem] min-w-0 rounded-md border border-line bg-panel2 px-2 text-sm sm:w-auto"
          value=""
          onChange={(e) => {
            const d = DEMOS.find((x) => x.id === e.target.value);
            e.currentTarget.blur(); // arrow keys must step frames, not switch demos
            if (d) void loadDemo(d.variant, d.fps);
          }}
        >
          <option value="">Demo…</option>
          {DEMOS.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label}
            </option>
          ))}
        </select>
        <Button onClick={() => setModal('squad')} aria-label="Squad">
          <Users size={16} /> <span className="hidden sm:inline">Squad</span>
        </Button>
        <Button variant="ghost" onClick={() => setModal('guide')} aria-label="How to film">
          <BookOpen size={16} />
        </Button>
      </header>

      {error && (
        <div role="alert" className="flex items-start justify-between gap-2 border-b border-behind/40 bg-behind/10 px-4 py-2 text-sm text-behind">
          <span>{error}</span>
          <button className="text-xs underline" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {!source || !draft ? (
        <EmptyState loading={loading} onOpen={() => fileInput.current?.click()} onDemo={() => void loadDemo()} onGuide={() => setModal('guide')} onSquad={() => setModal('squad')} athletes={squad.athletes.length} />
      ) : (
        <div className="workspace">
          <div className="stage-col">
            <div className="stage-wrap">
              <VideoStage
                source={source}
                overlay={overlay}
                onCalibrationChange={(lines) => updateDraft((d) => ({ ...d, calibration: lines.map((l, i) => ({ ...l, distanceM: d.calibration[i]?.distanceM ?? l.distanceM })) }))}
                onPlaced={() => setPlacing(null)}
              >
                {hud && (
                  <>
                    <div className="pointer-events-none absolute left-2 top-2 rounded-md bg-black/65 px-2.5 py-1.5" data-testid="hud-clock">
                      <div className="micro !text-[9.5px]">
                        {eventLabel(draft.setup.event)} · {clock.tag}
                      </div>
                      <div className="num text-2xl font-semibold leading-tight">{clock.text}</div>
                    </div>
                    <div className="pointer-events-none absolute right-2 top-2 flex flex-col items-end gap-1">
                      {liveSpeed !== null && (
                        <div className="rounded-md bg-black/65 px-2.5 py-1 text-right">
                          <div className="micro !text-[9.5px]">speed · model est.</div>
                          <div className="num text-sm">
                            {liveSpeed.toFixed(1)} m/s <span className="text-muted">{mpsToKmh(liveSpeed).toFixed(0)} km/h</span>
                          </div>
                        </div>
                      )}
                      {ghost && gap && ghostState && ghostState.phase !== 'gone' && (
                        <div className="num rounded-full border bg-black/70 px-3 py-1 text-xs" style={{ borderColor: gapColor ?? undefined }} data-testid="hud-gap">
                          <span className="text-ink">{ghost.label}</span>{' '}
                          <span style={{ color: gapColor ?? undefined }}>{gapText}</span> <span className="text-muted">est.</span>
                        </div>
                      )}
                    </div>
                  </>
                )}
                {placing !== null && (
                  <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full bg-ghost1 px-3 py-1 text-xs font-semibold text-bg">
                    Tap where the {calibration[placing]?.distanceM ?? ''} m line meets the runner’s lane
                  </div>
                )}
                <button className="landscape-only absolute right-2 bottom-16 z-10 h-11 w-11 items-center justify-center rounded-full bg-black/70" aria-label="Toggle panel" onPointerDown={(e) => e.stopPropagation()} onClick={() => setRailOpen((v) => !v)}>
                  <PanelRight size={18} />
                </button>
              </VideoStage>
              {loading && <div className="absolute inset-0 flex items-center justify-center bg-black/60 text-sm">{loading}</div>}
            </div>
            <Transport
              frame={frame}
              frameCount={source.frameCount()}
              playing={playing}
              rate={rate}
              timeLabel={`frame ${frame + 1}/${source.frameCount()} · ${source.frameTime(frame).toFixed(3)} s${tReal !== null ? ` · t ${tReal >= 0 ? '+' : ''}${tReal.toFixed(clockDec)} s` : ''}`}
              markers={markers}
              onTogglePlay={togglePlay}
              onStep={step}
              onSeek={(n) => void seek(n)}
              onRate={(r) => {
                setRate(r);
                source.setRate(r);
              }}
            />
          </div>
          <aside className={`rail ${railOpen ? 'open' : ''}`} aria-label="Analysis panel">
            <button className="landscape-only micro min-h-11 items-center justify-end gap-1 border-b border-line px-4 !text-ink" onClick={() => setRailOpen(false)} aria-label="Close panel">
              Close panel <X size={14} />
            </button>
            <Tabs<Tab>
              value={tab}
              onChange={setTab}
              tabs={[
                { value: 'analyse', label: 'Analyse' },
                { value: 'ghosts', label: 'Ghosts' },
                { value: 'results', label: 'Results', badge: views.some((v) => v.comparison?.isNewPR && !v.savedRun && v.athlete) ? <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-ahead align-middle" /> : undefined },
              ]}
            />
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="micro truncate px-4 pt-2 !normal-case !tracking-normal" title={source.name}>
                {source.name} · {source.fileFps.toFixed(source.fileFps % 1 ? 2 : 0)} fps · {source.timingMode === 'pts-table' ? 'frame times from file' : source.timingMode === 'synthetic' ? 'synthetic demo' : 'frame times measured'}
              </div>
              {tab === 'analyse' && (
                <AnalysePanel
                  draft={draft}
                  fileFps={source.fileFps}
                  timingMode={source.timingMode}
                  athletes={squad.athletes}
                  activeRunner={active}
                  setActiveRunner={setActive}
                  updateDraft={updateDraft}
                  frame={frame}
                  formatFrame={formatFrame}
                  onSeek={(n) => void seek(n)}
                  onMarkStart={markStart}
                  onMarkFinish={markFinish}
                  onAddAnchor={addAnchor}
                  anchorDist={anchorDist}
                  setAnchorDist={setAnchorDist}
                  openSquad={() => setModal('squad')}
                />
              )}
              {tab === 'ghosts' && (
                <GhostPanel
                  draft={draft}
                  options={ghostOptions}
                  choice={ghostChoice}
                  setChoice={setGhostChoice}
                  resolvedKey={resolvedGhostKey}
                  ghostsOn={ghostsOn}
                  setGhostsOn={setGhostsOn}
                  opacity={opacity}
                  setOpacity={setOpacity}
                  hud={hud}
                  setHud={setHud}
                  placing={placing}
                  setPlacing={setPlacing}
                  updateDraft={updateDraft}
                  geometryKind={geometry?.kind ?? null}
                  notice={ghostNotice}
                />
              )}
              {tab === 'results' && <ResultsPanel draft={draft} views={views} onSave={(i, a) => void onSave(i, a)} busy={busy} />}
            </div>
          </aside>
        </div>
      )}

      {modal === 'squad' && <SquadDialog athletes={squad.athletes} prs={squad.prs} runs={squad.runs} onClose={() => setModal(null)} onChanged={() => void squad.refresh()} />}
      {modal === 'guide' && <FilmingGuide onClose={() => setModal(null)} />}
    </div>
  );
}

function EmptyState({ loading, onOpen, onDemo, onGuide, onSquad, athletes }: { loading: string | null; onOpen: () => void; onDemo: () => void; onGuide: () => void; onSquad: () => void; athletes: number }) {
  return (
    <main className="flex flex-1 items-center justify-center overflow-auto p-6">
      <div className="max-w-md text-center">
        <h1 className="mb-2 text-2xl font-semibold tracking-tight">Time a rep. Race the ghost.</h1>
        <p className="mb-6 text-sm text-muted">
          Load a side-on video of a sprint. Mark the start and finish frames to get the time with its uncertainty, then race any later rep against the PR. Everything stays on this device.
        </p>
        {loading ? (
          <p className="text-sm text-ghost1">{loading}</p>
        ) : (
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-center">
            <Button variant="primary" onClick={onOpen}>
              <FolderOpen size={16} /> Open a video
            </Button>
            <Button onClick={onDemo} data-testid="load-demo">
              <PlayCircle size={16} /> Load demo
            </Button>
          </div>
        )}
        <div className="mt-6 flex justify-center gap-4 text-xs text-muted">
          <button className="underline-offset-2 hover:text-ink hover:underline" onClick={onGuide}>
            How to film
          </button>
          <button className="underline-offset-2 hover:text-ink hover:underline" onClick={onSquad}>
            {athletes ? `Squad (${athletes})` : 'Set up your squad'}
          </button>
        </div>
      </div>
    </main>
  );
}
