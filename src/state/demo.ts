// "Load demo": a demo squad with pre-approved PRs, and a ready-made draft for the synthetic clip so the
// ghost appears immediately. Everything is flagged isDemo (or keyed demo:) and removable in one click.

import type { AnalysisDraft, Athlete, Run } from '../types';
import { SCHEMA_VERSION } from '../types';
import { approvePR, listAthletes, putAthlete, putRun, saveDraft } from '../storage/db';
import { curveFromModel, modelTimeAtDistance } from '../engine/sprintModel';
import { SyntheticScene, demoFingerprint, makeSyntheticConfig, type SyntheticFps, type SyntheticVariantId } from '../sources/syntheticScene';

export const DEMO_ATHLETES: Athlete[] = [
  { id: 'demo-athlete-A', name: 'Alex Rivera', heightM: 1.8, heightSet: true, group: 'Senior', isDemo: true, updatedAt: 0 },
  { id: 'demo-athlete-B', name: 'Bea Okafor', heightM: 1.68, heightSet: true, group: 'Senior', isDemo: true, updatedAt: 0 },
  { id: 'demo-athlete-C', name: 'Cam Liu', heightM: 1.75, heightSet: false, group: 'U18', isDemo: true, updatedAt: 0 },
];

/** Demo PRs on 60 m blocks: Alex's PR is slower than the demo clip (NEW PR), Bea's is faster. */
const DEMO_PRS = [
  { athleteId: 'demo-athlete-A', model: { vmax: 10.0, tau: 1.2, c: 0 }, daysAgo: 21 },
  { athleteId: 'demo-athlete-B', model: { vmax: 9.55, tau: 1.22, c: 0 }, daysAgo: 35 },
];

export const demoAthleteIdForRunnerKey = (key: string) => `demo-athlete-${key}`;

export async function seedDemoData(): Promise<void> {
  // One who was kept for their real runs is left as they are: no demo name, flag or PR over them.
  const kept = new Set((await listAthletes()).filter((a) => !a.isDemo).map((a) => a.id));
  for (const a of DEMO_ATHLETES) if (!kept.has(a.id)) await putAthlete({ ...a, updatedAt: Date.now() });
  for (const p of DEMO_PRS.filter((q) => !kept.has(q.athleteId))) {
    const T = modelTimeAtDistance(p.model, 'blocks', 60);
    const run: Run = {
      id: `demo-run-${p.athleteId}`,
      athleteId: p.athleteId,
      event: { distanceM: 60, startType: 'blocks' },
      recordedAt: Date.now() - p.daysAgo * 86400_000,
      totalTimeS: T,
      uncertaintyS: Math.SQRT2 / 120,
      confidence: 'high',
      curve: curveFromModel(p.model, 'blocks', T),
      model: p.model,
      anchors: [{ distanceM: 60, tS: T }],
      method: 'tracked',
      source: { fileName: 'demo', fingerprint: 'demo:seed', captureFps: 120, slowMoFactor: 1, cameraMode: 'tripod' },
      tags: ['training'],
      isDemo: true,
      schemaVersion: SCHEMA_VERSION,
      updatedAt: Date.now(),
    };
    await putRun(run);
    await approvePR(run);
  }
}

/** Draft for a demo clip: runners assigned, start/finish suggested from ground truth, calibration preset. */
export function demoDraft(variant: SyntheticVariantId, fps: SyntheticFps): AnalysisDraft {
  const scene = new SyntheticScene(makeSyntheticConfig(variant, fps));
  const cfg = scene.cfg;
  return {
    fingerprint: demoFingerprint(variant, fps),
    fileName: `Demo ${variant} ${fps} fps`,
    setup: {
      event: { distanceM: cfg.distanceM, startType: cfg.startType },
      slowMoFactor: 1,
      captureFps: fps,
      cameraPosition: 'middle',
      cameraKind: variant === 'tripod60' ? 'tripod' : 'pan',
      slowMoAnswered: true,
    },
    runners: scene.runners.map((r, i) => ({
      id: `demo-runner-${r.key}`,
      athleteId: demoAthleteIdForRunnerKey(r.key),
      startFrame: r.startFrame,
      finishFrame: r.finishFrame,
      anchors: [],
      suggested: true,
      seed: { frame: r.startFrame, ...scene.truthAt(r.startFrame)[i].torso },
    })),
    calibration: scene.calibrationLines(),
    step: 'mark',
    updatedAt: Date.now(),
  };
}

export async function ensureDemoDraft(variant: SyntheticVariantId, fps: SyntheticFps, existing: AnalysisDraft | undefined): Promise<AnalysisDraft> {
  if (existing) return existing;
  const d = demoDraft(variant, fps);
  await saveDraft(d);
  return d;
}
