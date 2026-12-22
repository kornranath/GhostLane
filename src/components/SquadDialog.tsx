import { useEffect, useState } from 'react';
import { AlertTriangle, Trash2, UserPlus } from 'lucide-react';
import type { Athlete, PersonalRecord, Run } from '../types';
import { eventLabel } from '../types';
import { deleteAthleteCascade, newAthlete, putAthlete, removeDemoData, requestPersistence, storageStatus, type StorageStatus } from '../storage/db';
import { formatTimeWithUncertainty } from '../engine/timing';
import { Button, Field, Modal, inputCls } from './ui';

interface Props {
  athletes: Athlete[];
  prs: PersonalRecord[];
  runs: Run[];
  onClose: () => void;
  onChanged: () => void;
}

export function SquadDialog({ athletes, prs, runs, onClose, onChanged }: Props) {
  const [name, setName] = useState('');
  const [height, setHeight] = useState('');
  const [group, setGroup] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<Athlete | null>(null);
  const [status, setStatus] = useState<StorageStatus | null>(null);
  const hasDemo = athletes.some((a) => a.isDemo);

  useEffect(() => {
    void storageStatus().then(setStatus);
  }, []);

  const add = async () => {
    if (!name.trim()) return;
    const h = Number(height);
    await putAthlete(newAthlete(name, h >= 1 && h <= 2.3 ? h : undefined, group.trim() || undefined));
    setName('');
    setHeight('');
    onChanged();
  };

  return (
    <Modal title="Squad" onClose={onClose} wide>
      <div className="mb-4 rounded-md border border-line p-3">
        <div className="micro mb-2">Add athlete</div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_110px_120px_auto]">
          <input aria-label="Athlete name" placeholder="Name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void add()} />
          <input aria-label="Height in metres" placeholder="Height (m)" type="number" step="0.01" min="1" max="2.3" className={`${inputCls} num`} value={height} onChange={(e) => setHeight(e.target.value)} />
          <input aria-label="Group" placeholder="Group" className={inputCls} value={group} onChange={(e) => setGroup(e.target.value)} />
          <Button variant="primary" onClick={() => void add()} disabled={!name.trim()} data-testid="add-athlete">
            <UserPlus size={16} /> Add
          </Button>
        </div>
        <p className="mt-2 text-xs text-muted">Height scales the ghost. If you leave it blank, 1.75 m is used and flagged until you set it.</p>
      </div>

      {athletes.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">No athletes yet. Add your squad above, or load the demo.</p>
      ) : (
        <ul className="divide-y divide-line">
          {athletes.map((a) => {
            const myPrs = prs.filter((p) => p.athleteId === a.id);
            return (
              <li key={a.id} className="flex flex-wrap items-center gap-3 py-2">
                <div className="min-w-0 flex-[1_1_10rem]">
                  <div className="text-sm font-medium">
                    {a.name} {a.isDemo && <span className="micro ml-1">demo</span>}
                  </div>
                  <div className="text-xs text-muted">
                    {a.group ?? 'No group'} · {runs.filter((r) => r.athleteId === a.id).length} runs
                  </div>
                  <div className="num mt-0.5 flex flex-wrap gap-2 text-[11px]">
                    {myPrs.map((p) => {
                      const run = runs.find((r) => r.id === p.runId);
                      return run ? (
                        <span key={p.key} className="rounded border border-line px-1.5 py-0.5">
                          {eventLabel(p.event)} · PR {formatTimeWithUncertainty(run.totalTimeS, run.uncertaintyS).value}
                        </span>
                      ) : null;
                    })}
                  </div>
                </div>
                <div className="ml-auto flex shrink-0 items-center gap-2">
                <label className="flex items-center gap-1 text-xs">
                  <span className={a.heightSet ? 'text-muted' : 'text-ghost2'}>{a.heightSet ? 'Height' : 'Height not set'}</span>
                  <input
                    aria-label={`Height of ${a.name} in metres`}
                    type="number"
                    step="0.01"
                    min="1"
                    max="2.3"
                    defaultValue={a.heightM}
                    className={`num h-10 w-20 rounded border bg-bg px-2 ${a.heightSet ? 'border-line' : 'border-ghost2'}`}
                    onBlur={async (e) => {
                      const h = Number(e.target.value);
                      if (h >= 1 && h <= 2.3 && (h !== a.heightM || !a.heightSet)) {
                        await putAthlete({ ...a, heightM: h, heightSet: true });
                        onChanged();
                      }
                    }}
                  />
                </label>
                <Button variant="danger" aria-label={`Delete ${a.name} and all their data`} onClick={() => setConfirmDelete(a)}>
                  <Trash2 size={15} />
                </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-muted">
        <div>
          Stored only on this device.{' '}
          {status && (
            <>
              {status.persisted ? 'Persistent storage granted.' : 'Storage may be cleared by the browser.'}
              {status.usageBytes !== null && ` Using ${(status.usageBytes / 1e6).toFixed(1)} MB.`}
            </>
          )}
          {status && !status.persisted && (
            <Button variant="ghost" className="ml-1 !min-h-8 text-xs underline" onClick={async () => {
              await requestPersistence();
              setStatus(await storageStatus());
            }}>
              Request persistence
            </Button>
          )}
        </div>
        {hasDemo && (
          <Button onClick={async () => {
            await removeDemoData();
            onChanged();
          }} data-testid="remove-demo">
            Remove demo data
          </Button>
        )}
      </div>

      {confirmDelete && (
        <Modal title="Delete athlete" onClose={() => setConfirmDelete(null)}>
          <p className="mb-3 flex gap-2 text-sm">
            <AlertTriangle className="shrink-0 text-behind" size={18} />
            Delete <strong>{confirmDelete.name}</strong> and all their data: {runs.filter((r) => r.athleteId === confirmDelete.id).length} runs and {prs.filter((p) => p.athleteId === confirmDelete.id).length} PRs. They are also unassigned from any clip drafts. This cannot be undone.
          </p>
          <Field label="">
            <div className="flex justify-end gap-2">
              <Button onClick={() => setConfirmDelete(null)}>Cancel</Button>
              <Button variant="danger" data-testid="confirm-delete" onClick={async () => {
                await deleteAthleteCascade(confirmDelete.id);
                setConfirmDelete(null);
                onChanged();
              }}>
                Delete permanently
              </Button>
            </div>
          </Field>
        </Modal>
      )}
    </Modal>
  );
}
