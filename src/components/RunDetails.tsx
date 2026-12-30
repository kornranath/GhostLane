import { useState } from 'react';
import type { Run } from '../types';
import { putRun } from '../storage/db';
import { inputCls } from './ui';

export const RUN_TAGS = ['training', 'competition', 'spikes', 'flats', 'wind-aided'];
/** Above this tail wind records do not count (World Athletics), m/s. */
export const LEGAL_WIND_MPS = 2;
export const windText = (w: number) => `${w > 0 ? '+' : w < 0 ? '−' : ''}${Math.abs(w).toFixed(1)}`;

/** Tags, wind and notes of a saved run. Every change is stored at once. */
export function RunDetails({ run, onChanged }: { run: Run; onChanged: () => void }) {
  const [wind, setWind] = useState(run.windMps === undefined ? '' : String(run.windMps));
  const [notes, setNotes] = useState(run.notes ?? '');
  const save = async (patch: Partial<Run>) => {
    await putRun({ ...run, ...patch });
    onChanged();
  };
  return (
    <div className="space-y-3" data-testid="run-details">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Tags">
        {RUN_TAGS.map((t) => {
          const on = run.tags.includes(t);
          return (
            <button
              key={t}
              aria-pressed={on}
              onClick={() => void save({ tags: on ? run.tags.filter((x) => x !== t) : [...run.tags, t] })}
              className={`min-h-11 rounded-full border px-3 text-xs transition ${on ? 'border-ghost1 bg-ghost1/15 text-ink' : 'border-line text-muted hover:text-ink'}`}
            >
              {t}
            </button>
          );
        })}
      </div>
      <div className="flex gap-2">
        <label className="w-28 shrink-0">
          <span className="micro mb-1 block">Wind m/s</span>
          <input
            className={`${inputCls} num`}
            inputMode="text"
            placeholder="+0.0"
            value={wind}
            onChange={(e) => setWind(e.target.value)}
            onBlur={() => {
              const w = Number(wind.replace('−', '-').replace(',', '.'));
              if (wind.trim() === '') void save({ windMps: undefined });
              else if (Number.isFinite(w) && Math.abs(w) < 20) {
                const windMps = Math.round(w * 10) / 10;
                setWind(String(windMps));
                void save({ windMps, tags: windMps > LEGAL_WIND_MPS && !run.tags.includes('wind-aided') ? [...run.tags, 'wind-aided'] : run.tags });
              } else setWind(run.windMps === undefined ? '' : String(run.windMps));
            }}
          />
        </label>
        <label className="min-w-0 flex-1">
          <span className="micro mb-1 block">Notes</span>
          <input className={inputCls} value={notes} placeholder="How did it feel? What changed?" onChange={(e) => setNotes(e.target.value)} onBlur={() => notes !== (run.notes ?? '') && void save({ notes: notes.trim() || undefined })} />
        </label>
      </div>
    </div>
  );
}
