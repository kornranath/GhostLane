import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, FolderOpen, PanelRight, PlayCircle, Users, X } from 'lucide-react';
import type { AnalysisDraft, CalibrationLine } from './types';
import { eventLabel } from './types';
import type { FrameSource } from './sources/FrameSource';
import { VideoFileSource } from './sources/VideoFileSource';
import { SyntheticSource } from './sources/SyntheticSource';
import type { SyntheticFps, SyntheticVariantId } from './sources/syntheticScene';
import { getDraft, putRun, approvePR, saveDraft, uuid, hasDemoData, getTrack, putTrack, deleteTrack } from './storage/db';
import { backgroundWarp, runTracking, sameAnswers, RunnerNotFound, TrackingCancelled, type TrackingData } from './engine/trackingPipeline';
import { buildTorsoSeries, mergeKeyframes } from './engine/keyframes';
import { steadyTrack } from './engine/steadyTrack';
import { focalFromHfov } from './engine/cameraModel';
import { VisionClient } from './vision/visionClient';
import { grayDownscaleFor, syntheticProvider, videoProvider } from './vision/providers';
import { TrackPanel, type TrackProgress, type VisionStatus } from './components/TrackPanel';
import { decimalsFor, detectSlowMo } from './engine/timing';
import { gapAt, gapLabel, gapMoment, isLevel, ghostStateAt, formatGapDistance, formatGapTime, type Gap } from './engine/ghost';
import { mpsToKmh, sampleCurve } from './engine/kinematics';
import { modelV } from './engine/sprintModel';
import { buildPaceLineGeometry } from './render/paceLineGeometry';
import { buildRun, comparePR, computeRunnerResult, computeTrackedResult, ghostFromRun, runnerDistanceAt } from './state/analysis';
import { hasFar, lineShownOn, measurementLines, nextStep, placeLineTap, projectLines, type LineEnd, type Placing } from './state/lines';
import { rangeOpacity, trackGaps, trailAt } from './render/trackOverlay';
import { regridDraft } from './state/regrid';
import { trackFitsClip } from './storage/trackCache';
import { isFragmentedMp4 } from './sources/mp4Pts';
import { ensureDemoDraft, seedDemoData } from './state/demo';
import { useSquad } from './state/useSquad';
import { VideoStage, type StageOverlay } from './components/VideoStage';
import { Transport } from './components/Transport';
import { LiveFrame } from './components/LiveFrame';
import { AnalysePanel } from './components/AnalysePanel';
import { GhostPanel, type GhostOption } from './components/GhostPanel';
import { ResultsPanel, type RunnerResultView } from './components/ResultsPanel';
import { SquadDialog } from './components/SquadDialog';
import { FilmingGuide } from './components/FilmingGuide';
import { Button, Tabs } from './components/ui';
import { formatTimeWithUncertainty } from './engine/timing';

type Tab = 'analyse' | 'ghosts' | 'results';
const GHOST_COLOR = '#00E5FF';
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
  const [ghostChoice, setGhostChoice] = useState('auto');
  const [ghostsOn, setGhostsOn] = useState(true);
  const [opacity, setOpacity] = useState(0.85);
  const [hud, setHud] = useState(true);
  const [placing, setPlacing] = useState<Placing | null>(null);
  /** A line handle being dragged: kept out of the draft until it is let go, so results are computed once. */
  const [lineDrag, setLineDrag] = useState<{ line: number; end: LineEnd; p: { x: number; y: number } } | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<'squad' | 'guide' | null>(null);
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
    setGhostChoice('auto');
    setPlaying(false);
    setSeeding(false);
    setEditing(false);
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
          setup: { event: { distanceM: 60, startType: 'blocks' }, slowMoFactor: 1, captureFps: s.fileFps, cameraPosition: 'middle', cameraKind: 'pan', cameraAnswered: false, slowMoAnswered: !ask },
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
        onProgress: (done, total, stage) => setProgress({ done, total, label: stage === 'camera' ? 'Measuring camera motion…' : 'Following the runner…' }),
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
  const realTimeAt = (f: number) => (source && setup && zeroS !== null ? (source.frameTime(f) - zeroS) / setup.slowMoFactor : null);
  /** Everything that depends on the moment shown. */
  const momentAt = (f: number) => {
    const inMeasuredRange = !!source && !!measured?.length && f >= measured[0] && f <= measured[measured.length - 1];
    const tReal = realTimeAt(f);
    const tGap = tReal !== null && activeResult ? gapMoment(tReal, activeResult.totalTimeS) : 0;
    const gap: Gap | null = ghost && tReal !== null && tReal >= 0 && activeResult && setup ? gapAt(ghost, tGap, runnerDistanceAt(activeResult, setup, tGap)) : null;
    return {
      videoT: source ? source.frameTime(f) : 0,
      inMeasuredRange,
      camera: solved && inMeasuredRange ? solved : null,
      tReal,
      ghostState: ghost && tReal !== null ? ghostStateAt(ghost, tReal) : null,
      gap,
      gapColor: gap && !isLevel(gap) ? (gap.runnerAhead ? '#00E676' : '#FF3B5C') : null,
      gapText: gap ? `${formatGapDistance(gap.distanceM)} · ${formatGapTime(gap.timeS)}` : null,
    };
  };
  const { inMeasuredRange, tReal, gap, gapColor, gapText } = momentAt(frame);

  const ghostNotice = (() => {
    if (!draft) return null;
    if (!ghost) return ghostOptions.length ? 'No ghost selected.' : `No PR saved for ${eventLabel(draft.setup.event)} yet. Save and approve a run first.`;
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
        return steadyTrack({ points: tr.points, edits: { manual: r.keyframes ?? [], deleted: r.deletedFrames ?? [] }, frameTime: (n) => source.frameTime(n), poses: tr.poses, k1: tr.k1, width: source.width, height: source.height, slowMo, unknownCamera: tr.panStatus !== 'tripod' });
      }),
    [source, draftRunners, tracks, slowMo],
  );
  const trackDrawAt = (frame: number) => {
    if (!source || !draft) return null;
    const tv = source.frameTime(frame);
    const boxes = draft.runners.flatMap((r, i) => {
      const s = steadied[i]?.at(tv);
      if (!s?.box) return [];
      const a = r.athleteId ? squad.athleteById.get(r.athleteId) : undefined;
      return [{ box: s.box, opacity: s.boxSeen, color: i === active ? RUNNER_COLOR : '#8B95A9', label: i === active ? a?.name.split(' ')[0] ?? `Runner ${i + 1}` : undefined }];
    });
    if (!merged || !activeRunner) return boxes.length ? { boxes, path: [], current: null, editable: false } : null;
    const manualHere = (activeRunner.keyframes ?? []).some((k) => k.frame === frame);
    const calm = steadied[active]?.at(tv);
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
  const overlayAt = (frame: number): StageOverlay => {
    const { videoT, camera, tReal, ghostState, gap, gapColor } = momentAt(frame);
    // From rest both stand on the line until t = 0: shown before it too, so that the label does not grow at the start.
    const pill = gap ?? (ghost && activeResult && setup?.event.startType !== 'flying' ? { distanceM: 0, timeS: 0, runnerAhead: false } : null);
    const label = pill && gapLabel(pill);
    const fade =
      camera && source && measured && activeRunner?.startFrame != null && activeRunner.finishFrame != null
        ? rangeOpacity(videoT, { from: source.frameTime(measured[0]), to: source.frameTime(measured[measured.length - 1]) }, { start: source.frameTime(activeRunner.startFrame), finish: source.frameTime(activeRunner.finishFrame) }, { from: source.frameTime(0), to: source.frameTime(source.frameCount() - 1) }, 0.3 * slowMo)
        : 1;
    const shownHere = calibration.map((l) => lineShownOn(l, frame, !!pan && !still, activeRunner?.startFrame ?? null, playing));
    return {
    geometry,
    paceLines:
      ghost && ghostState && ghostsOn && (geometry || camera)
        ? [
            {
              distanceM: ghostState.d,
              color: ghost.color,
              label: ghost.label,
              gapText: label?.full ?? null,
              edgeText: label?.short ?? null,
              gapColor,
              opacity: ghostState.opacity * opacity * fade,
              heightM: ghost.heightM,
              underHud: hud,
            },
          ]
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
      else if (e.key === 'Escape') {
        setPlacing(null);
        setSeeding(false);
        setEditing(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [source, modal, togglePlay, step, markStart, markFinish, addAnchor, anchorDist, setup]);

  // ---------------- Render helpers ----------------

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
                overlayAt={overlayAt}
                onLineDrag={onLineDrag}
                onPlace={onPlace}
                onSeed={onSeed}
                onTorso={onTorso}
              >
                {hud && (
                  <>
                    <LiveFrame source={source} frame={frame}>
                      {(frame) => {
                        const clock = clockAt(realTimeAt(frame));
                        return (
                          // One row on a phone: two cover a quarter of the picture, and the label on the ghost with it (ghostRig.ts: HUD_BOTTOM).
                          <div className="pointer-events-none absolute left-2 top-2 rounded-md bg-black/65 px-2.5 py-1.5 max-sm:flex max-sm:flex-row-reverse max-sm:items-baseline max-sm:gap-2 max-sm:py-1" data-testid="hud-clock">
                            <div className="micro !text-[9.5px]">
                              <span className="max-sm:hidden">{eventLabel(draft.setup.event)} · </span>
                              {clock.tag}
                            </div>
                            <div className="num text-2xl font-semibold leading-tight">{clock.text}</div>
                          </div>
                        );
                      }}
                    </LiveFrame>
                    <div className="pointer-events-none absolute inset-2 flex flex-col items-end gap-1">
                      {liveSpeed !== null && (
                        <div className="rounded-md bg-black/65 px-2.5 py-1 text-right">
                          <div className="micro !text-[9.5px]">speed · {activeResult?.method === 'tracked' ? (activeResult.tracked?.leansOnModel ? 'model est.' : activeResult.confidence === 'low' ? 'tracked est.' : 'tracked') : 'model est.'}</div>
                          <div className="num text-sm">
                            {liveSpeed.toFixed(1)} m/s <span className="text-muted">{mpsToKmh(liveSpeed).toFixed(0)} km/h</span>
                          </div>
                        </div>
                      )}
                      {ghost && gap && (
                        // On a phone it moves to the bottom: at the top it covers the label on the ghost. The tapping prompts
                        // need that place while they are shown. It outlasts the ghost, which is gone 2 s after its own finish.
                        <div className={`num rounded-full border bg-black/70 px-3 py-1 text-xs max-sm:mt-auto ${seeding || placing ? 'max-sm:hidden' : ''}`} style={{ borderColor: gapColor ?? undefined }} data-testid="hud-gap">
                          <span className="text-ink">{ghost.label}</span>{' '}
                          <span style={{ color: gapColor ?? undefined }}>{gapText}</span> <span className="text-muted">est.</span>
                        </div>
                      )}
                    </div>
                  </>
                )}
                {seeding && (
                  <div className="pointer-events-none absolute inset-x-2 bottom-2 mx-auto w-fit rounded-full bg-ghost1 px-3 py-1 text-center text-xs font-semibold text-bg" data-testid="seed-prompt">
                    {trackError ? 'No one found there. Tap the runner again' : 'Tap the runner’s body'}
                  </div>
                )}
                {placingText && (
                  <div className="pointer-events-none absolute inset-x-2 bottom-2 mx-auto w-fit rounded-full bg-ghost1 px-3 py-1 text-center text-xs font-semibold text-bg" data-testid="place-prompt">
                    {placingText}
                  </div>
                )}
                <button className="landscape-only absolute right-2 bottom-16 z-10 h-11 w-11 items-center justify-center rounded-full bg-black/70" aria-label="Toggle panel" onPointerDown={(e) => e.stopPropagation()} onClick={() => setRailOpen((v) => !v)}>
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
                  frame={frame}
                  frameFor={frameFor}
                  onSeek={(n) => void seek(n)}
                  updateDraft={updateDraft}
                  mapping={geometry?.kind ?? (solved ? 'camera' : null)}
                  notice={ghostNotice}
                />
              )}
              {tab === 'results' && <ResultsPanel draft={draft} views={views} onSave={onSave} busy={busy} />}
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
