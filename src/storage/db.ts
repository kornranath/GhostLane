// IndexedDB storage (brief §7.4) via idb. Stable UUIDs and updatedAt on everything; schema migrations
// in `upgrade`. Nothing here talks to the network.

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { AnalysisDraft, Athlete, EventKey, PersonalRecord, Run } from '../types';
import type { TrackingData } from '../engine/trackingPipeline';
import { prKey } from '../types';
import { isCurrentTrack } from './trackCache';
import { realOwners } from '../state/backup';

export const DB_NAME = 'ghostlane';
export const DB_VERSION = 2;

/** Per-clip tracking cache (screen coordinates: like the draft, never part of a record). */
export interface TrackRecord {
  key: string; // `${fingerprint}|${runnerId}`
  fingerprint: string;
  runnerId: string;
  data: TrackingData;
  updatedAt: number;
}

export const trackKey = (fingerprint: string, runnerId: string) => `${fingerprint}|${runnerId}`;

interface GhostLaneDB extends DBSchema {
  athletes: { key: string; value: Athlete };
  runs: { key: string; value: Run; indexes: { byAthlete: string } };
  prs: { key: string; value: PersonalRecord; indexes: { byAthlete: string } };
  drafts: { key: string; value: AnalysisDraft };
  meta: { key: string; value: { key: string; value: unknown } };
  tracks: { key: string; value: TrackRecord; indexes: { byFingerprint: string } };
}

let dbPromise: Promise<IDBPDatabase<GhostLaneDB>> | null = null;

export function db(): Promise<IDBPDatabase<GhostLaneDB>> {
  if (!dbPromise) {
    dbPromise = openDB<GhostLaneDB>(DB_NAME, DB_VERSION, {
      upgrade(d, oldVersion) {
        // Migrations run in order.
        if (oldVersion < 1) {
          d.createObjectStore('athletes', { keyPath: 'id' });
          const runs = d.createObjectStore('runs', { keyPath: 'id' });
          runs.createIndex('byAthlete', 'athleteId');
          const prs = d.createObjectStore('prs', { keyPath: 'key' });
          prs.createIndex('byAthlete', 'athleteId');
          d.createObjectStore('drafts', { keyPath: 'fingerprint' });
          d.createObjectStore('meta', { keyPath: 'key' });
        }
        if (oldVersion < 2) {
          const tracks = d.createObjectStore('tracks', { keyPath: 'key' });
          tracks.createIndex('byFingerprint', 'fingerprint');
        }
      },
    });
  }
  return dbPromise;
}

export function uuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// ---------------- Athletes ----------------

export async function listAthletes(): Promise<Athlete[]> {
  const all = await (await db()).getAll('athletes');
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

export async function putAthlete(a: Athlete): Promise<void> {
  await (await db()).put('athletes', { ...a, updatedAt: Date.now() });
}

export function newAthlete(name: string, heightM?: number, group?: string): Athlete {
  return { id: uuid(), name: name.trim(), heightM: heightM ?? 1.75, heightSet: heightM !== undefined, group, updatedAt: Date.now() };
}

/** Delete an athlete and all their data: runs, PRs, their tracking data and torso keyframes, and their
 *  assignment in any saved draft. */
export async function deleteAthleteCascade(athleteId: string): Promise<{ runs: number; prs: number }> {
  const d = await db();
  const tx = d.transaction(['athletes', 'runs', 'prs', 'drafts', 'tracks'], 'readwrite');
  const runKeys = await tx.objectStore('runs').index('byAthlete').getAllKeys(athleteId);
  for (const k of runKeys) await tx.objectStore('runs').delete(k);
  const prKeys = await tx.objectStore('prs').index('byAthlete').getAllKeys(athleteId);
  for (const k of prKeys) await tx.objectStore('prs').delete(k);
  let cursor = await tx.objectStore('drafts').openCursor();
  while (cursor) {
    const draft = cursor.value;
    if (draft.runners.some((r) => r.athleteId === athleteId)) {
      for (const r of draft.runners) if (r.athleteId === athleteId) await tx.objectStore('tracks').delete(trackKey(draft.fingerprint, r.id));
      await cursor.update({
        ...draft,
        runners: draft.runners.map((r) => (r.athleteId === athleteId ? { ...r, athleteId: null, savedRunId: undefined, seed: undefined, keyframes: undefined, deletedFrames: undefined } : r)),
        updatedAt: Date.now(),
      });
    }
    cursor = await cursor.continue();
  }
  await tx.objectStore('athletes').delete(athleteId);
  await tx.done;
  return { runs: runKeys.length, prs: prKeys.length };
}

// ---------------- Runs and PRs ----------------

export async function putRun(run: Run): Promise<void> {
  await (await db()).put('runs', { ...run, updatedAt: Date.now() });
}

export async function getRun(id: string): Promise<Run | undefined> {
  return (await db()).get('runs', id);
}

export async function listRuns(athleteId?: string): Promise<Run[]> {
  const d = await db();
  const runs = athleteId ? await d.getAllFromIndex('runs', 'byAthlete', athleteId) : await d.getAll('runs');
  return runs.sort((a, b) => b.recordedAt - a.recordedAt);
}

export async function deleteRun(id: string): Promise<void> {
  const d = await db();
  const tx = d.transaction(['runs', 'prs'], 'readwrite');
  await tx.objectStore('runs').delete(id);
  // If it was a PR, fall back to the previous PR run that still exists.
  let cursor = await tx.objectStore('prs').openCursor();
  while (cursor) {
    const pr = cursor.value;
    if (pr.runId === id) {
      const prev = [...pr.previousRunIds].reverse();
      let replacement: string | undefined;
      for (const rid of prev) if (await tx.objectStore('runs').get(rid)) {
        replacement = rid;
        break;
      }
      if (replacement) await cursor.update({ ...pr, runId: replacement, previousRunIds: pr.previousRunIds.filter((r) => r !== replacement), updatedAt: Date.now() });
      else await cursor.delete();
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}

export async function listPRs(): Promise<PersonalRecord[]> {
  return (await db()).getAll('prs');
}

export async function getPR(athleteId: string, event: EventKey): Promise<{ pr: PersonalRecord; run: Run } | null> {
  const d = await db();
  const pr = await d.get('prs', prKey(athleteId, event));
  if (!pr) return null;
  const run = await d.get('runs', pr.runId);
  return run ? { pr, run } : null;
}

/** Approve a run as the athlete's PR for its exact event. The coach always decides; never automatic. */
export async function approvePR(run: Run): Promise<PersonalRecord> {
  const d = await db();
  const key = prKey(run.athleteId, run.event);
  const existing = await d.get('prs', key);
  const pr: PersonalRecord = {
    key,
    athleteId: run.athleteId,
    event: run.event,
    runId: run.id,
    approvedAt: Date.now(),
    previousRunIds: existing ? [...existing.previousRunIds.filter((r) => r !== run.id), existing.runId].filter((r) => r !== run.id) : [],
    isDemo: run.isDemo,
    updatedAt: Date.now(),
  };
  await d.put('prs', pr);
  return pr;
}

/** Stores the records of a merged backup as they are, with their own dates. */
export async function putMerged(write: { athletes: Athlete[]; runs: Run[]; prs: PersonalRecord[] }): Promise<void> {
  const d = await db();
  const tx = d.transaction(['athletes', 'runs', 'prs'], 'readwrite');
  for (const a of write.athletes) void tx.objectStore('athletes').put(a);
  for (const r of write.runs) void tx.objectStore('runs').put(r);
  for (const p of write.prs) void tx.objectStore('prs').put(p);
  await tx.done;
}

/** When the squad was last backed up (ms), or null. */
export async function lastBackup(): Promise<number | null> {
  const m = await (await db()).get('meta', 'lastBackup');
  return typeof m?.value === 'number' ? m.value : null;
}

export async function noteBackup(): Promise<void> {
  await (await db()).put('meta', { key: 'lastBackup', value: Date.now() });
}

// ---------------- Drafts ----------------

export async function saveDraft(draft: AnalysisDraft): Promise<void> {
  await (await db()).put('drafts', { ...draft, updatedAt: Date.now() });
}

export async function getDraft(fingerprint: string): Promise<AnalysisDraft | undefined> {
  return (await db()).get('drafts', fingerprint);
}

export async function deleteDraft(fingerprint: string): Promise<void> {
  const tx = (await db()).transaction(['drafts', 'tracks'], 'readwrite');
  await tx.objectStore('drafts').delete(fingerprint);
  for (const k of await tx.objectStore('tracks').index('byFingerprint').getAllKeys(fingerprint)) await tx.objectStore('tracks').delete(k);
  await tx.done;
}

// ---------------- Demo data ----------------

/** Remove every record flagged isDemo, and demo drafts. */
export async function removeDemoData(): Promise<void> {
  const d = await db();
  const tx = d.transaction(['athletes', 'runs', 'prs', 'drafts', 'tracks'], 'readwrite');
  // Nothing real is left without its athlete: one who has real runs stays, and stops being a demo athlete.
  const own = realOwners(await tx.objectStore('runs').getAll());
  let a = await tx.objectStore('athletes').openCursor();
  while (a) {
    if (a.value.isDemo) {
      if (own.has(a.value.id)) await a.update({ ...a.value, isDemo: false, updatedAt: Date.now() });
      else await a.delete();
    }
    a = await a.continue();
  }
  for (const store of ['runs', 'prs'] as const) {
    let c = await tx.objectStore(store).openCursor();
    while (c) {
      if ((c.value as { isDemo?: boolean }).isDemo) await c.delete();
      c = await c.continue();
    }
  }
  let c = await tx.objectStore('drafts').openCursor();
  while (c) {
    if (c.value.fingerprint.startsWith('demo:')) await c.delete();
    c = await c.continue();
  }
  let t = await tx.objectStore('tracks').openCursor();
  while (t) {
    if (t.value.fingerprint.startsWith('demo:')) await t.delete();
    t = await t.continue();
  }
  await tx.done;
}

export async function hasDemoData(): Promise<boolean> {
  return (await listAthletes()).some((a) => a.isDemo);
}

// ---------------- Tracking cache ----------------

/** Cached tracking for a runner. A record written by another version of the tracker is removed and reported as
 *  outdated, so the coach can be told to track again. */
export async function getTrack(fingerprint: string, runnerId: string): Promise<{ data: TrackingData | null; outdated: boolean }> {
  const d = await db();
  const rec = await d.get('tracks', trackKey(fingerprint, runnerId));
  if (!rec) return { data: null, outdated: false };
  if (isCurrentTrack(rec.data)) return { data: rec.data, outdated: false };
  await d.delete('tracks', rec.key);
  return { data: null, outdated: true };
}

export async function putTrack(fingerprint: string, runnerId: string, data: TrackingData): Promise<void> {
  await (await db()).put('tracks', { key: trackKey(fingerprint, runnerId), fingerprint, runnerId, data, updatedAt: Date.now() });
}

export async function deleteTrack(fingerprint: string, runnerId: string): Promise<void> {
  await (await db()).delete('tracks', trackKey(fingerprint, runnerId));
}

// ---------------- Persistence ----------------

export interface StorageStatus {
  persisted: boolean | null;
  usageBytes: number | null;
  quotaBytes: number | null;
}

export async function requestPersistence(): Promise<boolean | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) return null;
  try {
    return (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    return null;
  }
}

export async function storageStatus(): Promise<StorageStatus> {
  if (typeof navigator === 'undefined' || !navigator.storage) return { persisted: null, usageBytes: null, quotaBytes: null };
  const [persisted, est] = await Promise.all([
    navigator.storage.persisted?.().catch(() => null) ?? Promise.resolve(null),
    navigator.storage.estimate?.().catch(() => null) ?? Promise.resolve(null),
  ]);
  return { persisted, usageBytes: est?.usage ?? null, quotaBytes: est?.quota ?? null };
}
