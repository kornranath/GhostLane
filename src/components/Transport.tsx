import { memo } from 'react';
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Pause, Play } from 'lucide-react';

interface Props {
  frame: number;
  frameCount: number;
  playing: boolean;
  rate: number;
  timeLabel: string;
  markers: { frame: number; color: string; label: string }[];
  /** Tracked stretch of the clip, with the parts where the runner was not seen. */
  tracked?: { from: number; to: number; gaps: { from: number; to: number }[] } | null;
  onTogglePlay: () => void;
  onStep: (delta: number) => void;
  onSeek: (frame: number) => void;
  onRate: (rate: number) => void;
}

const RATES = [0.1, 0.25, 0.5, 1];

export function Transport({ frame, frameCount, playing, rate, timeLabel, markers, tracked, onTogglePlay, onStep, onSeek, onRate }: Props) {
  const max = Math.max(0, frameCount - 1);
  const span = (from: number, to: number) => ({ left: `${(100 * from) / Math.max(1, max)}%`, width: `${(100 * (to - from)) / Math.max(1, max)}%` });
  return (
    <div className="transport border-t border-line bg-panel px-2 py-1.5">
      <div className="relative mx-1 h-6">
        <input
          type="range"
          min={0}
          max={max}
          step={1}
          value={frame}
          aria-label="Scrub frames"
          onChange={(e) => onSeek(Number(e.target.value))}
          className="absolute inset-0 w-full"
        />
        {tracked && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1" data-testid="track-strip">
            <span className="absolute h-1 bg-ghost1/70" title="Runner tracked" style={span(tracked.from, tracked.to)} />
            {tracked.gaps.map((g) => (
              <span key={g.from} className="absolute h-1 bg-ghost2" title="Runner not seen" style={span(g.from, g.to)} />
            ))}
          </div>
        )}
        {markers.map((m, i) => (
          <span
            key={i}
            title={m.label}
            className="pointer-events-none absolute top-0 h-6 w-0.5"
            style={{ left: `calc(${max ? (m.frame / max) * 100 : 0}% )`, background: m.color }}
          />
        ))}
      </div>
      <div className="flex items-center gap-1">
        <Buttons playing={playing} onTogglePlay={onTogglePlay} onStep={onStep} />
        <div className="num ml-2 min-w-0 flex-1 truncate text-xs text-muted" data-testid="frame-label">
          {timeLabel}
        </div>
        <select
          aria-label="Playback speed"
          value={rate}
          onChange={(e) => onRate(Number(e.target.value))}
          className="num h-11 rounded-md border border-line bg-bg px-2 text-xs"
        >
          {RATES.map((r) => (
            <option key={r} value={r}>
              {r}×
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

/** Kept apart: the rest of the bar re-renders along with the video. */
const Buttons = memo(function Buttons({ playing, onTogglePlay, onStep }: Pick<Props, 'playing' | 'onTogglePlay' | 'onStep'>) {
  return (
    <>
      <IconBtn label="Back 10 frames (Shift+←)" onClick={() => onStep(-10)}>
        <ChevronsLeft size={18} />
      </IconBtn>
      <IconBtn label="Back 1 frame (←)" onClick={() => onStep(-1)}>
        <ChevronLeft size={18} />
      </IconBtn>
      <button
        aria-label={playing ? 'Pause (Space)' : 'Play (Space)'}
        onClick={onTogglePlay}
        className="flex h-11 w-11 items-center justify-center rounded-full bg-ink text-bg"
        data-testid="play"
      >
        {playing ? <Pause size={18} /> : <Play size={18} className="translate-x-px" />}
      </button>
      <IconBtn label="Forward 1 frame (→)" onClick={() => onStep(1)}>
        <ChevronRight size={18} />
      </IconBtn>
      <IconBtn label="Forward 10 frames (Shift+→)" onClick={() => onStep(10)}>
        <ChevronsRight size={18} />
      </IconBtn>
    </>
  );
});

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button aria-label={label} title={label} onClick={onClick} className="flex h-11 w-11 items-center justify-center rounded-md text-ink hover:bg-white/5">
      {children}
    </button>
  );
}
