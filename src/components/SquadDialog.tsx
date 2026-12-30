import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download, Trash2, Upload, UserPlus } from 'lucide-react';
import type { Athlete, PersonalRecord, Run } from '../types';
import { eventLabel } from '../types';
import { deleteAthleteCascade, lastBackup, newAthlete, noteBackup, putAthlete, putMerged, removeDemoData, requestPersistence, storageStatus, type StorageStatus } from '../storage/db';
import { makeBackup, mergeBackup, parseBackup } from '../state/backup';
import { download } from '../state/exportRun';
import { HEIGHT_HELP, parseHeight } from '../state/height';
import { formatTimeWithUncertainty } from '../engine/timing';
import { AthletePage, Leaderboard, dayOf } from './AthletePage';
import { Button, Modal, Segmented, inputCls } from './ui';

interface Props {
  athletes: Athlete[];
  prs: PersonalRecord[];
  runs: Run[];
  /** The athlete whose page is shown, or null for the squad. */
  page: string | null;
  setPage: (id: string | null) => void;
  onClose: () => void;
  onChanged: () => void;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function SquadDialog({ athletes, prs, runs, page, setPage, onClose, onChanged }: Props) {
  const [view, setView] = useState<'roster' | 'board'>('roster');
  const [name, setName] = useState('');
  const [height, setHeight] = useState('');
  const [group, setGroup] = useState('');
  /** The height box that could not be read: 'new' or an athlete's id. */
  const [badHeight, setBadHeight] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Athlete | null>(null);
  const [status, setStatus] = useState<StorageStatus | null>(null);
  const [backedUp, setBackedUp] = useState<number | null>(null);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const hasDemo = athletes.some((a) => a.isDemo);
  const mine = athletes.some((a) => !a.isDemo);
  const shown = page ? athletes.find((a) => a.id === page) : undefined;

  useEffect(() => {
    void storageStatus().then(setStatus);
    void lastBackup().then(setBackedUp);
  }, []);

  const add = async () => {
    if (!name.trim()) return;
    const h = parseHeight(height);
    if (h === null) return setBadHeight('new');
    await putAthlete(newAthlete(name, h, group.trim() || undefined));
    setName('');
    setHeight('');
    onChanged();
  };

  const save = async (athlete?: Athlete) => {
    const b = makeBackup({ athletes, runs, prs }, athlete?.id);
    if (!b.athletes.length) return setMessage({ text: 'Demo athletes are not exported.', bad: true });
    download(new Blob([JSON.stringify(b)], { type: 'application/json' }), `ghostlane-${athlete ? athlete.name.replace(/[^\p{L}\p{N}]+/gu, '-') : 'squad'}-${new Date().toISOString().slice(0, 10)}.json`);
    if (!athlete) {
      await noteBackup();
      setBackedUp(Date.now());
    }
    setMessage({ text: `Saved to your downloads: ${plural(b.athletes.length, 'athlete')}, ${plural(b.runs.length, 'run')}.` });
  };

  const load = async (f: File) => {
    try {
      const m = mergeBackup({ athletes, runs, prs }, parseBackup(await f.text()));
      await putMerged(m.write);
      onChanged();
      const { added } = m;
      setMessage({
        text:
          added.athletes + added.runs + added.prs + m.updated === 0
            ? 'Everything in this backup is here already.'
            : `Added ${plural(added.athletes, 'athlete')}, ${plural(added.runs, 'run')} and ${plural(added.prs, 'PR')}${m.updated ? `, updated ${plural(m.updated, 'record')}` : ''}. Nothing was deleted.${m.skipped ? ` ${plural(m.skipped, 'record')} without an athlete skipped.` : ''}`,
      });
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : 'The backup could not be read.', bad: true });
    }
  };

  const note = message && (
    <p role="status" className={`mb-4 rounded-md border p-3 text-sm ${message.bad ? 'border-behind/40 bg-behind/10 text-behind' : 'border-ahead/40 bg-ahead/10'}`} data-testid="squad-message">
      {message.text}
    </p>
  );

  if (shown) {
    return (
      <Modal title="Squad" onClose={onClose} wide>
        {note}
        <AthletePage key={shown.id} athlete={shown} runs={runs.filter((r) => r.athleteId === shown.id)} prs={prs.filter((p) => p.athleteId === shown.id)} onBack={() => setPage(null)} onExport={() => void save(shown)} onChanged={onChanged} />
      </Modal>
    );
  }

  return (
    <Modal title="Squad" onClose={onClose} wide>
      {note}
      <div className="mb-4 max-w-xs">
        <Segmented<'roster' | 'board'>
          ariaLabel="Squad view"
          value={view}
          onChange={setView}
          options={[
            { value: 'roster', label: 'Athletes' },
            { value: 'board', label: 'Leaderboard' },
          ]}
        />
      </div>
      {view === 'board' ? (
        <Leaderboard athletes={athletes} runs={runs} onAthlete={setPage} />
      ) : (
        <>
          <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_110px_120px_auto]">
            <input aria-label="Athlete name" placeholder="Name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void add()} />
            <input
              aria-label="Height in metres"
              aria-invalid={badHeight === 'new'}
              placeholder="Height, m"
              inputMode="decimal"
              className={`${inputCls} ${badHeight === 'new' ? '!border-behind' : ''}`}
              value={height}
              onChange={(e) => {
                setHeight(e.target.value);
                setBadHeight(null);
              }}
              onKeyDown={(e) => e.key === 'Enter' && void add()}
            />
            <input aria-label="Group" placeholder="Group" className={inputCls} value={group} onChange={(e) => setGroup(e.target.value)} />
            <Button variant="primary" onClick={() => void add()} disabled={!name.trim()} data-testid="add-athlete">
              <UserPlus size={16} /> Add
            </Button>
            {badHeight === 'new' ? (
              <p role="alert" className="text-xs text-behind sm:col-span-4">
                Not added yet. {HEIGHT_HELP}
              </p>
            ) : (
              <p className="text-xs text-muted sm:col-span-4">Height scales the ghost. If you leave it blank, 1.75 m is used and flagged until you set it.</p>
            )}
          </div>

          {athletes.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted">No athletes yet. Add your squad above, or load the demo.</p>
          ) : (
            <ul className="divide-y divide-line border-y border-line">
              {athletes.map((a) => {
                const myPrs = prs.filter((p) => p.athleteId === a.id);
                return (
                  <li key={a.id} className="flex flex-wrap items-center gap-3 py-2">
                    <button className="min-h-11 min-w-0 flex-[1_1_10rem] rounded px-1 text-left hover:bg-tint" onClick={() => setPage(a.id)}>
                      <span className="block text-sm font-medium">
                        {a.name} {a.isDemo && <span className="ml-1 text-xs font-normal text-muted">demo</span>}
                      </span>
                      <span className="block text-xs text-muted">
                        {a.group ?? 'No group'} · {plural(runs.filter((r) => r.athleteId === a.id).length, 'run')}
                      </span>
                      <span className="num mt-0.5 flex flex-wrap gap-x-3 text-[11px]">
                        {myPrs.map((p) => {
                          const run = runs.find((r) => r.id === p.runId);
                          return run ? (
                            <span key={p.key}>
                              {eventLabel(p.event)} · PR {formatTimeWithUncertainty(run.totalTimeS, run.uncertaintyS).value}
                            </span>
                          ) : null;
                        })}
                      </span>
                    </button>
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                      <label className="flex items-center gap-2 text-xs">
                        <span className={a.heightSet ? 'text-muted' : 'text-ghost2'}>{a.heightSet ? 'Height' : 'Height not set'}</span>
                        <input
                          aria-label={`Height of ${a.name} in metres`}
                          aria-invalid={badHeight === a.id}
                          inputMode="decimal"
                          defaultValue={a.heightM}
                          className={`num h-11 w-20 rounded-md border bg-bg px-2 ${badHeight === a.id ? 'border-behind' : a.heightSet ? 'border-line' : 'border-ghost2'}`}
                          onBlur={async (e) => {
                            const h = parseHeight(e.target.value);
                            if (h === null) return setBadHeight(a.id);
                            setBadHeight((id) => (id === a.id ? null : id));
                            // A blank box changes nothing: show the height that is saved.
                            e.target.value = String(h ?? a.heightM);
                            if (h !== undefined && (h !== a.heightM || !a.heightSet)) {
                              await putAthlete({ ...a, heightM: h, heightSet: true });
                              onChanged();
                            }
                          }}
                        />
                      </label>
                      <Button variant="ghost" className="text-muted hover:text-behind" aria-label={`Delete ${a.name} and all their data`} onClick={() => setConfirmDelete(a)}>
                        <Trash2 size={15} />
                      </Button>
                    </div>
                    {badHeight === a.id && (
                      <p role="alert" className="w-full text-right text-xs text-behind">
                        Not saved. {HEIGHT_HELP}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <div className="mt-5">
            <h3 className="head mb-1 text-xl">Backup</h3>
            <p className="mb-3 text-xs text-muted">
              Everything is stored only on this device. A backup file also moves your squad to another phone or laptop; importing adds to what is there and deletes nothing. Videos are not included.{' '}
              {mine && <span className={backedUp === null || Date.now() - backedUp > 14 * 864e5 ? 'text-ghost2' : ''}>{backedUp === null ? 'Not backed up yet.' : `Last backup ${dayOf(backedUp)}.`}</span>}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button className="text-xs" disabled={!mine} onClick={() => void save()} data-testid="export-squad">
                <Download size={15} /> Save a backup
              </Button>
              <Button className="text-xs" onClick={() => file.current?.click()}>
                <Upload size={15} /> Import a backup
              </Button>
              <input
                ref={file}
                type="file"
                accept="application/json,.json"
                className="hidden"
                data-testid="import-squad"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void load(f);
                }}
              />
              {hasDemo && (
                <Button
                  className="text-xs"
                  onClick={async () => {
                    await removeDemoData();
                    onChanged();
                  }}
                  data-testid="remove-demo"
                >
                  Remove demo data
                </Button>
              )}
            </div>
            {status && (
              <p className="mt-3 text-xs text-muted">
                {status.persisted ? 'The browser keeps this data for good.' : 'The browser may clear this data when space runs low.'}
                {status.usageBytes !== null && ` Using ${(status.usageBytes / 1e6).toFixed(1)} MB.`}
                {!status.persisted && (
                  <button
                    className="ml-1 min-h-11 text-ink underline underline-offset-2"
                    onClick={async () => {
                      await requestPersistence();
                      setStatus(await storageStatus());
                    }}
                  >
                    Ask it to keep it
                  </button>
                )}
              </p>
            )}
          </div>
        </>
      )}

      {confirmDelete && (
        <Modal title="Delete athlete" onClose={() => setConfirmDelete(null)}>
          <div className="mb-4 flex gap-2 text-sm">
            <AlertTriangle className="shrink-0 text-behind" size={18} />
            <p>
              Delete <strong>{confirmDelete.name}</strong> and all their data: {plural(runs.filter((r) => r.athleteId === confirmDelete.id).length, 'run')} and {plural(prs.filter((p) => p.athleteId === confirmDelete.id).length, 'PR')}. They are also unassigned from any clip drafts. This cannot be undone.
            </p>
          </div>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmDelete(null)}>Cancel</Button>
            <Button
              variant="danger"
              data-testid="confirm-delete"
              onClick={async () => {
                await deleteAthleteCascade(confirmDelete.id);
                setConfirmDelete(null);
                onChanged();
              }}
            >
              Delete permanently
            </Button>
          </div>
        </Modal>
      )}
    </Modal>
  );
}
