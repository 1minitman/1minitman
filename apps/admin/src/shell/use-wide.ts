import { useSyncExternalStore } from 'react';

// Whether the console is at least 1024 px wide: below it, Member 360 is read-only except
// "Revoke sessions", and the sanction dialogs need the room (MOD-05 plan §5).

const QUERY = '(min-width: 1024px)';

const subscribe = (notify: () => void) => {
  const media = window.matchMedia(QUERY);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
};

export const useWide = () =>
  useSyncExternalStore(
    subscribe,
    () => window.matchMedia(QUERY).matches,
    () => true,
  );
