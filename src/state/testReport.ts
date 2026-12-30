// A test of the app as one file: what the coach put in, what the app made of it and what went wrong, so that a change to
// the code can be checked against it. Saved on the device only. No video, pictures or athlete names.

import type { AnalysisDraft } from '../types';
import type { TrackingData } from '../engine/trackingPipeline';
import type { RunnerResult } from './analysis';

export interface ReportInput {
  draft: AnalysisDraft;
  clip: { name: string; width: number; height: number; fileFps: number; frames: number; timingMode: string; kind: string; pts: readonly number[] };
  /** In the order of `draft.runners`. */
  heightsM: number[];
  results: (RunnerResult | null)[];
  tracks: Record<string, TrackingData>;
  trackingError: string | null;
  vision: string;
  browser: string;
  appVersion: string;
  note: string;
  officialTime: string;
  madeAt: number;
}

export function testReportJson({ draft, tracks, results, heightsM, ...rest }: ReportInput): string {
  const report = {
    format: 'ghostlane-test-report',
    version: 1,
    ...rest,
    madeAt: new Date(rest.madeAt).toISOString(),
    // Athlete and saved-run ids mean nothing outside this device.
    draft: { ...draft, runners: draft.runners.map(({ athleteId: _a, savedRunId: _s, ...r }) => r) },
    heightsM,
    results,
    tracks: Object.fromEntries(draft.runners.flatMap((r) => (tracks[r.id] ? [[r.id, tracks[r.id]]] : []))),
  };
  // Functions (the solved camera's) drop out by themselves; typed arrays would otherwise turn into objects.
  return JSON.stringify(report, (_k, v: unknown) => (ArrayBuffer.isView(v) ? Array.from(v as Float32Array) : v));
}

export const testReportName = (madeAt: number) => `ghostlane-test-${new Date(madeAt).toISOString().slice(0, 19).replace(/[T:]/g, '-')}.json`;
