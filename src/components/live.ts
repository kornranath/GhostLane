// The moment shown in the video, for charts that run along with it. A context, so that only the playhead re-renders during
// playback and not the panel it is in (see LiveFrame.tsx).

import { createContext } from 'react';
import type { FrameSource } from '../sources/FrameSource';

export interface LiveMoment {
  source: FrameSource;
  frame: number;
  /** Race time of the active runner at a frame, s. */
  timeAt: (frame: number) => number | null;
}

export const LiveContext = createContext<LiveMoment | null>(null);
