import { useCallback, useLayoutEffect, useState } from 'react';

export type Theme = 'dark' | 'sun';
const KEY = 'ghostlane-theme';

/** Dark, or the light theme for outdoors. Remembered on this device. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      return localStorage.getItem(KEY) === 'sun' ? 'sun' : 'dark';
    } catch {
      return 'dark';
    }
  });
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', theme === 'sun' ? '#F4F6FA' : '#080A0F');
  }, [theme]);
  const toggle = useCallback(
    () =>
      setTheme((t) => {
        const next = t === 'sun' ? 'dark' : 'sun';
        try {
          localStorage.setItem(KEY, next);
        } catch {
          // Private windows may refuse: the choice then lasts until the page is closed.
        }
        return next;
      }),
    [],
  );
  return [theme, toggle];
}
