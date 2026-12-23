import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Athlete, EventKey, PersonalRecord, Run } from '../types';
import { prKey } from '../types';
import { listAthletes, listPRs, listRuns } from '../storage/db';

export function useSquad() {
  const [athletes, setAthletes] = useState<Athlete[]>([]);
  const [prs, setPrs] = useState<PersonalRecord[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    const [a, p, r] = await Promise.all([listAthletes(), listPRs(), listRuns()]);
    setAthletes(a);
    setPrs(p);
    setRuns(r);
    setLoaded(true);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const athleteById = useMemo(() => new Map(athletes.map((a) => [a.id, a])), [athletes]);
  const runById = useMemo(() => new Map(runs.map((r) => [r.id, r])), [runs]);

  const prRunFor = useCallback(
    (athleteId: string | null, event: EventKey): Run | null => {
      if (!athleteId) return null;
      const pr = prs.find((p) => p.key === prKey(athleteId, event));
      return pr ? runById.get(pr.runId) ?? null : null;
    },
    [prs, runById],
  );

  /** τ from runs whose curve was actually fitted (not assumed). */
  const historyTaus = useCallback(
    (athleteId: string | null) => (athleteId ? runs.filter((r) => r.athleteId === athleteId && r.method !== 'model-from-total').map((r) => r.model.tau) : []),
    [runs],
  );

  // One object while nothing changed: results depend on it, and solving them again on every frame stops playback.
  return useMemo(
    () => ({ athletes, prs, runs, loaded, refresh, athleteById, runById, prRunFor, historyTaus }),
    [athletes, prs, runs, loaded, refresh, athleteById, runById, prRunFor, historyTaus],
  );
}
