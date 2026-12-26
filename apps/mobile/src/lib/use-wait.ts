import { useCallback, useEffect, useState } from 'react';
import { waitEndsAt, type AppError } from './errors';

/** The time now, once a second while `ticking`, for countdowns. */
export const useNow = (ticking = true): number => {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
};

/**
 * A wait a refusal asked for (P-1012, TRX-788): a 429's `Retry-After`, a 423 pause's or a 409
 * cooldown's `until`. `holdFor(error)` starts it when the error carries one (true then); the
 * screen keeps its submit disabled while `waiting` and may draw `secondsLeft`. The clock ticks
 * only while a wait runs.
 */
export const useRetryWait = () => {
  const [wait, setWait] = useState<{ endsAt: number; now: number } | null>(null);
  const running = wait !== null && wait.endsAt > wait.now;
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(
      () => setWait((current) => (current ? { ...current, now: Date.now() } : current)),
      1000,
    );
    return () => clearInterval(timer);
  }, [running]);
  const secondsLeft = running ? Math.ceil((wait.endsAt - wait.now) / 1000) : 0;
  const holdFor = useCallback((error: AppError): boolean => {
    const now = Date.now();
    const endsAt = waitEndsAt(error, now);
    setWait(endsAt !== null && endsAt > now ? { endsAt, now } : null);
    return endsAt !== null;
  }, []);
  const clear = useCallback(() => setWait(null), []);
  return { secondsLeft, waiting: secondsLeft > 0, holdFor, clear };
};
