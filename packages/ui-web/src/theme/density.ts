import { useCallback, useEffect, useState } from 'react';

export type DensitySetting = 'comfortable' | 'compact';
const STORAGE_KEY = 'mm-density';

// Storage can throw (private mode, blocked cookies): fall back to Comfortable.
const read = (): DensitySetting => {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'compact' ? 'compact' : 'comfortable';
  } catch {
    return 'comfortable';
  }
};

const apply = (setting: DensitySetting) => {
  const root = document.documentElement;
  if (setting === 'compact') root.setAttribute('data-density', 'compact');
  else root.removeAttribute('data-density');
};

/** Call once before the app renders, next to `initTheme()`. */
export const initDensity = () => apply(read());

/**
 * The per-browser density choice (admin spec A01). Compact only takes effect on desktop
 * layouts: the `compact:` variant in styles.css ignores it below 1024 px.
 */
export const useDensity = () => {
  const [density, setDensityState] = useState<DensitySetting>(read);
  useEffect(() => apply(density), [density]);
  const setDensity = useCallback((next: DensitySetting) => {
    try {
      if (next === 'compact') localStorage.setItem(STORAGE_KEY, next);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Not saved; still applied for this visit.
    }
    setDensityState(next);
  }, []);
  return { density, setDensity };
};
