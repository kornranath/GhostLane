import { memo } from 'react';
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Pause, Play } from 'lucide-react';

interface Props {
  frame: number;
  frameCount: number;
  playing: boolean;
  rate: number;
  timeLabel: string;
  markers: { frame: number; color: string; label: string; small?: boolean }[];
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
      <div className="relative mx-2 h-11">
        {/* The clip as a bar: its tracked stretch, gaps in amber, and what has been played. */}
        <div className="pointer-events-none absolute inset-x-0 top-1/2 h-2.5 -translate-y-1/2 -skew-x-12 overflow-hidden bg-line">
          <span className="absolute inset-y-0 left-0 bg-muted/45" style={{ width: `${(100 * frame) / Math.max(1, max)}%` }} />
          {tracked && (
            <div className="absolute inset-x-0 bottom-0 h-1" data-testid="track-strip">
              <span className="absolute h-1 bg-ghost1" title="Runner tracked" style={span(tracked.from, tracked.to)} />
              {tracked.gaps.map((g) => (
                <span key={g.from} className="absolute h-1 bg-ghost2" title="Runner not seen" style={span(g.from, g.to)} />
              ))}
            </div>
          )}
        </div>
        {markers.map((m, i) => (
          <span key={i} title={m.label} className={`pointer-events-none absolute w-0.5 -translate-x-1/2 ${m.small ? 'top-[18px] h-2' : 'top-1.5 h-8'}`} style={{ left: `${max ? (m.frame / max) * 100 : 0}%`, background: m.color }}>
            {!m.small && <span className="absolute left-0 top-0 h-2 w-2" style={{ background: m.color, clipPath: 'polygon(0 0, 100% 50%, 0 100%)' }} />}
          </span>
        ))}
        <input
          type="range"
          min={0}
          max={max}
          step={1}
          value={frame}
          aria-label="Scrub frames"
          onChange={(e) => onSeek(Number(e.target.value))}
          // The middle of the handle, not its edge, is where the picture is.
          className="scrub absolute -inset-x-[7px] w-[calc(100%+14px)]"
        />
      </div>
      <div className="flex flex-wrap items-center gap-1 max-sm:justify-between">
        <Buttons playing={playing} onTogglePlay={onTogglePlay} onStep={onStep} />
        {/* On a phone it has a line of its own: beside the buttons only its first word fits. */}
        <div className="num min-w-0 truncate text-xs text-muted max-sm:order-first max-sm:-mt-1 max-sm:w-full max-sm:px-1 max-sm:text-[11px] sm:ml-2 sm:flex-1" data-testid="frame-label">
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
        className="flex h-11 w-11 items-center justify-center rounded-full bg-ghost1 text-on1 transition hover:brightness-110 active:scale-95"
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
    <button aria-label={label} title={label} onClick={onClick} className="flex h-11 w-11 items-center justify-center rounded-md text-ink hover:bg-tint">
      {children}
    </button>
  );
}
