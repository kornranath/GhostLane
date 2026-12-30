import { useState } from 'react';
import { Download } from 'lucide-react';
import { Button, Field, Modal, inputCls } from './ui';

export function ReportDialog({ onSave, onClose }: { onSave: (note: string, officialTime: string) => void; onClose: () => void }) {
  const [note, setNote] = useState('');
  const [official, setOfficial] = useState('');
  const [saved, setSaved] = useState(false);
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
          Saved to your downloads. Give that file, and the video if you can, to whoever works on the app.
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Close</Button>
        <Button
          variant="primary"
          data-testid="save-report"
          onClick={() => {
            onSave(note.trim(), official.trim());
            setSaved(true);
          }}
        >
          <Download size={16} /> Save report
        </Button>
      </div>
    </Modal>
  );
}
