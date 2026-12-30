// Which ghosts can be raced on a clip, and the ghost behind each choice.

import type { Athlete, EventKey, PersonalRecord, Run } from '../types';
import { prKey } from '../types';
import type { Ghost } from '../engine/ghost';
import { curveFromModel, modelPeak, solveTargetModel, tauFromHistory, timeScaleCurve } from '../engine/sprintModel';
import { formatTimeWithUncertainty } from '../engine/timing';
import { ghostFromRun } from './analysis';

export const GHOST_COLORS = ['#00E5FF', '#FFB800', '#B388FF'] as const;
export const MAX_GHOSTS = GHOST_COLORS.length;

/** 'auto' = the athlete's PR, 'none', 'best' = the squad's fastest, 'target', `pr:<key>`, `run:<id>`. */
export type GhostChoice = string;

export interface GhostOption {
  key: GhostChoice;
  label: string;
  group: 'PRs' | 'Earlier runs';
}

interface Squad {
  prs: readonly PersonalRecord[];
  runs: readonly Run[];
  runById: ReadonlyMap<string, Run>;
  athleteById: ReadonlyMap<string, Athlete>;
}

const sameEvent = (a: EventKey, b: EventKey) => a.distanceM === b.distanceM && a.startType === b.startType;
const timeText = (r: Run) => formatTimeWithUncertainty(r.totalTimeS, r.uncertaintyS).value;
const day = (r: Run) => new Date(r.recordedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const first = (a: Athlete | undefined) => (a?.name.split(' ')[0] ?? 'Runner').toUpperCase();

export function ghostOptions(squad: Squad, event: EventKey, athleteId: string | null): GhostOption[] {
  const prs = squad.prs.filter((p) => sameEvent(p.event, event) && squad.runById.has(p.runId) && squad.athleteById.has(p.athleteId));
  const isPR = new Set(prs.map((p) => p.runId));
  return [
    ...prs.map((p) => ({ key: `pr:${p.key}`, label: `${squad.athleteById.get(p.athleteId)!.name} · PR ${timeText(squad.runById.get(p.runId)!)}`, group: 'PRs' as const })),
    ...squad.runs
      .filter((r) => r.athleteId === athleteId && sameEvent(r.event, event) && !isPR.has(r.id))
      .slice(0, 12)
      .map((r) => ({ key: `run:${r.id}`, label: `${day(r)} · ${timeText(r)}`, group: 'Earlier runs' as const })),
  ];
}

export interface TargetInfo {
  warning: string | null;
  /** 'pr' = the athlete's own PR sped up or slowed down. */
  basis: 'pr' | 'model';
}

/** A ghost that finishes in exactly `timeS`. With a PR it runs like the athlete does, otherwise like a typical sprinter. */
export function targetGhost(typedS: number, event: EventKey, pr: Run | null, taus: readonly number[], athlete: Athlete | undefined, color: string, reactionS = 0): { ghost: Ghost; info: TargetInfo } | null {
  // A time from the gun includes the reaction; the ghost, like every record, runs from first movement. No gun in a flying start.
  const timeS = typedS - (event.startType === 'flying' ? 0 : reactionS);
  if (!(timeS > 0) || !Number.isFinite(timeS)) return null;
  const { distanceM, startType } = event;
  // Faster than 13 m/s or slower than a walk on average: a typo.
  if (distanceM / timeS > 13 || distanceM / timeS < 1) return null;
  const solved = solveTargetModel(distanceM, timeS, startType, tauFromHistory(taus));
  const usePR = !!pr && Math.abs(timeS / pr.totalTimeS - 1) < 0.25;
  const run = usePR ? ghostFromRun(pr, athlete, color, '') : null;
  const curve = run ? timeScaleCurve(run.curve, pr!.totalTimeS, timeS) : curveFromModel(solved.params, startType, timeS);
  const peak = run ? Math.max(...curve.map((p) => p.v)) : modelPeak(solved.params, startType, timeS).v;
  return {
    ghost: { id: 'target', label: `TARGET ${typedS.toFixed(2)}`, color, curve, distanceM, finishTimeS: timeS, startType, heightM: athlete?.heightM ?? 1.75 },
    info: { basis: usePR ? 'pr' : 'model', warning: peak > 12.5 ? `Needs a top speed of about ${peak.toFixed(1)} m/s: faster than any recorded human sprint.` : null },
  };
}

/** The ghosts for the choices made, each in the colour of its place. A run is never drawn twice. */
export function resolveGhosts(squad: Squad, event: EventKey, athleteId: string | null, choices: readonly GhostChoice[], targetS: number | null, taus: readonly number[], thisRunId: string | null = null, targetReactionS = 0): { ghosts: (Ghost | null)[]; target: TargetInfo | null } {
  const own = athleteId ? squad.prs.find((p) => p.key === prKey(athleteId, event)) : undefined;
  // Once this very run is the PR, it goes on racing the PR before: against itself every gap is zero.
  const before = own && own.runId === thisRunId ? [...own.previousRunIds].reverse().find((id) => squad.runById.has(id)) : own?.runId;
  const ownRun = before ? squad.runById.get(before) ?? null : null;
  const athlete = athleteId ? squad.athleteById.get(athleteId) : undefined;
  let target: TargetInfo | null = null;
  const used = new Set<string>();
  const ghosts = choices.slice(0, MAX_GHOSTS).map((choice, i): Ghost | null => {
    const color = GHOST_COLORS[i];
    if (choice === 'target') {
      if (used.has('target') || targetS === null) return null;
      const t = targetGhost(targetS, event, ownRun, taus, athlete, color, targetReactionS);
      if (!t) return null;
      used.add('target');
      target = t.info;
      return t.ghost;
    }
    const prRun = (p: PersonalRecord | undefined) => (p && sameEvent(p.event, event) ? squad.runById.get(p.runId) ?? null : null);
    const run =
      choice === 'auto'
        ? ownRun
        : choice === 'best'
          ? squad.prs.flatMap((p) => prRun(p) ?? []).reduce<Run | null>((a, b) => (a && a.totalTimeS <= b.totalTimeS ? a : b), null)
          : choice.startsWith('pr:')
            ? prRun(squad.prs.find((p) => `pr:${p.key}` === choice))
            : choice.startsWith('run:')
              ? squad.runById.get(choice.slice(4)) ?? null
              : null;
    if (!run || !sameEvent(run.event, event) || used.has(run.id)) return null;
    used.add(run.id);
    const a = squad.athleteById.get(run.athleteId);
    const isPR = squad.prs.some((p) => p.runId === run.id);
    const label = run.athleteId === athleteId ? `${isPR ? 'PR' : run === ownRun ? 'OLD PR' : day(run).toUpperCase()} ${timeText(run)}` : `${first(a)} ${timeText(run)}`;
    return ghostFromRun(run, a, color, label);
  });
  return { ghosts, target };
}
