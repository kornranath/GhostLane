import { Modal } from './ui';

export const FILMING_TIPS = [
  'Use the 1× lens (not ultra-wide), in landscape.',
  'Use the highest frame rate available: 120 or 240 fps, or at least 60.',
  'Don’t zoom during the rep.',
  'When panning, stand in one spot roughly level with the middle of the run.',
  'Make sure the start and finish lines are in shot when the athlete crosses them.',
  'On a tripod, stand far enough back to see the whole segment.',
];

export function FilmingGuide({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="How to film" onClose={onClose}>
      <ol className="space-y-2 text-sm">
        {FILMING_TIPS.map((t, i) => (
          <li key={t} className="flex gap-3">
            <span className="num flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-ghost1/15 text-xs text-ghost1">{i + 1}</span>
            <span>{t}</span>
          </li>
        ))}
      </ol>
      <p className="mt-4 text-xs text-muted">Film side-on: the runner crosses the frame. You don’t need cones: the start and finish lines are enough.</p>
    </Modal>
  );
}
