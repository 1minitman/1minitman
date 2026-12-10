import { useSyncExternalStore } from 'react';

/**
 * Whether this tab's admin stream is connected (admin spec §1.6). The session watch owns the
 * one `EventSource` per tab and reports here; the top bar's "Live" status reads it. While it
 * is down the console polls, and the status says live updates are paused.
 */
let connected = false;
const listeners = new Set<() => void>();

export const setStreamConnected = (value: boolean) => {
  if (value === connected) return;
  connected = value;
  for (const listener of listeners) listener();
};

export const streamConnected = () => connected;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useStreamConnected = () => useSyncExternalStore(subscribe, streamConnected);
