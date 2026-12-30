import { Modal } from './ui';

const FILMING_TIPS = [
  'Use the 1× lens (not ultra-wide), in landscape.',
  'Use the highest frame rate available: 120 or 240 fps, or at least 60.',
  'Don’t zoom during the rep.',
  'When panning, stand in one spot roughly level with the middle of the run.',
  'Make sure the start and finish lines are in shot when the athlete crosses them.',
  'On a tripod, stand far enough back to see the whole segment.',
];

const KEYS: [string, string][] = [
  ['Space', 'Play or pause'],
  ['← →', 'One frame back or forward'],
  ['Shift ← →', 'Ten frames'],
  ['S', 'Mark the start'],
  ['F', 'Mark the finish'],
  ['A', 'Runner crosses the extra mark'],
  ['K', 'Foot down here (step length and rate)'],
  ['G', 'Ghosts on or off'],
  ['Esc', 'Stop placing or editing'],
  ['?', 'This help'],
];

export function HelpDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="How to film" onClose={onClose}>
      <ol className="space-y-2 text-sm">
        {FILMING_TIPS.map((t, i) => (
          <li key={t} className="flex gap-3">
            <span className="head w-5 shrink-0 text-xl text-ghost1">{i + 1}</span>
            <span>{t}</span>
          </li>
        ))}
      </ol>
      <p className="mt-4 text-xs text-muted">Film side-on: the runner crosses the frame. You don’t need cones: the start and finish lines are enough.</p>
      <div className="mt-6 border-t border-line pt-4 pointer-coarse:hidden">
        <h3 className="head mb-3 text-xl">Keyboard</h3>
        <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 text-sm">
          {KEYS.map(([k, what]) => (
            <div key={k} className="contents">
              <dt className="num justify-self-start rounded border border-line bg-panel2 px-2 py-0.5 text-xs">{k}</dt>
              <dd className="text-muted">{what}</dd>
            </div>
          ))}
        </dl>
      </div>
    </Modal>
  );
}
