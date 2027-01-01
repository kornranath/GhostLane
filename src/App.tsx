import { TYPICAL_REACTION_S } from './engine/compare';
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleHelp, FolderOpen, Moon, PanelRight, Sun, Users, X } from 'lucide-react';
import type { AnalysisDraft, CalibrationLine, RunnerDraft } from './types';
import { eventLabel } from './types';
import type { FrameSource } from './sources/FrameSource';
import { VideoFileSource } from './sources/VideoFileSource';
import { SyntheticSource } from './sources/SyntheticSource';
import type { SyntheticFps, SyntheticVariantId } from './sources/syntheticScene';
import { getDraft, putRun, approvePR, saveDraft, uuid, hasDemoData, getTrack, putTrack, deleteTrack } from './storage/db';
import { backgroundWarp, runTracking, sameAnswers, RunnerNotFound, TrackingCancelled, type TrackingData } from './engine/trackingPipeline';
import { buildTorsoSeries, mergeKeyframes } from './engine/keyframes';
import { shownClock } from './engine/sampling';
import { steadyTrack } from './engine/steadyTrack';
import { focalFromHfov } from './engine/cameraModel';
import { VisionClient } from './vision/visionClient';
import { grayDownscaleFor, syntheticProvider, videoProvider } from './vision/providers';
import { TrackPanel, type TrackProgress, type VisionStatus } from './components/TrackPanel';
import { decimalsFor, detectSlowMo, nearestIndex } from './engine/timing';
import { gapAt, gapLabel, gapMoment, isLevel, ghostStateAt, formatGapDistance, formatGapTime, type Gap } from './engine/ghost';
import { mpsToKmh, sampleCurve } from './engine/kinematics';
import { modelV } from './engine/sprintModel';
import { buildPaceLineGeometry } from './render/paceLineGeometry';
import { eventRemembered, lastEvent } from './state/lastEvent';
import { buildRun, comparePR, computeRunnerResult, computeTrackedResult, runnerDistanceAt } from './state/analysis';
import { hasFar, lineShownOn, measurementLines, nextStep, placeLineTap, projectLines, type LineEnd, type Placing } from './state/lines';
import { rangeOpacity, trackGaps, trailAt } from './render/trackOverlay';
import { regridDraft } from './state/regrid';
import { trackFitsClip } from './storage/trackCache';
import { isFragmentedMp4 } from './sources/mp4Pts';
import { ensureDemoDraft, seedDemoData } from './state/demo';
import { laneMarkAt } from './render/groundGhost';
import type { Followed } from './render/followView';
import { useSquad } from './state/useSquad';
import { VideoStage, type StageOverlay } from './components/VideoStage';
import { Transport } from './components/Transport';
import { LiveFrame } from './components/LiveFrame';
import { AnalysePanel } from './components/AnalysePanel';
import { GhostPanel } from './components/GhostPanel';
import { StartPage } from './components/StartPage';
import { TelemetryDeck, useDeck } from './components/TelemetryDeck';
import { LiveContext } from './components/live';
import { useTheme } from './components/theme';
import { GHOST_COLORS, ghostOptions, resolveGhosts } from './state/ghosts';
import { ResultsPanel, basisLabel, type RunnerResultView } from './components/ResultsPanel';
import { SquadDialog } from './components/SquadDialog';
import { HelpDialog } from './components/HelpDialog';
import { ReportDialog } from './components/ReportDialog';
import { testReportJson, testReportName } from './state/testReport';
import { download } from './state/exportRun';
import { saveToReportFolder } from './storage/reportFolder';
import { version as APP_VERSION } from '../package.json';
import { Button, Tabs } from './components/ui';

type Tab = 'analyse' | 'ghosts' | 'results';
/** The tracked runner's box: never a ghost's colour, or the two read as one thing. */
const RUNNER_COLOR = '#F3F6FC';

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
  const [ghostChoices, setGhostChoices] = useState<string[]>(['auto']);
  const [targetText, setTargetText] = useState('');
  const [ghostsOn, setGhostsOn] = useState(true);
  /** The stage stays on the runner and the ghosts (the demo: on the whole picture they are a few pixels tall). */
  const [following, setFollowing] = useState(false);
  const autoPlay = useRef(false);
  const [figure, setFigure] = useState(true);
  // Official times start at the gun: that is what people type as a target.
  const [targetOfficial, setTargetOfficial] = useState(true);
  const [opacity, setOpacity] = useState(0.85);
  const [hud, setHud] = useState(true);
  const [placing, setPlacing] = useState<Placing | null>(null);
  /** A line handle being dragged: kept out of the draft until it is let go, so results are computed once. */
  const [lineDrag, setLineDrag] = useState<{ line: number; end: LineEnd; p: { x: number; y: number } } | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<'squad' | 'guide' | 'report' | null>(null);
  /** The athlete whose page the squad dialog opens with. */
  const [athletePage, setAthletePage] = useState<string | null>(null);
  const [theme, toggleTheme] = useTheme();
  const [railOpen, setRailOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [anchorDist, setAnchorDist] = useState('30');
  const fileInput = useRef<HTMLInputElement>(null);
  // Tracking (M3)
  const [tracks, setTracks] = useState<Record<string, TrackingData>>({});
  const [progress, setProgress] = useState<TrackProgress | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);
  const [outdated, setOutdated] = useState<Record<string, boolean>>({});
  const [vision, setVision] = useState<VisionStatus>({ kind: 'idle' });
  const [seeding, setSeeding] = useState(false);
  const [editing, setEditing] = useState(false);
  const abortRef = useRef<{ aborted: boolean } | null>(null);
  const visionRef = useRef<VisionClient | null>(null);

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
    setLineDrag(null);
    setGhostChoices(['auto']);
    setTargetText('');
    setPlaying(false);
    setSeeding(false);
    setEditing(false);
    setFollowing(false);
    setTrackError(null);
    if (abortRef.current) abortRef.current.aborted = true;
    abortRef.current = null;
    setProgress(null);
    setTracks({});
    setVision(s.kind === 'synthetic' ? { kind: 'synthetic' } : visionRef.current ? { kind: 'ready', delegate: visionRef.current.delegate } : { kind: 'idle' });
  }, []);

  // Cached tracking for this clip.
  const draftKey = draft ? `${draft.fingerprint}|${draft.runners.map((r) => r.id).join(',')}` : '';
  useEffect(() => {
    if (!draft || !source) return;
    let cancelled = false;
    void Promise.all(draft.runners.map(async (r) => [r.id, await getTrack(draft.fingerprint, r.id)] as const)).then((pairs) => {
      if (cancelled) return;
      const next: Record<string, TrackingData> = {};
      const old: Record<string, boolean> = {};
      for (const [id, t] of pairs) {
        // Observed frame times are refined while watching, so only an exact table can contradict the cache.
        const fits = !!t.data && (source.timingMode === 'observed' || trackFitsClip(t.data, source.frameCount(), (n) => source.frameTime(n)));
        if (t.data && fits) next[id] = t.data;
        old[id] = t.outdated || (!!t.data && !fits);
      }
      setTracks(next);
      setOutdated(old);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  useEffect(
    () => () => {
      visionRef.current?.dispose();
      visionRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!source) return;
    // While playing, the stage draws every frame by itself and LiveFrame runs the clock and the scrubber; the rest of
    // the app follows about ten times a second, and lets go whenever a frame is due (startTransition). Stopped, the
    // exact frame arrives at once.
    let last = 0;
    const off = source.onFrame((f) => {
      if (source.isPlaying()) {
        const now = performance.now();
        if (now - last < 95) return;
        last = now;
        startTransition(() => setFrame(f));
      } else setFrame(f);
      setPlaying(source.isPlaying());
    });
    const el = source.element;
    const sync = () => {
      setPlaying(source.isPlaying());
      if (!source.isPlaying() && !seekState.current.busy) setFrame(source.currentFrame());
    };
    el.addEventListener('pause', sync);
    el.addEventListener('play', sync);
    el.addEventListener('ended', sync);
    if (autoPlay.current) {
      autoPlay.current = false;
      source.play(1);
      setPlaying(source.isPlaying());
    }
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
        let existing = await getDraft(s.fingerprint.id);
        // Marks made on another frame table: earlier versions guessed the frames of fragmented files.
        if (existing && s.timingMode === 'pts-table' && existing.frameCount !== s.frameCount() && (existing.frameCount !== undefined || (await isFragmentedMp4(file)))) {
          existing = regridDraft(existing, s.pts);
          if (existing.runners.some((r) => r.startFrame !== null || r.finishFrame !== null)) {
            setError('The exact frame times of this clip can now be read, so your marks were moved to the matching frames. Please check the start and finish.');
          }
        }
        const ask = detectSlowMo(s.fileFps).ask;
        const d: AnalysisDraft = existing ?? {
          fingerprint: s.fingerprint.id,
          fileName: file.name,
          setup: { event: lastEvent(), eventAnswered: eventRemembered(), slowMoFactor: 1, captureFps: s.fileFps, cameraPosition: 'middle', cameraKind: 'pan', cameraAnswered: false, slowMoAnswered: !ask },
          runners: [{ id: uuid(), athleteId: null, startFrame: null, finishFrame: null, anchors: [] }],
          calibration: [],
          step: 'setup',
          updatedAt: Date.now(),
        };
        if (s.timingMode === 'pts-table') d.frameCount = s.frameCount();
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
        // The finished demo opens on a race: playing, close enough to see. Not for those who asked for less motion.
        if (variant === 'tripod60') {
          setFollowing(true);
          autoPlay.current = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        }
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

  const seekState = useRef<{ busy: boolean; pending: number | null; target: number; then: (() => void) | null }>({ busy: false, pending: null, target: 0, then: null });
  const seek = useCallback(
    async (n: number) => {
      if (!source || abortRef.current) return; // tracking is stepping through the video itself
      const clamped = Math.max(0, Math.min(source.frameCount() - 1, Math.round(n)));
      setFrame(clamped);
      const st = seekState.current;
      st.pending = clamped;
      st.target = clamped;
      st.then = null;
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
        const { then } = seekState.current; // set by togglePlay meanwhile
        st.then = null;
        if (!abortRef.current) then?.();
      }
    },
    [source],
  );

  const togglePlay = useCallback(() => {
    if (!source || abortRef.current) return;
    const st = seekState.current;
    if (st.busy) {
      // Playing now would be stopped by the seeks still to come: play from the frame asked for once it is there.
      st.then = st.then ? null : () => {
        source.play(rate);
        setPlaying(source.isPlaying());
      };
      return;
    }
    if (source.isPlaying()) {
      source.pause();
      setFrame(source.currentFrame());
    } else source.play(rate);
    setPlaying(source.isPlaying());
  }, [source, rate]);

  // Keys come faster than the video can seek: count on from the frame asked for, not from the one still on screen.
  const step = useCallback((delta: number) => void seek((seekState.current.busy ? seekState.current.target : source?.currentFrame() ?? frame) + delta), [seek, source, frame]);

  // ---------------- Marks ----------------

  /** The frame on screen this very moment (during playback the `frame` state is up to a tenth of a second old). */
  const frameNow = useCallback(() => (source?.isPlaying() ? source.currentFrame() : frame), [source, frame]);
  const patchActive = useCallback(
    (fn: (r: AnalysisDraft['runners'][number]) => AnalysisDraft['runners'][number]) =>
      updateDraft((d) => ({ ...d, step: d.step === 'setup' ? 'mark' : d.step, runners: d.runners.map((r, i) => (i === active ? { ...fn(r), savedRunId: undefined } : r)) })),
    [updateDraft, active],
  );
  const markStart = useCallback(() => {
    const startFrame = frameNow();
    patchActive((r) => ({ ...r, startFrame, suggested: false }));
  }, [patchActive, frameNow]);
  const markFinish = useCallback(() => {
    const finishFrame = frameNow();
    patchActive((r) => ({ ...r, finishFrame, suggested: false }));
  }, [patchActive, frameNow]);
  const addAnchor = useCallback(
    (distanceM: number) => {
      const frame = frameNow();
      patchActive((r) => ({ ...r, anchors: [...r.anchors.filter((a) => a.distanceM !== distanceM), { distanceM, frame }].sort((a, b) => a.frame - b.frame) }));
    },
    [patchActive, frameNow],
  );

  // ---------------- Tracking ----------------

  const patchRunnerKeepSaved = useCallback(
    (fn: (r: AnalysisDraft['runners'][number]) => AnalysisDraft['runners'][number]) =>
      updateDraft((d) => ({ ...d, runners: d.runners.map((r, i) => (i === active ? { ...fn(r), savedRunId: undefined } : r)) })),
    [updateDraft, active],
  );

  const onSeed = useCallback(
    (p: { x: number; y: number }) => {
      const frame = frameNow();
      patchRunnerKeepSaved((r) => ({ ...r, seed: { frame, x: p.x, y: p.y } }));
      setSeeding(false);
      setTrackError(null);
    },
    [patchRunnerKeepSaved, frameNow],
  );

  const onTorso = useCallback(
    (p: { x: number; y: number }) => {
      const frame = frameNow();
      patchRunnerKeepSaved((r) => ({
        ...r,
        keyframes: [...(r.keyframes ?? []).filter((k) => k.frame !== frame), { frame, x: p.x, y: p.y }].sort((a, b) => a.frame - b.frame),
        deletedFrames: (r.deletedFrames ?? []).filter((f) => f !== frame),
      }));
    },
    [patchRunnerKeepSaved, frameNow],
  );

  const ensureVision = useCallback(async (): Promise<VisionClient> => {
    if (visionRef.current) return visionRef.current;
    setVision({ kind: 'loading' });
    try {
      const c = await VisionClient.create();
      visionRef.current = c;
      setVision({ kind: 'ready', delegate: c.delegate });
      return c;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setVision({ kind: 'unavailable', message: `${message} You can still time the run and add anchors by hand.` });
      throw e;
    }
  }, []);

  const onTrack = useCallback(async () => {
    if (!source || !draft) return;
    const r = draft.runners[active];
    if (!r?.seed || r.startFrame === null || r.finishFrame === null) return;
    setTrackError(null);
    setSeeding(false);
    setEditing(false);
    source.pause();
    const signal = { aborted: false };
    abortRef.current = signal;
    let keepFrame = source.currentFrame();
    let release = () => {};
    setPlacing(null);
    setProgress({ done: 0, total: 1, label: 'Starting…' });
    try {
      let provider;
      const synthetic = source instanceof SyntheticSource;
      if (source instanceof SyntheticSource) {
        provider = syntheticProvider(source.scene);
      } else {
        setProgress({ done: 0, total: 1, label: 'Loading on-device models…' });
        const client = await ensureVision();
        const vp = videoProvider(source, client);
        release = vp.dispose;
        provider = vp;
      }
      setProgress({ done: 0, total: 1, label: 'Finding the runner you tapped…' });
      // The camera moved the same way for everybody, and the pack was followed as a whole: build on any earlier tracking
      // of this clip made under the same answers.
      const { slowMoFactor, cameraKind } = draft.setup;
      const earlier = [r.id, ...Object.keys(tracks)].map((id) => tracks[id]).filter((t) => t && sameAnswers(t, { slowMo: slowMoFactor, cameraKind }));
      const previous = earlier.find((t) => t.poses.length > 0) ?? earlier.find((t) => t.pack.length > 0) ?? null;
      const data = await runTracking({
        pts: source.pts,
        slowMo: draft.setup.slowMoFactor,
        startFrame: r.startFrame,
        finishFrame: r.finishFrame,
        anchorFrames: r.anchors.map((a) => a.frame),
        seed: r.seed,
        provider,
        fFull: focalFromHfov(source.width),
        widthFull: source.width,
        heightFull: source.height,
        singleLook: synthetic,
        previous,
        grayDownscale: grayDownscaleFor(source.width),
        cameraKind: draft.setup.cameraKind,
        startType: draft.setup.event.startType,
        onProgress: (done, total, stage) => setProgress({ done, total, label: stage === 'camera' ? 'Measuring camera motion…' : stage === 'again' ? 'Looking again where the runner was lost…' : 'Following the runner…' }),
        signal,
      });
      if (data.points.length < 4) throw new Error('The runner could not be followed from the frame you picked. Pick them on a frame where they are clearly visible and not overlapping anyone.');
      await putTrack(draft.fingerprint, r.id, data);
      if (signal.aborted) return; // another clip was opened meanwhile (the result is cached for this one)
      setTracks((t) => ({ ...t, [r.id]: data }));
      setOutdated((o) => ({ ...o, [r.id]: false }));
      patchRunnerKeepSaved((x) => x);
    } catch (e) {
      if (!(e instanceof TrackingCancelled) && !signal.aborted) {
        setTrackError(e instanceof Error ? e.message : String(e));
        if (e instanceof RunnerNotFound) {
          // Back to the frame that was tapped, ready for another tap.
          keepFrame = r.seed.frame;
          setSeeding(true);
        }
      }
    } finally {
      release();
      if (abortRef.current === signal) {
        abortRef.current = null;
        setProgress(null);
        void source.seekToFrame(keepFrame);
      }
    }
  }, [source, draft, active, tracks, ensureVision, patchRunnerKeepSaved]);

  const onCancelTrack = useCallback(() => {
    if (abortRef.current) abortRef.current.aborted = true;
  }, []);

  const onClearTrack = useCallback(async () => {
    if (!draft) return;
    const r = draft.runners[active];
    if (!r) return;
    await deleteTrack(draft.fingerprint, r.id);
    setTracks((t) => {
      const n = { ...t };
      delete n[r.id];
      return n;
    });
    setEditing(false);
    patchRunnerKeepSaved((x) => ({ ...x, keyframes: undefined, deletedFrames: undefined }));
  }, [draft, active, patchRunnerKeepSaved]);

  // ---------------- Derived: results ----------------

  const setup = draft?.setup;
  const results = useMemo(() => {
    if (!source || !draft) return [];
    return draft.runners.map((r) => {
      const base = { pts: source.pts, frameTime: (n: number) => source.frameTime(n), runner: r, setup: draft.setup, historyTaus: squad.historyTaus(r.athleteId) };
      const tr = tracks[r.id];
      if (tr) {
        const athlete = r.athleteId ? squad.athleteById.get(r.athleteId) : undefined;
        try {
          const tracked = computeTrackedResult({ ...base, tracking: tr, calibration: measurementLines(draft.calibration, draft.setup), athleteHeightM: athlete?.heightM ?? 1.75, width: source.width, height: source.height });
          if (tracked) return tracked;
        } catch (e) {
          // The timing never depends on tracking: say so and fall back to the marks.
          console.error('Tracked measurement failed', e);
          const plain = computeRunnerResult(base);
          return plain && { ...plain, warnings: [...plain.warnings, 'The tracked path could not be turned into distances, so these numbers use the marks only. Check the track lines.'] };
        }
      }
      return computeRunnerResult(base);
    });
  }, [source, draft, squad, tracks]);

  const saveReport = async (note: string, officialTime: string) => {
    if (!source || !draft) return null;
    const madeAt = Date.now();
    const json = testReportJson({
      draft,
      clip: { name: source.name, width: source.width, height: source.height, fileFps: source.fileFps, frames: source.frameCount(), timingMode: source.timingMode, kind: source.kind, pts: source.pts },
      heightsM: draft.runners.map((r) => (r.athleteId ? squad.athleteById.get(r.athleteId)?.heightM : undefined) ?? 1.75),
      results,
      tracks,
      trackingError: trackError,
      vision: vision.kind === 'ready' ? vision.delegate : vision.kind,
      browser: navigator.userAgent,
      appVersion: APP_VERSION,
      note,
      officialTime,
      madeAt,
    });
    const blob = new Blob([json], { type: 'application/json' });
    const folder = await saveToReportFolder(blob, testReportName(madeAt));
    if (folder === null) download(blob, testReportName(madeAt));
    return folder;
  };

  const onSave = useCallback(
    async (index: number, approve: boolean) => {
      if (!draft || !source) return;
      const r = draft.runners[index];
      const result = results[index];
      if (!r?.athleteId || !result) return;
      setBusy(true);
      try {
        const run = buildRun(uuid(), r.athleteId, result, draft.setup, { fileName: draft.fileName, fingerprint: draft.fingerprint, fileFps: source.fileFps, isDemo: source.kind === 'synthetic' }, r);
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
  const event = setup?.event;
  const athleteId = activeRunner?.athleteId ?? null;
  const savedRunId = activeRunner?.savedRunId ?? null;
  const reactionS = activeRunner?.reactionS;
  const options = useMemo(() => (event ? ghostOptions(squad, event, athleteId) : []), [squad, event, athleteId]);
  const { ghosts: chosenGhosts, target } = useMemo(
    () => (event ? resolveGhosts(squad, event, athleteId, ghostChoices, targetText ? Number(targetText) : null, squad.historyTaus(athleteId), savedRunId, targetOfficial ? reactionS ?? TYPICAL_REACTION_S : 0) : { ghosts: [], target: null }),
    [squad, event, athleteId, ghostChoices, targetText, savedRunId, targetOfficial, reactionS],
  );
  const ghosts = useMemo(() => chosenGhosts.filter((g) => g !== null), [chosenGhosts]);

  const activeResult = results[active] ?? null;
  const activeTrack = activeRunner ? tracks[activeRunner.id] ?? null : null;
  const pan = draft?.setup.cameraKind === 'pan';
  const calibration: CalibrationLine[] = useMemo(() => {
    if (!draft) return [];
    // Start/finish lines follow the current event distance; a handle being dragged is shown where the finger is.
    return measurementLines(draft.calibration, draft.setup).map((l, i) => (lineDrag?.line === i ? { ...l, [lineDrag.end]: lineDrag.p } : l));
  }, [draft, lineDrag]);
  // Lines fixed in the picture: a tripod, or a "panning" clip whose camera turned out to stand still.
  const still = draft?.setup.cameraKind === 'tripod' || activeTrack?.panStatus === 'tripod';
  const geometry = useMemo(() => (still ? buildPaceLineGeometry(calibration) : null), [calibration, still]);
  // Moving camera: only within the stretch where its motion was measured.
  const solved = geometry ? null : activeResult?.tracked?.trackCamera ?? null;
  const measured = activeTrack?.framesAnalysed;
  // A tracked run's clock starts where its measurement does: between the last frame at rest and the marked one (or at the
  // crossing of the fly line). Counted from the marked frame, a run's own ghost would trail it by half a frame.
  const zeroS = source && activeRunner?.startFrame != null ? activeResult?.tracked?.t0VideoS ?? source.frameTime(activeRunner.startFrame) : null;
  // Footage with repeated frames: the clock, the ghost and the marks pause with the picture (engine/sampling.ts).
  const clock = useMemo(
    () => (source && activeTrack?.repeated.length ? shownClock(activeTrack.poses.map((p) => p.frame), source.pts, new Set(activeTrack.repeated)) : null),
    [source, activeTrack],
  );
  const takenAt = (f: number) => (clock ? clock.time(f) : source ? source.frameTime(f) : 0);
  const realTimeAt = (f: number) => (source && setup && zeroS !== null ? (takenAt(f) - zeroS) / setup.slowMoFactor : null);
  /** Everything that depends on the moment shown. */
  const momentAt = (f: number) => {
    const inMeasuredRange = !!source && !!measured?.length && f >= measured[0] && f <= measured[measured.length - 1];
    const tReal = realTimeAt(f);
    const tGap = tReal !== null && activeResult ? gapMoment(tReal, activeResult.totalTimeS) : 0;
    const racing = ghosts.map((ghost) => {
      const gap: Gap | null = tReal !== null && tReal >= 0 && activeResult && setup ? gapAt(ghost, tGap, runnerDistanceAt(activeResult, setup, tGap)) : null;
      return {
        ghost,
        state: tReal !== null ? ghostStateAt(ghost, tReal) : null,
        gap,
        color: gap && !isLevel(gap) ? (gap.runnerAhead ? '#00E676' : '#FF3B5C') : null,
        text: gap ? `${formatGapDistance(gap.distanceM)} · ${formatGapTime(gap.timeS)}` : null,
      };
    });
    return {
      videoT: source ? source.frameTime(f) : 0,
      inMeasuredRange,
      camera: solved && inMeasuredRange ? solved : null,
      tReal,
      racing,
    };
  };
  const { inMeasuredRange, tReal, racing } = momentAt(frame);

  // ---------------- Derived: what the panels show ----------------

  const contacts = activeRunner?.contacts;
  const contactTimes = useMemo(
    () => (contacts ?? []).flatMap((f) => (source && zeroS !== null ? [((clock ? clock.time(f) : source.frameTime(f)) - zeroS) / (setup?.slowMoFactor ?? 1)] : [])),
    [contacts, source, clock, zeroS, setup?.slowMoFactor],
  );
  const views: RunnerResultView[] = useMemo(() => {
    if (!draft) return [];
    return draft.runners.map((r, i) => {
      const result = results[i] ?? null;
      const athlete = r.athleteId ? squad.athleteById.get(r.athleteId) : undefined;
      const pr = squad.prRunFor(r.athleteId, draft.setup.event);
      const savedRun = r.savedRunId ? squad.runById.get(r.savedRunId) ?? null : null;
      return {
        index: i,
        runner: r,
        result,
        athlete,
        pr,
        comparison: result ? comparePR(result.totalTimeS, result.uncertaintyS, pr) : null,
        savedRun,
        savedAsPR: !!savedRun && pr?.id === savedRun.id,
        ghosts:
          i === active
            ? ghosts.filter((g) => g.id !== savedRun?.id).map((g) => ({ label: g.label, curve: g.curve, color: `var(--color-ghost${1 + Math.max(0, GHOST_COLORS.findIndex((c) => c === g.color))})` }))
            : pr && pr.id !== savedRun?.id
              ? [{ label: 'PR', curve: pr.curve, color: 'var(--color-ghost1)' }]
              : [],
        contactTimes: i === active ? contactTimes : [],
        active: i === active,
      };
    });
  }, [draft, results, squad, active, ghosts, contactTimes]);

  /** Shows the moment t seconds into the active runner's race. */
  const seekTime = useCallback(
    (t: number) => {
      if (!source || zeroS === null) return;
      void seek(nearestIndex(source.pts, zeroS + t * (setup?.slowMoFactor ?? 1)));
    },
    [source, zeroS, setup?.slowMoFactor, seek],
  );
  /** Changes that do not touch the time: the run stays saved, and what belongs to it is stored with it. */
  const patchExtras = useCallback(
    (index: number, patch: Partial<RunnerDraft>) => {
      updateDraft((d) => ({ ...d, runners: d.runners.map((r, i) => (i === index ? { ...r, ...patch } : r)) }));
      const saved = squad.runById.get(draft?.runners[index]?.savedRunId ?? '');
      if (saved && ('steps' in patch || 'reactionS' in patch)) void putRun({ ...saved, ...('steps' in patch ? { steps: patch.steps } : {}), ...('reactionS' in patch ? { reactionS: patch.reactionS } : {}) }).then(squad.refresh);
    },
    [updateDraft, squad, draft?.runners],
  );
  /** A second mark on the same frame takes the first one back. */
  const markContact = useCallback(() => {
    const f = frameNow();
    const now = contacts ?? [];
    const next = now.includes(f) ? now.filter((x) => x !== f) : [...now, f].sort((a, b) => a - b);
    patchExtras(active, { contacts: next.length ? next : undefined });
  }, [frameNow, contacts, patchExtras, active]);
  const toAnalyse = useCallback(() => setTab('analyse'), []);
  const refreshSquad = useCallback(() => void squad.refresh(), [squad]);
  const deckFits = useDeck();
  const chartInDeck = deckFits && tab !== 'analyse' && !!activeResult;
  const activeView = views[active];

  const ghostNotice = (() => {
    if (!draft) return null;
    if (!ghosts.length) return ghostChoices[0] === 'none' ? 'No ghost selected.' : ghostChoices.includes('target') ? 'Enter a target time above.' : options.length ? 'Choose a ghost above.' : `No PR saved for ${eventLabel(draft.setup.event)} yet. Save and approve a run first, or race a target time.`;
    if (activeRunner?.startFrame == null) return 'Mark the runner’s start so the ghost can sync to t = 0.';
    if (pan && activeTrack?.cameraKind === 'tripod') return 'This clip was tracked as Tripod. Track the runner again in Analyse to measure how the camera moved.';
    if (!geometry && !still) {
      if (draft.setup.cameraAnswered === false) return 'Say in Analyse whether the camera stood still (Tripod) or followed the runner (Panning).';
      const bothEnds = (['start', 'finish'] as const).every((role) => draft.calibration.some((l) => l.role === role && hasFar(l)));
      if (!bothEnds) return 'Place both ends of the start and finish lines below. The ghost needs them to know where the track is.';
      if (!activeTrack) return 'Track the runner in Analyse. That also measures how the camera moved, which the ghost needs.';
      if (!solved) return 'The camera position could not be worked out, so the ghost cannot be placed on the track. Check that both ends of each line sit on the paint, or add another mark.';
      if (!inMeasuredRange) return 'The ghost appears between the start and the finish, where the camera movement was measured.';
      if (activeResult?.confidence === 'low') return `The ghost’s place on the track is a rough estimate on this clip${activeResult.tracked && activeResult.tracked.distanceSigmaM > 0 ? ` (±${activeResult.tracked.distanceSigmaM.toFixed(1)} m)` : ''}. More lines make it firmer.`;
      return null;
    }
    if (!geometry) return 'Place the start and finish lines below to draw the ghost on the video.';
    if (activeTrack?.panStatus === 'pan') return 'This clip is set to Tripod, but the camera moves. The ghost will slide over the track. Choose Panning in Analyse.';
    if (!activeResult) return 'Mark the finish to see the live gap (model est.).';
    return null;
  })();

  // Tracking overlay: the active runner's torso path (merged with edits) and boxes at this frame.
  const merged = useMemo(
    () => (source && activeTrack && activeRunner ? mergeKeyframes(activeTrack.points, { manual: activeRunner.keyframes ?? [], deleted: activeRunner.deletedFrames ?? [] }, (n) => source.frameTime(n)) : null),
    [source, activeTrack, activeRunner],
  );
  const series = useMemo(() => (merged ? buildTorsoSeries(merged) : null), [merged]);
  const slowMo = setup?.slowMoFactor ?? 1;
  const gaps = useMemo(
    () => (source && merged && activeRunner?.startFrame != null && activeRunner.finishFrame != null && activeRunner.finishFrame > activeRunner.startFrame ? trackGaps(merged, activeRunner.startFrame, activeRunner.finishFrame, (n) => source.frameTime(n), slowMo) : []),
    [source, merged, activeRunner?.startFrame, activeRunner?.finishFrame, slowMo],
  );
  // What moves on the picture is drawn from the steadied track; editing shows the points themselves.
  const draftRunners = draft?.runners;
  const steadied = useMemo(
    () =>
      (draftRunners ?? []).map((r) => {
        const tr = tracks[r.id];
        if (!source || !tr) return null;
        return steadyTrack({ points: tr.points, edits: { manual: r.keyframes ?? [], deleted: r.deletedFrames ?? [] }, frameTime: (n) => source.frameTime(n), takenAt: clock?.time, poses: tr.poses, k1: tr.k1, width: source.width, height: source.height, slowMo, unknownCamera: tr.panStatus !== 'tripod' });
      }),
    [source, draftRunners, tracks, slowMo, clock],
  );
  const trackDrawAt = (frame: number) => {
    if (!source || !draft) return null;
    const tv = source.frameTime(frame);
    // The boxes are for finding and correcting the runner: while watching a ghost or reading results they are in the way.
    if (tab !== 'analyse') return null;
    const boxes = draft.runners.flatMap((r, i) => {
      const s = steadied[i]?.at(tv, takenAt(frame));
      if (!s?.box) return [];
      const a = r.athleteId ? squad.athleteById.get(r.athleteId) : undefined;
      return [{ box: s.box, opacity: s.boxSeen, color: i === active ? RUNNER_COLOR : '#8B95A9', label: i === active ? a?.name.split(' ')[0] ?? `Runner ${i + 1}` : undefined }];
    });
    if (!merged || !activeRunner) return boxes.length ? { boxes, path: [], current: null, editable: false } : null;
    const manualHere = (activeRunner.keyframes ?? []).some((k) => k.frame === frame);
    const calm = steadied[active]?.at(tv, takenAt(frame));
    const inTrack = series && tv >= series.tMin && tv <= series.tMax;
    const exact = editing || manualHere;
    const current = exact
      ? inTrack && { x: series.x(tv), y: series.y(tv), manual: manualHere, seen: calm?.seen ?? 0, opacity: 1 }
      : calm && { ...calm.torso, manual: false, seen: calm.seen, opacity: inTrack ? 1 : calm.seen };
    // On panning clips screen positions from other frames belong to other camera views: show neighbours only, carried
    // along with the ground.
    // The points are for checking the tracking; beside a ghost they are only clutter.
    const path = !editing && tab !== 'analyse'
      ? []
      : draft.setup.cameraKind === 'pan'
        ? trailAt(merged, tv, 0.25 * slowMo, (m) => backgroundWarp(activeTrack?.poses ?? [], activeTrack?.k1 ?? 0, source.width / 2, source.height / 2, m.t, tv).map(m.x, m.y))
        : merged.map((m) => ({ x: m.x, y: m.y, manual: m.manual, opacity: 1 }));
    return { boxes, path, current: current || null, editable: editing };
  };
  const hasPointHere = !!activeRunner && (!!activeTrack?.points.some((p) => p.frame === frame && !(activeRunner.deletedFrames ?? []).includes(frame)) || (activeRunner.keyframes ?? []).some((k) => k.frame === frame));
  const onDeleteHere = () => {
    const frame = frameNow();
    patchRunnerKeepSaved((r) => ({
      ...r,
      keyframes: (r.keyframes ?? []).filter((k) => k.frame !== frame),
      deletedFrames: activeTrack?.points.some((p) => p.frame === frame) ? [...new Set([...(r.deletedFrames ?? []), frame])] : r.deletedFrames,
    }));
  };

  const editingLines = tab === 'ghosts' || placing !== null || (tab === 'analyse' && !!pan && !activeTrack);
  // On a panning clip a tapped line is only right on its own frame; elsewhere the solved camera places it.
  const NOWHERE = { x: NaN, y: NaN };
  /** Where the runner and the ghosts stand on this frame, for the stage to stay on. */
  const followedAt = (videoT: number, camera: typeof solved, tReal: number | null, lines: StageOverlay['paceLines']): Followed[] => {
    if (!setup || !activeResult || tReal === null) return [];
    const who = [{ distanceM: runnerDistanceAt(activeResult, setup, Math.max(0, tReal)), heightM: lines[0]?.heightM ?? 1.75 }, ...lines.filter((l) => l.opacity > 0)];
    return who.flatMap(({ distanceM, heightM }) => {
      const at = geometry ? geometry.at(distanceM) : camera ? laneMarkAt(camera, distanceM, videoT) : null;
      return at ? [{ x: at.base.x, y: at.base.y, h: heightM * at.pxPerM }] : [];
    });
  };
  const overlayAt = (frame: number): StageOverlay => {
    const { videoT, camera, tReal, racing } = momentAt(frame);
    const fade =
      camera && source && measured && activeRunner?.startFrame != null && activeRunner.finishFrame != null
        ? rangeOpacity(videoT, { from: source.frameTime(measured[0]), to: source.frameTime(measured[measured.length - 1]) }, { start: source.frameTime(activeRunner.startFrame), finish: source.frameTime(activeRunner.finishFrame) }, { from: source.frameTime(0), to: source.frameTime(source.frameCount() - 1) }, 0.3 * slowMo)
        : 1;
    const shownHere = calibration.map((l) => lineShownOn(l, frame, !!pan && !still, activeRunner?.startFrame ?? null, playing));
    const drawn: StageOverlay = {
    geometry,
    paceLines:
      ghostsOn && (geometry || camera)
        ? racing.flatMap(({ ghost, state, gap, color }, i) => {
            if (!state) return [];
            // From rest both stand on the line until t = 0: shown before it too, so that the label does not grow at the start.
            const pill = gap ?? (activeResult && setup?.event.startType !== 'flying' ? { distanceM: 0, timeS: 0, runnerAhead: false } : null);
            const label = pill && gapLabel(pill);
            return [
              {
                // Where this distance is seen in this clip's picture (see MeasureResult.startShiftM).
                distanceM: state.d + (activeResult?.tracked?.startShiftM ?? 0) * Math.max(0, 1 - state.d / (setup?.event.distanceM ?? 1)),
                color: ghost.color,
                label: ghost.label,
                // Several ghosts: their gaps are listed in the corner, and only the names stand on the track. Full labels would cover the runners.
                gapText: hud ? null : label?.full ?? null,
                edgeText: hud ? null : label?.short ?? null,
                gapColor: color,
                opacity: state.opacity * opacity * fade,
                heightM: ghost.heightM,
                underHud: hud,
                figure,
                blocks: setup?.event.startType === 'blocks',
                row: i,
                rows: racing.length,
              },
            ];
          })
        : [],
    ground: camera ? { camera, t: videoT, runnerS: series && setup && activeResult && tReal !== null ? runnerDistanceAt(activeResult, setup, tReal) : null } : null,
    calibration: calibration.map((l, i) => (shownHere[i] ? l : { ...l, near: NOWHERE, far: NOWHERE })),
    showCalibration: editingLines,
    projected:
      camera && editingLines && source
        ? projectLines(
            calibration.filter((_, i) => !shownHere[i]),
            camera,
            (l) => {
              const f = l.frame ?? activeRunner?.startFrame ?? null;
              return f === null ? null : source.frameTime(f);
            },
            videoT,
            source,
          )
        : [],
    placing,
    track: trackDrawAt(frame),
    seedMark: tab === 'analyse' && activeRunner?.seed && !activeTrack && !seeding && activeRunner.seed.frame === frame ? activeRunner.seed : null,
    seeding,
    };
    // Not while marking, placing lines or picking the runner: those need the whole picture to stay put.
    drawn.follow = following && tab !== 'analyse' && !placing && !seeding ? followedAt(videoT, camera, tReal, drawn.paceLines) : null;
    return drawn;
  };
  const overlay = overlayAt(frame);

  const onPlace = (p: { x: number; y: number }) => {
    if (!draft || !source || !placing) return;
    const r = placeLineTap(draft.calibration, placing, p, { pan: !!pan, frame: frameNow(), height: source.height });
    updateDraft((d) => ({ ...d, calibration: r.lines }));
    setPlacing(r.next);
  };
  const onLineDrag = (line: number, end: LineEnd, p: { x: number; y: number }, final: boolean) => {
    if (!final) return setLineDrag({ line, end, p });
    if (lineDrag) {
      const d0 = lineDrag;
      const frame = frameNow();
      updateDraft((d) => ({
        ...d,
        calibration: d.calibration.map((l, i) => (i === d0.line ? { ...l, [d0.end]: d0.p, ...(d0.end === 'far' ? { farPlaced: true } : {}), frame: l.frame ?? frame } : l)),
      }));
    }
    setLineDrag(null);
  };
  /** Frame where the runner is probably at a line, so the line is probably in view. */
  const frameFor = (role: CalibrationLine['role'], distanceM: number): number | null => {
    const r = activeRunner;
    if (!r || !source || !setup) return null;
    if (role === 'start') return r.startFrame;
    if (role === 'finish') return r.finishFrame;
    const known = r.anchors.find((a) => a.distanceM === distanceM)?.frame;
    if (known !== undefined) return known;
    const t = activeResult?.curve.find((c) => c.d >= distanceM)?.t;
    if (t === undefined || r.startFrame === null) return null;
    const tv = (zeroS ?? source.frameTime(r.startFrame)) + t * setup.slowMoFactor;
    const f = source.pts.findIndex((x) => x >= tv);
    return f < 0 ? null : f;
  };
  const placingLine = placing ? calibration[placing.line] : undefined;
  const placingText = (() => {
    if (!placing) return null;
    const name = placingLine?.role === 'finish' ? 'finish line' : placingLine?.role === 'mid' ? `${placingLine.distanceM} m mark` : setup?.event.startType === 'flying' ? 'fly line' : 'start line';
    if (placing.end === 'near') return pan ? `Tap one end of the ${name} (step until you can see it)` : `Tap where the ${name} meets the near edge of the lane`;
    if (pan && placingLine?.frame !== undefined && placingLine.frame !== frame) return `Go back to #${placingLine.frame} for the other end, or tap here to start the ${name} again`;
    return pan ? `Now tap the other end of the ${name}` : `Now tap the lane’s far edge on the ${name}`;
  })();

  // ---------------- Keyboard ----------------

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA') && (t as HTMLInputElement).type !== 'range') return;
      if (modal) return;
      if (e.key === '?') return setModal('guide');
      if (!source) return;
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
      else if (e.key === 'k' || e.key === 'K') markContact();
      else if (e.key === 'Escape') {
        setPlacing(null);
        setSeeding(false);
        setEditing(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [source, modal, togglePlay, step, markStart, markFinish, addAnchor, markContact, anchorDist, setup]);

  // ---------------- Render helpers ----------------

  const openSquad = (id: string | null = null) => {
    setAthletePage(id);
    setModal('squad');
  };
  /** Everything about the clip is stored as it is changed: leaving it loses nothing. */
  const goHome = () => {
    if (!source || progress) return;
    source.dispose();
    setSource(null);
    setDraft(null);
  };

  const formatFrame = useCallback((n: number) => (source ? `#${n} · ${source.frameTime(n).toFixed(3)}s` : `#${n}`), [source]);
  const clockDec = setup ? Math.min(2, decimalsFor(1 / setup.captureFps)) : 2;
  const clockAt = (tReal: number | null) => {
    if (tReal === null) return { text: '—', tag: 'MARK START' };
    if (tReal < 0) return { text: (0).toFixed(clockDec), tag: setup?.event.startType === 'flying' ? 'APPROACH' : 'SET' };
    if (activeResult && tReal >= activeResult.totalTimeS) return { text: activeResult.formatted.value, tag: 'FINISH' };
    return { text: tReal.toFixed(clockDec), tag: 'RUNNING' };
  };
  const liveSpeed =
    activeResult && tReal !== null && tReal >= 0 && tReal <= activeResult.totalTimeS && setup
      ? activeResult.method === 'tracked'
        ? sampleCurve(activeResult.curve, tReal).v
        : modelV(activeResult.model, setup.event.startType, tReal)
      : null;

  const markers = activeRunner
    ? [
        ...(activeRunner.startFrame != null ? [{ frame: activeRunner.startFrame, color: 'var(--color-ghost1)', label: 'Start' }] : []),
        ...(activeRunner.finishFrame != null ? [{ frame: activeRunner.finishFrame, color: 'var(--color-ink)', label: 'Finish' }] : []),
        ...activeRunner.anchors.map((a) => ({ frame: a.frame, color: 'var(--color-ghost2)', label: `${a.distanceM} m` })),
        ...(contacts ?? []).map((f) => ({ frame: f, color: 'var(--color-muted)', label: 'Foot down', small: true })),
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
      <header className="app-header flex min-w-0 shrink-0 items-center gap-1.5 overflow-hidden border-b border-line bg-bg px-3 py-1.5 sm:gap-2">
        <button className="mr-auto flex min-h-11 min-w-0 items-center gap-2" onClick={goHome} aria-label="GhostLane start page">
          <img src="/favicon.svg" alt="" className="h-8 w-8 shrink-0 rounded-md" />
          <span className="head hidden text-2xl tracking-wide min-[430px]:inline">Ghostlane</span>
          {source && draft && <span className="ml-3 hidden truncate border-l border-line pl-4 text-xs text-muted lg:inline">{source.name}</span>}
        </button>
        <input ref={fileInput} type="file" accept="video/*,.mp4,.mov,.m4v,.webm" className="hidden" onChange={(e) => e.target.files?.[0] && void openFile(e.target.files[0])} />
        <Button onClick={() => fileInput.current?.click()} aria-label="Open video">
          <FolderOpen size={16} /> <span className="hidden sm:inline">Open video</span>
        </Button>
        <select
          aria-label="Load a demo clip"
          className="h-11 w-24 min-w-0 rounded-md border border-line bg-panel2 px-2 text-sm sm:w-auto"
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
        <Button onClick={() => openSquad()} aria-label="Squad">
          <Users size={16} /> <span className="hidden sm:inline">Squad</span>
        </Button>
        <Button variant="ghost" className="!px-0" onClick={toggleTheme} aria-label={theme === 'sun' ? 'Dark mode' : 'Sunlight mode'} title={theme === 'sun' ? 'Dark mode' : 'Sunlight mode: high contrast for outdoors'} data-testid="theme">
          {theme === 'sun' ? <Moon size={18} /> : <Sun size={18} />}
        </Button>
        <Button variant="ghost" className="!px-0" onClick={() => setModal('guide')} aria-label="Help" title="How to film, and keyboard shortcuts (?)">
          <CircleHelp size={18} />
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
        <StartPage loading={loading} onOpen={() => fileInput.current?.click()} onDemo={() => void loadDemo()} onGuide={() => setModal('guide')} onSquad={() => openSquad()} onAthlete={openSquad} athletes={squad.athletes} runs={squad.runs} prs={squad.prs} />
      ) : (
        <LiveContext.Provider value={{ source, frame, timeAt: realTimeAt }}>
        <div className="workspace">
          <div className="stage-col">
            <div className="stage-wrap on-video">
              <VideoStage
                source={source}
                overlay={overlay}
                overlayAt={overlayAt}
                onLineDrag={onLineDrag}
                onPlace={onPlace}
                onSeed={onSeed}
                onTorso={onTorso}
                onOwnView={() => setFollowing(false)}
              >
                {hud && (
                  <>
                    <LiveFrame source={source} frame={frame}>
                      {(frame) => {
                        const clock = clockAt(realTimeAt(frame));
                        return (
                          // One row on a phone: two cover a quarter of the picture, and the label on the ghost with it (ghostRig.ts: HUD_BOTTOM).
                          <div className="plate plate-cut pointer-events-none absolute left-2 top-2 px-3 py-1.5 max-sm:flex max-sm:flex-row-reverse max-sm:items-baseline max-sm:gap-2 max-sm:py-1" data-testid="hud-clock">
                            <div className="micro !text-[9.5px]">
                              <span className="max-sm:hidden">{eventLabel(draft.setup.event)} · </span>
                              {clock.tag}
                            </div>
                            <div className="num text-2xl font-bold leading-tight sm:text-[2.1rem] sm:leading-none">
                              {clock.text}
                              {clock.tag === 'FINISH' && activeResult && <span className="ml-1.5 text-xs font-normal text-muted">{activeResult.formatted.uncertainty}</span>}
                            </div>
                            {clock.tag === 'FINISH' && activeResult && (
                              // Grows over the quarter second after the finish: from the frame's time, so scrubbing shows the same.
                              <div className="absolute bottom-0 left-0 h-1 bg-ink" style={{ width: `${100 * Math.min(1, (realTimeAt(frame)! - activeResult.totalTimeS) / 0.25)}%`, background: racing[0]?.color ?? undefined }} aria-hidden />
                            )}
                          </div>
                        );
                      }}
                    </LiveFrame>
                    <div className="pointer-events-none absolute inset-2 flex flex-col items-end gap-1">
                      {liveSpeed !== null && (
                        <div className="plate plate-cut-r px-3 py-1.5 text-right max-sm:py-1">
                          <div className="micro !text-[9.5px]">speed · {activeResult?.method === 'tracked' ? (activeResult.tracked?.leansOnModel ? 'model est.' : activeResult.confidence === 'low' ? 'tracked est.' : 'tracked') : 'model est.'}</div>
                          <div className="num text-sm font-bold sm:text-xl sm:leading-tight">
                            {liveSpeed.toFixed(1)} <span className="text-xs font-normal">m/s</span> <span className="text-xs font-normal text-muted">{mpsToKmh(liveSpeed).toFixed(0)} km/h</span>
                          </div>
                        </div>
                      )}
                      {racing.some((g) => g.gap) && (
                        // On a phone it moves to the bottom: at the top it covers the label on the ghost. The tapping prompts
                        // need that place while they are shown. It outlasts the ghost, which is gone 2 s after its own finish.
                        <div className={`plate num overflow-hidden text-xs max-sm:mt-auto ${seeding || placing ? 'max-sm:hidden' : ''}`} data-testid="hud-gap">
                          {racing.map(
                            (g) =>
                              g.gap && (
                                <div key={g.ghost.id} className="flex items-center justify-between gap-3 border-l-4 px-2.5 py-1" style={{ borderColor: g.ghost.color }}>
                                  <span className="max-w-36 truncate">{g.ghost.label}</span>{' '}
                                  <span>
                                    <span style={{ color: g.color ?? undefined }}>{g.text}</span> <span className="text-muted">est.</span>
                                  </span>
                                </div>
                              ),
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}
                {seeding && (
                  <div className={`pointer-events-none absolute inset-x-2 ${hud ? 'top-14' : 'top-2'} mx-auto w-fit rounded-full bg-ghost1 px-3 py-1 text-center text-xs font-semibold text-on1`} data-testid="seed-prompt">
                    {trackError ? 'No one found there. Tap the runner again' : 'Tap the runner’s body'}
                  </div>
                )}
                {placingText && (
                  <div className={`pointer-events-none absolute inset-x-2 ${hud ? 'top-14' : 'top-2'} mx-auto w-fit rounded-full bg-ghost1 px-3 py-1 text-center text-xs font-semibold text-on1`} data-testid="place-prompt">
                    {placingText}
                  </div>
                )}
                <button className="landscape-only absolute right-2 bottom-28 z-10 h-11 w-11 items-center justify-center rounded-full bg-black/70" aria-label="Toggle panel" onPointerDown={(e) => e.stopPropagation()} onClick={() => setRailOpen((v) => !v)}>
                  <PanelRight size={18} />
                </button>
              </VideoStage>
              {loading && <div className="absolute inset-0 flex items-center justify-center bg-black/60 text-sm">{loading}</div>}
            </div>
            <LiveFrame source={source} frame={frame}>
              {(frame) => {
                const tReal = realTimeAt(frame);
                return (
                  <Transport
                    frame={frame}
                    frameCount={source.frameCount()}
                    playing={playing}
                    rate={rate}
                    timeLabel={`frame ${frame + 1}/${source.frameCount()} · ${source.frameTime(frame).toFixed(3)} s${tReal !== null ? ` · t ${tReal >= 0 ? '+' : ''}${tReal.toFixed(clockDec)} s` : ''}`}
                    markers={markers}
                    tracked={merged?.length ? { from: activeRunner?.startFrame ?? merged[0].frame, to: activeRunner?.finishFrame ?? merged[merged.length - 1].frame, gaps } : null}
                    onTogglePlay={togglePlay}
                    onStep={step}
                    onSeek={(n) => void seek(n)}
                    onRate={(r) => {
                      setRate(r);
                      source.setRate(r);
                    }}
                  />
                );
              }}
            </LiveFrame>
            {chartInDeck && activeView?.result && <TelemetryDeck curve={activeView.result.curve} distanceM={draft.setup.event.distanceM} ghosts={activeView.ghosts} estLabel={basisLabel(activeView.result)} onSeekTime={seekTime} />}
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
            <div key={tab} className="rail-scroll min-h-0 flex-1 overflow-y-auto">
              {tab === 'analyse' && (
                <AnalysePanel
                  draft={draft}
                  fileFps={source.fileFps}
                  timingMode={source.timingMode}
                  // The demo's made-up athletes belong to the demo: a real run filed under one is lost with it.
                  athletes={source.kind === 'synthetic' ? squad.athletes : squad.athletes.filter((a) => !a.isDemo || draft.runners.some((r) => r.athleteId === a.id))}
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
                  openSquad={() => openSquad()}
                  steps={[
                    { label: 'Clip', done: draft.setup.slowMoAnswered && draft.setup.cameraAnswered !== false && draft.setup.eventAnswered !== false },
                    { label: 'Mark', done: activeRunner?.startFrame != null && activeRunner.finishFrame != null },
                    { label: 'Lines', done: (['start', 'finish'] as const).every((role) => draft.calibration.some((l) => l.role === role && (hasFar(l) || !pan))) },
                    { label: 'Track', done: !!activeTrack },
                  ]}
                  next={progress ? null : nextStep(draft.setup, activeRunner, draft.calibration, !!activeTrack)}
                />
              )}
              {tab === 'analyse' && (
                <TrackPanel
                  draft={draft}
                  activeRunner={active}
                  track={activeTrack}
                  progress={progress}
                  error={trackError}
                  vision={vision}
                  result={activeResult}
                  frame={frame}
                  formatFrame={formatFrame}
                  seeding={seeding}
                  setSeeding={(v) => {
                    setSeeding(v);
                    if (v) {
                      setEditing(false);
                      setPlacing(null);
                    }
                  }}
                  editing={editing}
                  setEditing={(v) => {
                    setEditing(v);
                    if (v) {
                      setSeeding(false);
                      setPlacing(null);
                    }
                  }}
                  frameFor={frameFor}
                  onSeek={(n) => void seek(n)}
                  gaps={gaps}
                  outdated={!!activeRunner && !!outdated[activeRunner.id]}
                  placing={placing}
                  setPlacing={(i) => {
                    setPlacing(i);
                    if (i !== null) {
                      setSeeding(false);
                      setEditing(false);
                    }
                  }}
                  updateDraft={updateDraft}
                  onTrack={() => void onTrack()}
                  onCancel={onCancelTrack}
                  onClear={() => void onClearTrack()}
                  onUseStart={(f) => patchActive((r) => ({ ...r, startFrame: f, suggested: false }))}
                  onUseFinish={(f) => patchActive((r) => ({ ...r, finishFrame: f, suggested: false }))}
                  onDeleteHere={onDeleteHere}
                  onClearEdits={() => patchRunnerKeepSaved((r) => ({ ...r, keyframes: undefined, deletedFrames: undefined }))}
                  hasPointHere={hasPointHere}
                />
              )}
              {tab === 'ghosts' && (
                <GhostPanel
                  draft={draft}
                  options={options}
                  choices={ghostChoices}
                  setChoices={setGhostChoices}
                  labels={chosenGhosts.map((g) => g?.label ?? null)}
                  targetText={targetText}
                  setTargetText={setTargetText}
                  target={target}
                  figure={figure}
                  setFigure={setFigure}
                  targetOfficial={targetOfficial}
                  setTargetOfficial={setTargetOfficial}
                  ghostsOn={ghostsOn}
                  setGhostsOn={setGhostsOn}
                  opacity={opacity}
                  setOpacity={setOpacity}
                  hud={hud}
                  setHud={setHud}
                  placing={placing}
                  setPlacing={setPlacing}
                  frame={frame}
                  frameFor={frameFor}
                  onSeek={(n) => void seek(n)}
                  updateDraft={updateDraft}
                  mapping={geometry?.kind ?? (solved ? 'camera' : null)}
                  notice={ghostNotice}
                  suggestedTarget={activeResult?.formatted.value ?? null}
                />
              )}
              {tab === 'results' && <ResultsPanel onAssign={toAnalyse} draft={draft} views={views} onSave={onSave} busy={busy} chartInDeck={chartInDeck} onSeekTime={seekTime} onPatch={patchExtras} onContact={markContact} onChanged={refreshSquad} />}
              <div className="truncate px-4 pt-3 text-[11px] text-muted" title={source.name}>
                {source.name} · {source.kind === 'synthetic' ? '' : `${source.fileFps.toFixed(source.fileFps % 1 ? 2 : 0)} fps · `} {source.timingMode === 'pts-table' ? 'frame times from file' : source.timingMode === 'synthetic' ? 'synthetic demo' : 'frame times measured'}
              </div>
              <button className="min-h-11 px-4 text-[11px] text-muted underline underline-offset-2 hover:text-ink" onClick={() => setModal('report')} data-testid="open-report">
                Save a test report
              </button>
            </div>
          </aside>
        </div>
        </LiveContext.Provider>
      )}

      {modal === 'squad' && <SquadDialog athletes={squad.athletes} prs={squad.prs} runs={squad.runs} page={athletePage} setPage={setAthletePage} onClose={() => setModal(null)} onChanged={refreshSquad} />}
      {modal === 'guide' && <HelpDialog onClose={() => setModal(null)} />}
      {modal === 'report' && source && draft && <ReportDialog onSave={saveReport} onClose={() => setModal(null)} />}
    </div>
  );
}
