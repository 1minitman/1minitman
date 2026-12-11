import { useSyncExternalStore } from 'react';

const subscribe = (listener: () => void) => {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
};

/** False while the browser reports no network (plan §6 state "offline"). */
export const useOnline = () => useSyncExternalStore(subscribe, () => navigator.onLine);
