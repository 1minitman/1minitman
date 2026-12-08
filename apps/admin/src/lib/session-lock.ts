import { useSyncExternalStore } from 'react';

/**
 * Whether this tab is locked for inactivity (admin spec A03). The API answers
 * `session_expired` with cause `idle` once the idle expiry has passed; the page stays where it
 * is, covered, and the admin signs in again. Memory only: a reload starts at sign-in.
 */
let locked = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

export const lockSession = () => {
  if (locked) return;
  locked = true;
  emit();
};
export const unlockSession = () => {
  if (!locked) return;
  locked = false;
  emit();
};
export const isSessionLocked = () => locked;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const useSessionLocked = () => useSyncExternalStore(subscribe, isSessionLocked);
