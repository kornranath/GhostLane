// The few readouts that run along with the video (clock, scrubber). During playback the app itself re-renders only
// about ten times a second (App.tsx): rendering everything for every video frame costs a phone the time it needs to
// draw the frames, and then the picture and the ghost on it stutter.

import { startTransition, useEffect, useState, type ReactNode } from 'react';
import type { FrameSource } from '../sources/FrameSource';

/** At most this often: high-speed clips present more frames than anybody can read. */
const MIN_INTERVAL_MS = 30;

/** @param frame  the app's own frame: shown whenever the clip is not playing */
export function LiveFrame({ source, frame, children }: { source: FrameSource; frame: number; children: (frame: number) => ReactNode }) {
  const [live, setLive] = useState<{ source: FrameSource; frame: number } | null>(null);
  useEffect(() => {
    let last = 0;
    return source.onFrame((f) => {
      if (!source.isPlaying()) return setLive(null);
      const now = performance.now();
      if (now - last < MIN_INTERVAL_MS) return;
      last = now;
      startTransition(() => setLive({ source, frame: f })); // may wait; drawing the next frame may not
    });
  }, [source]);
  return <>{children(live && live.source === source && source.isPlaying() ? live.frame : frame)}</>;
}
