import { describe, expect, it } from 'vitest';
import type { Athlete, PersonalRecord, Run } from '../../src/types';
import { prKey } from '../../src/types';
import { makeBackup, mergeBackup, parseBackup, type SquadData } from '../../src/state/backup';
import { fileNameFor, runCsv, type ExportedRun } from '../../src/state/exportRun';
import { GHOST_COLORS, ghostOptions, resolveGhosts, targetGhost } from '../../src/state/ghosts';
import { computeSplits, distanceAtTime } from '../../src/engine/kinematics';
import { curveFromModel, modelTimeAtDistance } from '../../src/engine/sprintModel';

const event = { distanceM: 60, startType: 'blocks' as const };
const athlete = (id: string, updatedAt = 1, name = `${id} Runner`): Athlete => ({ id, name, heightM: 1.8, heightSet: true, updatedAt });
const run = (id: string, athleteId: string, vmax: number, updatedAt = 1): Run => {
  const model = { vmax, tau: 1.2, c: 0 };
  const T = modelTimeAtDistance(model, 'blocks', 60);
  return {
    id, athleteId, event, recordedAt: 1000 + updatedAt, totalTimeS: T, uncertaintyS: 0.02, confidence: 'high', curve: curveFromModel(model, 'blocks', T), model, anchors: [], method: 'tracked',
    source: { fileName: 'x', fingerprint: 'x', captureFps: 60, slowMoFactor: 1, cameraMode: 'pan' }, tags: [], schemaVersion: 1, updatedAt,
  };
};
const pr = (athleteId: string, runId: string, updatedAt = 1, previousRunIds: string[] = []): PersonalRecord => ({ key: prKey(athleteId, event), athleteId, event, runId, approvedAt: updatedAt, previousRunIds, updatedAt });

describe('demo athletes with real runs', () => {
  const demoAthlete = { ...athlete('demo'), isDemo: true };
  const data: SquadData = { athletes: [demoAthlete], runs: [run('real', 'demo', 9), { ...run('made-up', 'demo', 10), isDemo: true }], prs: [pr('demo', 'real')] };

  it('go into a backup with the athlete they were filed under, without the made-up ones', () => {
    const b = parseBackup(JSON.stringify(makeBackup(data)));
    expect(b.athletes.map((a) => [a.id, a.isDemo])).toEqual([['demo', undefined]]);
    expect(b.runs.map((r) => r.id)).toEqual(['real']);
    expect(b.prs).toHaveLength(1);
  });
});

describe('backup', () => {
  const data: SquadData = { athletes: [athlete('a'), athlete('b'), { ...athlete('demo'), isDemo: true }], runs: [run('r1', 'a', 9), run('r2', 'b', 10)], prs: [pr('a', 'r1'), pr('b', 'r2')] };

  it('survives the way out and back, leaves demo people out, and can hold one athlete only', () => {
    const b = parseBackup(JSON.stringify(makeBackup(data)));
    expect(b.athletes.map((a) => a.id)).toEqual(['a', 'b']);
    expect(b.runs[0].totalTimeS).toBe(data.runs[0].totalTimeS);
    expect(Math.abs(b.runs[0].curve[300].d - data.runs[0].curve[300].d)).toBeLessThan(1e-4);
    const one = makeBackup(data, 'b');
    expect([one.athletes.length, one.runs.length, one.prs.length]).toEqual([1, 1, 1]);
  });

  it('refuses other files and damaged ones', () => {
    expect(() => parseBackup('hello')).toThrow(/not a GhostLane backup/);
    expect(() => parseBackup('{"a":1}')).toThrow(/not a GhostLane backup/);
    expect(() => parseBackup(JSON.stringify({ ...makeBackup(data), version: 2 }))).toThrow(/newer version/);
    const broken = makeBackup(data);
    expect(() => parseBackup(JSON.stringify({ ...broken, runs: [{ ...broken.runs[0], totalTimeS: null }] }))).toThrow(/Nothing was imported/);
    expect(() => parseBackup(JSON.stringify({ ...broken, prs: undefined }))).toThrow(/damaged/);
  });

  it('merges: newest wins, nothing is deleted, the slower history is kept', () => {
    const here: SquadData = { athletes: [athlete('a', 5, 'New name'), athlete('c')], runs: [run('r1', 'a', 9), run('r9', 'a', 9.5, 9)], prs: [pr('a', 'r9', 9)] };
    const m = mergeBackup(here, data);
    expect(m.write.athletes.map((a) => a.id)).toEqual(['b', 'demo']);
    expect(m.write.runs.map((r) => r.id)).toEqual(['r2']);
    // Our PR was approved later: it stays, and the other one joins its history.
    expect(m.write.prs.find((p) => p.athleteId === 'a')).toMatchObject({ runId: 'r9', previousRunIds: ['r1'] });
    expect(m.added).toMatchObject({ runs: 1, prs: 1 });
    // A second import changes nothing.
    const after: SquadData = { athletes: [...here.athletes, ...m.write.athletes], runs: [...here.runs, ...m.write.runs], prs: [...m.write.prs] };
    expect(mergeBackup(after, data)).toMatchObject({ write: { athletes: [], runs: [], prs: [] }, updated: 0, skipped: 0 });
  });

  it('skips records that belong to nobody', () => {
    const m = mergeBackup({ athletes: [], runs: [], prs: [] }, { athletes: [athlete('a')], runs: [run('r1', 'a', 9), run('rx', 'ghost', 9)], prs: [pr('a', 'gone')] });
    expect(m.write.runs.map((r) => r.id)).toEqual(['r1']);
    expect(m.write.prs).toEqual([]);
    expect(m.skipped).toBe(2);
  });
});

describe('ghosts to choose from', () => {
  const runs = [run('r1', 'a', 9), run('r0', 'a', 8.5), run('r2', 'b', 10)];
  const squad = { prs: [pr('a', 'r1'), pr('b', 'r2')], runs, runById: new Map(runs.map((r) => [r.id, r])), athleteById: new Map([athlete('a'), athlete('b')].map((a) => [a.id, a])) };

  it('offers PRs of the event and the earlier runs of the athlete', () => {
    expect(ghostOptions(squad, event, 'a').map((o) => o.key)).toEqual([`pr:${prKey('a', event)}`, `pr:${prKey('b', event)}`, 'run:r0']);
    expect(ghostOptions(squad, { distanceM: 100, startType: 'blocks' }, 'a')).toEqual([]);
  });

  it('resolves up to three, each in its own colour, never the same run twice', () => {
    const { ghosts } = resolveGhosts(squad, event, 'a', ['auto', 'best', 'run:r0'], null, []);
    expect(ghosts.map((g) => g?.id)).toEqual(['r1', 'r2', 'r0']);
    expect(ghosts.map((g) => g?.color)).toEqual([...GHOST_COLORS]);
    expect(ghosts[0]!.label).toMatch(/^PR /);
    expect(ghosts[1]!.label).toMatch(/^B /);
    expect(resolveGhosts(squad, event, 'a', ['auto', `pr:${prKey('a', event)}`], null, []).ghosts[1]).toBeNull();
    expect(resolveGhosts(squad, event, null, ['auto'], null, []).ghosts).toEqual([null]);
  });

  it('builds a target ghost that crosses the line exactly on time', () => {
    for (const base of [runs[0], null]) {
      const t = targetGhost(7.1, event, base, [], undefined, '#fff')!;
      expect(t.info.basis).toBe(base ? 'pr' : 'model');
      expect(t.ghost.finishTimeS).toBe(7.1);
      expect(distanceAtTime(t.ghost.curve, 7.1)).toBeCloseTo(60, 2);
    }
    expect(targetGhost(5, event, null, [], undefined, '#fff')!.info.warning).toMatch(/top speed/);
    expect(targetGhost(0.7, event, null, [], undefined, '#fff')).toBeNull();
    expect(targetGhost(NaN, event, null, [], undefined, '#fff')).toBeNull();
  });
});

describe('spreadsheet export', () => {
  const r = run('r1', 'a', 9);
  const out: ExportedRun = { name: '=cmd("x"), Jo', event, recordedAt: Date.UTC(2026, 11, 30), timeText: '7.40', uncertaintyText: '±0.02', totalTimeS: r.totalTimeS, uncertaintyS: 0.02, basis: 'tracked', confidence: 'high', curve: r.curve, splits: computeSplits(r.curve, [10, 20, 30, 40, 50, 60]), peakMps: 9 };

  it('writes plain tables and keeps names from being run as formulas', () => {
    const csv = runCsv(out);
    expect(csv.split('\r\n')[0]).toBe(`Athlete,"'=cmd(""x""), Jo"`);
    expect(csv).toContain('Distance (m),Time (s),Split (s),Speed (m/s)');
    expect(csv).toMatch(/\r\n60,\d\.\d+,/);
    expect(csv).toContain('reaction time not included');
    expect(fileNameFor(out, 'csv')).toBe('ghostlane-60-m-blocks-7.40-2026-12-30.csv');
  });
});
