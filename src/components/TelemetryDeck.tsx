// The strip under the video on large screens: speed and gap, running along with the picture (brief §8.2).

import { useEffect, useState, type ComponentProps } from 'react';
import { SpeedChart } from './SpeedChart';

/** Keep in step with .deck in index.css. */
const DECK_QUERY = '(min-width: 1024px) and (min-height: 780px)';

/** Is there room for the strip? Elsewhere the chart is in the results. */
export function useDeck(): boolean {
  const [fits, setFits] = useState(() => matchMedia(DECK_QUERY).matches);
  useEffect(() => {
    const m = matchMedia(DECK_QUERY);
    const f = () => setFits(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, []);
  return fits;
}

export function TelemetryDeck(props: Omit<ComponentProps<typeof SpeedChart>, 'wide' | 'live'>) {
  return (
    <div className="deck shrink-0 border-t border-line bg-panel" data-testid="telemetry-deck">
      <SpeedChart {...props} wide live />
    </div>
  );
}
