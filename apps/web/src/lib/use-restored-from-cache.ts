import { useEffect, useRef } from 'react';

/**
 * P-1246 (TRX-1020): runs `restored` when the browser shows this page again from its back-forward
 * cache (`pageshow` with `persisted`), as after Back from Flutterwave's hosted checkout. The page's
 * state is then as it was when the member left, so a button left busy can be made ready again.
 * A normal load (`persisted` false) runs nothing.
 */
export const useOnRestoredFromCache = (restored: () => void) => {
  const latest = useRef(restored);
  useEffect(() => {
    latest.current = restored;
  });
  useEffect(() => {
    const onShow = (event: Event) => {
      if ((event as PageTransitionEvent).persisted === true) latest.current();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);
};
