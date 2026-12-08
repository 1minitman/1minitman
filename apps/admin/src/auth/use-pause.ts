import { useEffect, useState } from 'react';

/**
 * A sign-in pause (`locked` with `until`): held until the time the API gave, then lifted by
 * itself, so the form comes back without a reload.
 */
export const usePause = () => {
  const [until, setUntil] = useState<string>();
  useEffect(() => {
    if (!until) return;
    const wait = Math.max(0, new Date(until).getTime() - Date.now());
    const timer = window.setTimeout(() => setUntil(undefined), wait);
    return () => window.clearTimeout(timer);
  }, [until]);
  return [until, setUntil] as const;
};
