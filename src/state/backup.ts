// Squad backup: a file that moves athletes, runs and PRs between devices (brief §7.4). Pure functions; storage/db.ts
// reads and writes. Merging never deletes anything: of two versions of a record the one changed last stays.

import type { Athlete, PersonalRecord, Run } from '../types';
import { prKey } from '../types';

export interface SquadData {
  athletes: Athlete[];
  runs: Run[];
  prs: PersonalRecord[];
}

export interface Backup extends SquadData {
  app: 'ghostlane';
  kind: 'squad-backup';
  version: 1;
  exportedAt: number;
}

const round = (x: number) => Math.round(x * 1e4) / 1e4;

/** Athletes with runs of their own. A demo athlete among them (older versions offered them on real videos) is kept. */
export const realOwners = (runs: readonly { athleteId: string; isDemo?: boolean }[]) => new Set(runs.filter((r) => !r.isDemo).map((r) => r.athleteId));

/** @param athleteId  only this athlete */
export function makeBackup(data: SquadData, athleteId?: string): Backup {
  const mine = (id: string) => athleteId === undefined || id === athleteId;
  const own = realOwners(data.runs);
  return {
    app: 'ghostlane',
    kind: 'squad-backup',
    version: 1,
    exportedAt: Date.now(),
    athletes: data.athletes.filter((a) => mine(a.id) && (!a.isDemo || own.has(a.id))).map((a) => ({ ...a, isDemo: undefined })),
    // A tenth of a millimetre is plenty, and the file is a third of the size.
    runs: data.runs.filter((r) => mine(r.athleteId) && !r.isDemo).map((r) => ({ ...r, curve: r.curve.map((p) => ({ t: round(p.t), d: round(p.d), v: round(p.v) })) })),
    prs: data.prs.filter((p) => mine(p.athleteId) && !p.isDemo),
  };
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const text = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const isEvent = (e: unknown) => isObject(e) && finite(e.distanceM) && e.distanceM > 0 && ['blocks', 'standing', 'flying'].includes(e.startType as string);

/** Checks a file before anything of it is stored. Throws with a message for the coach. */
export function parseBackup(json: string): Backup {
  let b: unknown;
  try {
    b = JSON.parse(json);
  } catch {
    throw new Error('This file is not a GhostLane backup (it could not be read).');
  }
  if (!isObject(b) || b.app !== 'ghostlane' || b.kind !== 'squad-backup') throw new Error('This file is not a GhostLane backup.');
  if (b.version !== 1) throw new Error('This backup was made by a newer version of GhostLane. Update the app first.');
  const list = (k: string) => {
    if (!Array.isArray(b[k])) throw new Error('This backup is damaged: a list is missing.');
    return b[k] as unknown[];
  };
  const ok =
    list('athletes').every((a) => isObject(a) && text(a.id) && text(a.name) && finite(a.heightM) && finite(a.updatedAt)) &&
    list('runs').every(
      (r) =>
        isObject(r) && text(r.id) && text(r.athleteId) && isEvent(r.event) && finite(r.recordedAt) && finite(r.totalTimeS) && r.totalTimeS > 0 && finite(r.uncertaintyS) && finite(r.updatedAt) &&
        isObject(r.model) && isObject(r.source) && Array.isArray(r.tags) && Array.isArray(r.anchors) && Array.isArray(r.curve) && r.curve.length > 1 && r.curve.every((p) => isObject(p) && finite(p.t) && finite(p.d) && finite(p.v)),
    ) &&
    list('prs').every((p) => isObject(p) && text(p.athleteId) && isEvent(p.event) && text(p.runId) && Array.isArray(p.previousRunIds) && finite(p.updatedAt));
  if (!ok) throw new Error('This backup is damaged: some records are incomplete. Nothing was imported.');
  return b as unknown as Backup;
}

export interface MergeResult {
  /** Records to write; everything else stays as it is. */
  write: SquadData;
  added: { athletes: number; runs: number; prs: number };
  updated: number;
  /** Runs or PRs in the file that belong to nobody known. */
  skipped: number;
}

export function mergeBackup(here: SquadData, file: SquadData): MergeResult {
  const res: MergeResult = { write: { athletes: [], runs: [], prs: [] }, added: { athletes: 0, runs: 0, prs: 0 }, updated: 0, skipped: 0 };
  const merge = <T extends { updatedAt: number }>(kind: 'athletes' | 'runs' | 'prs', id: (x: T) => string, mine: readonly T[], theirs: readonly T[], write: T[], both?: (kept: T, other: T) => T) => {
    const known = new Map(mine.map((x) => [id(x), x]));
    for (const x of theirs) {
      const old = known.get(id(x));
      if (!old) {
        write.push(x);
        res.added[kind]++;
        continue;
      }
      const kept = x.updatedAt > old.updatedAt ? x : old;
      const joined = both ? both(kept, kept === x ? old : x) : kept;
      if (joined === old) continue;
      write.push(joined);
      res.updated++;
    }
  };
  merge('athletes', (a) => a.id, here.athletes, file.athletes, res.write.athletes);
  const athletes = new Set([...here.athletes, ...file.athletes].map((a) => a.id));
  const runs = file.runs.filter((r) => athletes.has(r.athleteId));
  merge('runs', (r) => r.id, here.runs, runs, res.write.runs);
  const runIds = new Set([...here.runs, ...runs].map((r) => r.id));
  const prs = file.prs.filter((p) => athletes.has(p.athleteId) && runIds.has(p.runId)).map((p) => ({ ...p, key: prKey(p.athleteId, p.event) }));
  res.skipped = file.runs.length - runs.length + file.prs.length - prs.length;
  // Two devices with different PRs: the one approved last counts, the other one stays in the history.
  merge('prs', (p) => p.key, here.prs, prs, res.write.prs, (kept, other) => {
    const history = [...new Set([...other.previousRunIds, ...(other.runId === kept.runId ? [] : [other.runId]), ...kept.previousRunIds])].filter((r) => r !== kept.runId);
    return history.length === kept.previousRunIds.length && history.every((r) => kept.previousRunIds.includes(r)) ? kept : { ...kept, previousRunIds: history };
  });
  return res;
}
