// IndexedDB storage (brief §7.4) via idb. Stable UUIDs and updatedAt on everything; schema migrations
// in `upgrade`. Nothing here talks to the network.

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { AnalysisDraft, Athlete, EventKey, PersonalRecord, Run } from '../types';
import { prKey } from '../types';

export const DB_NAME = 'ghostlane';
export const DB_VERSION = 1;

interface GhostLaneDB extends DBSchema {
  athletes: { key: string; value: Athlete };
  runs: { key: string; value: Run; indexes: { byAthlete: string } };
  prs: { key: string; value: PersonalRecord; indexes: { byAthlete: string } };
  drafts: { key: string; value: AnalysisDraft };
  meta: { key: string; value: { key: string; value: unknown } };
}

let dbPromise: Promise<IDBPDatabase<GhostLaneDB>> | null = null;

export function db(): Promise<IDBPDatabase<GhostLaneDB>> {
  if (!dbPromise) {
    dbPromise = openDB<GhostLaneDB>(DB_NAME, DB_VERSION, {
      upgrade(d, oldVersion) {
        // Migrations run in order; add `if (oldVersion < 2) { … }` blocks for future versions.
        if (oldVersion < 1) {
          d.createObjectStore('athletes', { keyPath: 'id' });
          const runs = d.createObjectStore('runs', { keyPath: 'id' });
          runs.createIndex('byAthlete', 'athleteId');
          const prs = d.createObjectStore('prs', { keyPath: 'key' });
          prs.createIndex('byAthlete', 'athleteId');
          d.createObjectStore('drafts', { keyPath: 'fingerprint' });
          d.createObjectStore('meta', { keyPath: 'key' });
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

/** Delete an athlete and all their data: runs, PRs, and their assignment in any saved draft. */
export async function deleteAthleteCascade(athleteId: string): Promise<{ runs: number; prs: number }> {
  const d = await db();
  const tx = d.transaction(['athletes', 'runs', 'prs', 'drafts'], 'readwrite');
  const runKeys = await tx.objectStore('runs').index('byAthlete').getAllKeys(athleteId);
  for (const k of runKeys) await tx.objectStore('runs').delete(k);
  const prKeys = await tx.objectStore('prs').index('byAthlete').getAllKeys(athleteId);
  for (const k of prKeys) await tx.objectStore('prs').delete(k);
  let cursor = await tx.objectStore('drafts').openCursor();
  while (cursor) {
    const draft = cursor.value;
    if (draft.runners.some((r) => r.athleteId === athleteId)) {
      await cursor.update({ ...draft, runners: draft.runners.map((r) => (r.athleteId === athleteId ? { ...r, athleteId: null, savedRunId: undefined } : r)), updatedAt: Date.now() });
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

// ---------------- Drafts ----------------

export async function saveDraft(draft: AnalysisDraft): Promise<void> {
  await (await db()).put('drafts', { ...draft, updatedAt: Date.now() });
}

export async function getDraft(fingerprint: string): Promise<AnalysisDraft | undefined> {
  return (await db()).get('drafts', fingerprint);
}

export async function deleteDraft(fingerprint: string): Promise<void> {
  await (await db()).delete('drafts', fingerprint);
}

// ---------------- Demo data ----------------

/** Remove every record flagged isDemo, and demo drafts. */
export async function removeDemoData(): Promise<void> {
  const d = await db();
  const tx = d.transaction(['athletes', 'runs', 'prs', 'drafts'], 'readwrite');
  for (const store of ['athletes', 'runs', 'prs'] as const) {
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
  await tx.done;
}

export async function hasDemoData(): Promise<boolean> {
  return (await listAthletes()).some((a) => a.isDemo);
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
