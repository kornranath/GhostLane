import { useRef } from 'react';
import { Crosshair, Eraser, Footprints, Loader2, Pencil, RotateCcw, ScanSearch, X } from 'lucide-react';
import type { AnalysisDraft } from '../types';
import type { TrackingData } from '../engine/trackingPipeline';
import type { RunnerResult } from '../state/analysis';
import type { TrackGap } from '../render/trackOverlay';
import { lineState, type Placing } from '../state/lines';
import { LinesEditor } from './LinesEditor';
import { Button, ConfidenceBadge, Section } from './ui';

export type VisionStatus =
  | { kind: 'synthetic' }
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; delegate: 'GPU' | 'CPU' }
  | { kind: 'unavailable'; message: string };

export interface TrackProgress {
  done: number;
  total: number;
  label: string;
}

interface Props {
  draft: AnalysisDraft;
  activeRunner: number;
  track: TrackingData | null;
  progress: TrackProgress | null;
  error: string | null;
  vision: VisionStatus;
  result: RunnerResult | null;
  frame: number;
  formatFrame: (n: number) => string;
  seeding: boolean;
  setSeeding: (v: boolean) => void;
  editing: boolean;
  setEditing: (v: boolean) => void;
  placing: Placing | null;
  setPlacing: (p: Placing | null) => void;
  frameFor: (role: 'start' | 'finish' | 'mid', distanceM: number) => number | null;
  onSeek: (frame: number) => void;
  /** Stretches between the marks where the runner was not seen. */
  gaps: TrackGap[];
  /** The cached tracking came from an earlier version and was removed. */
  outdated: boolean;
  updateDraft: (fn: (d: AnalysisDraft) => AnalysisDraft) => void;
  onTrack: () => void;
  onCancel: () => void;
  onClear: () => void;
  onUseStart: (frame: number) => void;
  onUseFinish: (frame: number) => void;
  onDeleteHere: () => void;
  onClearEdits: () => void;
  hasPointHere: boolean;
}

const MAPPING_TEXT: Partial<Record<string, string>> = {
  'projective-lines': 'perspective-correct map through the placed lines',
  'camera-tripod': 'camera model (tripod)',
  'camera-pan': 'camera model with measured pan',
  'runner-relative': 'runner-relative fallback (camera motion not measured)',
};

export function TrackPanel(p: Props) {
  // When the step being shown began, to say how long it still has: each step counts from nought.
  const began = useRef<{ label: string; at: number; done: number } | null>(null);
  let left: number | null = null;
  if (p.progress) {
    const { label, done, total } = p.progress;
    const now = performance.now();
    if (began.current?.label !== label || done < began.current.done) began.current = { label, at: now, done };
    const b = began.current;
    // Not before there is something to go by.
    if (done - b.done >= 10 && now - b.at > 3000) left = ((now - b.at) / (done - b.done)) * (total - done) / 1000;
  } else began.current = null;
  const r = p.draft.runners[p.activeRunner];
  if (!r) return null;
  const pan = p.draft.setup.cameraKind === 'pan';
  const states = (['start', 'finish'] as const).map((role) => lineState(p.draft.calibration.find((l) => l.role === role), pan));
  const longGaps = [...p.gaps].sort((a, b) => b.seconds - a.seconds).slice(0, 3);
  const setup = p.draft.setup;
  const asked = setup.eventAnswered !== false && setup.slowMoAnswered && setup.cameraAnswered !== false;
  const ready = asked && r.seed && r.startFrame !== null && r.finishFrame !== null;
  const missing = [!asked && 'answer the clip questions above', !r.seed && 'pick the runner', r.startFrame === null && 'mark the start', r.finishFrame === null && 'mark the finish'].filter(Boolean).join(', ');
  const t = p.result?.tracked;
  const edits = (r.keyframes?.length ?? 0) + (r.deletedFrames?.length ?? 0);
  const busy = p.progress !== null;

  return (
    <Section
      title="Tracking"
      right={p.result?.method === 'tracked' ? <ConfidenceBadge level={p.result.confidence} label="tracked" /> : undefined}
    >
      <p className="mb-3 text-xs text-muted">
        Tracking proposes a torso path, a speed curve and splits. Everything it suggests can be edited, and the timing works without it.
      </p>

      <div className="mb-3">
        <div className="mb-1 text-xs font-medium">1 · Pick the runner</div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant={p.seeding ? 'primary' : 'subtle'} className="text-xs" onClick={() => p.setSeeding(!p.seeding)} data-testid="pick-runner" disabled={busy}>
            <Crosshair size={14} /> {p.seeding ? 'Tap them on the video…' : r.seed ? 'Re-pick' : 'Tap the runner'}
          </Button>
          {r.seed ? (
            <button className="num min-h-11 text-[11px] text-muted underline-offset-2 hover:underline" onClick={() => p.onSeek(r.seed!.frame)}>
              picked on {p.formatFrame(r.seed.frame)}
            </button>
          ) : (
            <span className="text-[11px] text-muted">pause on a frame where they are upright and not hidden, then tap their body</span>
          )}
        </div>
      </div>

      <div className="mb-3">
        <div className="mb-1 text-xs font-medium">2 · Lines on the track</div>
        <LinesEditor
          draft={p.draft}
          placing={p.placing}
          setPlacing={p.setPlacing}
          updateDraft={p.updateDraft}
          frame={p.frame}
          frameFor={p.frameFor}
          onSeek={p.onSeek}
          hint={
            pan
              ? 'For each line, go to a frame where it is in view and tap both of its ends. Follow the paint across as many lanes as you can see: a longer line is more accurate. Start and finish are the minimum; extra marks (e.g. 30 m, 60 m) make the distances much firmer.'
              : 'Tap where each line meets the near edge of the runner’s lane, then the far edge. With three or more lines the distance map is exact; with two it uses the camera model and the runner’s height.'
          }
        />
        {states.includes('needs-second-end') ? (
          <p className="mt-1 text-[11px] text-ghost2">A line has only one end. Both ends are needed to work out where the camera stands.</p>
        ) : (
          states.includes('empty') && <p className="mt-1 text-[11px] text-ghost2">Without the start and finish lines, distances rest on the marked frames and the runner’s height (lower confidence){pan ? ', and the ghost cannot be drawn' : ''}.</p>
        )}
      </div>

      <div className="mb-3">
        <div className="mb-1 text-xs font-medium">3 · Track</div>
        {p.vision.kind === 'unavailable' && <p className="mb-2 text-[11px] text-behind">{p.vision.message}</p>}
        {p.outdated && !p.track && !busy && <p className="mb-2 text-[11px] text-ghost2" data-testid="track-outdated">Tracking has been improved since this clip was tracked. Track the runner again to use it; your marks and lines are kept.</p>}
        {busy ? (
          <div data-testid="track-progress">
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1">
                <Loader2 size={13} className="animate-spin" /> {p.progress!.label}
              </span>
              <span className="num text-muted">
                {p.progress!.done}/{p.progress!.total}
                {left !== null && ` · about ${left < 90 ? `${Math.max(5, Math.round(left / 5) * 5)} s` : `${Math.round(left / 60)} min`} left in this step`}
              </span>
            </div>
            <div className="mb-2 h-1.5 overflow-hidden rounded bg-panel2">
              <div className="h-full bg-ghost1 transition-[width]" style={{ width: `${(100 * p.progress!.done) / Math.max(1, p.progress!.total)}%` }} />
            </div>
            <Button variant="subtle" className="text-xs" onClick={p.onCancel}>
              <X size={14} /> Cancel
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" className="text-xs" disabled={!ready || p.vision.kind === 'unavailable'} onClick={p.onTrack} data-testid="track-runner">
              <ScanSearch size={14} /> {p.track ? 'Track again' : 'Track runner'}
            </Button>
            {p.track && (
              <Button variant="ghost" className="text-xs" onClick={p.onClear}>
                <RotateCcw size={13} /> Clear tracking
              </Button>
            )}
            {!ready && <span className="text-[11px] text-muted">First {missing}.</span>}
          </div>
        )}
        <div className="micro mt-1">
          {p.vision.kind === 'synthetic'
            ? 'demo: detector stand-in (true boxes + noise), pan from pixels'
            : p.vision.kind === 'ready'
              ? `on-device · ${p.vision.delegate === 'GPU' ? 'GPU (WebGL)' : 'CPU'}`
              : p.vision.kind === 'loading'
                ? 'loading on-device models…'
                : 'on-device; models load when you track'}
        </div>
        {p.error && (
          <div className="mt-2 rounded-md border border-behind/40 bg-behind/10 p-2 text-xs text-behind" role="alert" data-testid="track-error">
            {p.error}
          </div>
        )}
      </div>

      {p.track && (
        <div className="mb-3 rounded-md border border-line p-2 text-[11px]" data-testid="track-summary">
          <div className="num">
            {p.track.points.length} torso points · camera {p.track.panStatus === 'tripod' ? 'still' : p.track.panStatus === 'pan' ? `panning (measured, ${p.track.pans.length} keyframes)` : 'motion not measured'}
          </div>
          {t && (
            <>
              <div className="text-muted">Distance from: {MAPPING_TEXT[t.mapping] ?? 'camera model'}</div>
              <div className="num text-muted">
                coverage {(t.trackCoverage * 100).toFixed(0)}%{t.distanceSigmaM > 0 ? ` · distances ±${t.distanceSigmaM < 0.1 ? t.distanceSigmaM.toFixed(2) : t.distanceSigmaM.toFixed(1)} m (1σ)` : ''}
              </div>
            </>
          )}
          {longGaps.map((g) => (
            <div key={g.from} className="flex items-center justify-between gap-2 text-ghost2">
              <span className="num">
                Runner not seen for {g.seconds.toFixed(1)} s (#{g.from}–#{g.to}); filled in as an estimate
              </span>
              <Button variant="ghost" className="text-xs" onClick={() => p.onSeek(Math.round((g.from + g.to) / 2))}>
                Go
              </Button>
            </div>
          ))}
          {p.gaps.length > longGaps.length && <div className="num text-ghost2">…and {p.gaps.length - longGaps.length} shorter gaps (amber on the timeline)</div>}
          {p.result?.warnings.map((w) => (
            <div key={w} className="mt-1 text-ghost2">
              {w}
            </div>
          ))}
          {/* It looks only half a second around the mark: not to be trusted when the mark is further out. */}
          {!t?.markWarnings.length && p.track.startSuggestion !== null && r.startFrame !== null && p.track.startSuggestion !== r.startFrame && (
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="num">
                First movement looks like {p.formatFrame(p.track.startSuggestion)} (marked #{r.startFrame})
              </span>
              <Button variant="subtle" className="!min-h-9 text-xs" onClick={() => p.onUseStart(p.track!.startSuggestion!)} data-testid="use-start">
                Use
              </Button>
            </div>
          )}
          {t?.finishSuggestion != null && t.finishSubFrame && r.finishFrame !== null && t.finishSuggestion !== r.finishFrame && (
            <div className="mt-2 flex items-center justify-between gap-2">
              <span className="num">
                Torso crosses the finish line before {p.formatFrame(t.finishSuggestion)} (marked #{r.finishFrame})
              </span>
              <Button variant="subtle" className="!min-h-9 text-xs" onClick={() => p.onUseFinish(t.finishSuggestion!)} data-testid="use-finish">
                Use
              </Button>
            </div>
          )}
        </div>
      )}

      {p.track && (
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="text-xs font-medium">Torso points</span>
            <Button variant={p.editing ? 'primary' : 'subtle'} className="!min-h-10 text-xs" onClick={() => p.setEditing(!p.editing)} data-testid="edit-torso">
              <Pencil size={13} /> {p.editing ? 'Done editing' : 'Edit'}
            </Button>
          </div>
          {p.editing && (
            <>
              <p className="mb-2 text-[11px] text-muted">
                Step to a frame, then tap or drag on the video to put the torso point (hip–shoulder midpoint) there. Amber squares are your edits; gaps are filled smoothly.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button variant="subtle" className="!min-h-10 text-xs" disabled={!p.hasPointHere} onClick={p.onDeleteHere}>
                  <Eraser size={13} /> Delete point at this frame
                </Button>
                <Button variant="ghost" className="!min-h-10 text-xs" disabled={edits === 0} onClick={p.onClearEdits}>
                  <Footprints size={13} /> Undo all edits ({edits})
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </Section>
  );
}
