import { useEffect, useState } from 'react';
import type { ApiProblem } from '../lib/problem';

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

/**
 * P-1021 (C6): when a `rate_limited` (429) refusal's pause ends: after its `retry_after_seconds`
 * (one second if the API gave none), so the form waits as it does for `locked`.
 */
export const rateLimitEnd = (problem: Pick<ApiProblem, 'retryAfterSeconds'>, now = Date.now()) =>
  new Date(now + (problem.retryAfterSeconds ?? 1) * 1000).toISOString();
