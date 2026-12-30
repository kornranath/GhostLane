import { describe, expect, it } from 'vitest';
import { testReportJson, testReportName, type ReportInput } from '../../src/state/testReport';

describe('test report', () => {
  const input = {
    draft: { fingerprint: 'f', runners: [{ id: 'r1', athleteId: 'athlete-7', savedRunId: 'run-9', startFrame: 3 }] },
    tracks: { r1: { points: new Float32Array([1, 2]) }, other: { points: [] } },
    results: [{ totalTimeS: 10.5, tracked: { distanceOf: () => 0 } }],
    heightsM: [1.8],
    note: 'ghost jumps at 30 m',
    officialTime: '10.63',
    madeAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  } as unknown as ReportInput;

  it('keeps what is needed to check a change, and no ids of the squad', () => {
    const r = JSON.parse(testReportJson(input));
    expect(r.format).toBe('ghostlane-test-report');
    expect(r.note).toBe('ghost jumps at 30 m');
    expect(r.draft.runners).toEqual([{ id: 'r1', startFrame: 3 }]);
    expect(r.tracks).toEqual({ r1: { points: [1, 2] } });
    expect(r.results[0]).toEqual({ totalTimeS: 10.5, tracked: {} });
    expect(testReportJson(input)).not.toMatch(/athlete-7|run-9/);
  });

  it('is named by when it was made', () => {
    expect(testReportName(input.madeAt)).toBe('ghostlane-test-2026-01-02-03-04-05.json');
  });
});
