import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button, Field, Modal, inputCls } from './ui';
import { canPickFolder, forgetReportFolder } from '../storage/reportFolder';

interface Props {
  /** Resolves to the name of the folder written to, or null if the file was downloaded instead. */
  onSave: (note: string, officialTime: string) => Promise<string | null>;
  onClose: () => void;
}

export function ReportDialog({ onSave, onClose }: Props) {
  const [note, setNote] = useState('');
  const [official, setOfficial] = useState('');
  const [saved, setSaved] = useState<{ folder: string | null } | null>(null);
  return (
    <Modal title="Test report" onClose={onClose}>
      <p className="mb-3 text-sm text-muted">
        Saves this test as a file: your marks, lines and taps, the tracking and the results, with the video’s file name and your browser’s version. No video, pictures or athlete names. Nothing is sent anywhere.
      </p>
      <Field label="What went wrong?">
        <textarea aria-label="What went wrong" rows={4} className={`${inputCls} py-2`} placeholder="e.g. the ghost jumps near 30 m, or: all good" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Field label="Official time, if you know it">
        <input aria-label="Official time" className={inputCls} placeholder="e.g. 10.63" value={official} onChange={(e) => setOfficial(e.target.value)} />
      </Field>
      {saved && (
        <p role="status" className="mb-3 rounded-md border border-ahead/40 bg-ahead/10 p-2 text-sm">
          {saved.folder === null ? 'Saved to your downloads.' : `Saved to the folder “${saved.folder}”.`} Keep the video too: some problems need it.
        </p>
      )}
      {canPickFolder() && (
        <p className="mb-3 text-xs text-muted">
          The first time, choose the <span className="text-ink">training</span> folder inside your GhostLane folder. Reports then go there by themselves.{' '}
          <button className="min-h-11 text-ink underline underline-offset-2" onClick={() => void forgetReportFolder().then(() => setSaved(null))}>
            Choose a different folder next time
          </button>
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Close</Button>
        <Button
          variant="primary"
          data-testid="save-report"
          onClick={async () => {
            setSaved(null);
            setSaved({ folder: await onSave(note.trim(), official.trim()) });
          }}
        >
          <Download size={16} /> Save report
        </Button>
      </div>
    </Modal>
  );
}
