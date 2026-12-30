// The event last chosen, offered for the next clip: a coach films the same distance rep after rep.

import type { EventKey } from '../types';

const KEY = 'ghostlane.event';

export function rememberEvent(event: EventKey): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(event));
  } catch {
    // Private windows may refuse: the default is offered then.
  }
}

/** Whether a distance has ever been chosen here: if not, a new clip asks for it. */
export function eventRemembered(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
}

export function lastEvent(): EventKey {
  try {
    const e = JSON.parse(localStorage.getItem(KEY) ?? 'null') as EventKey | null;
    if (e && e.distanceM > 0 && (e.startType === 'blocks' || e.startType === 'standing' || e.startType === 'flying')) return e;
  } catch {
    // Unreadable: the default.
  }
  return { distanceM: 60, startType: 'blocks' };
}
