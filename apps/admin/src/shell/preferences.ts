import { useCallback, useSyncExternalStore } from 'react';

// Per-browser preference (admin spec A04: not audited, never sent to the API).
const KEY = 'mm-single-key-shortcuts';
const listeners = new Set<() => void>();

/** Single-key shortcuts are on unless this browser turned them off. */
export const readSingleKeyShortcuts = (): boolean => {
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
};

let current = readSingleKeyShortcuts();

export const setSingleKeyShortcuts = (enabled: boolean) => {
  current = enabled;
  try {
    if (enabled) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, 'off');
  } catch {
    // Storage is blocked: the choice lasts for this visit.
  }
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useSingleKeyShortcuts = () => {
  const enabled = useSyncExternalStore(subscribe, () => current);
  const setEnabled = useCallback((value: boolean) => setSingleKeyShortcuts(value), []);
  return { enabled, setEnabled };
};

/** For the shortcut listener, which reads the value outside React. */
export const singleKeyShortcutsEnabled = () => current;
