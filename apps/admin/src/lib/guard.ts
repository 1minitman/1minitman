import type { QueryClient } from '@tanstack/react-query';
import { redirect } from '@tanstack/react-router';
import { withoutSessionRedirect } from './api';
import { ApiError } from './problem';
import { meQuery, pendingSetupPath } from './session';
import { SIGN_IN_PATH, sessionRedirect, type SignedOutReason } from './session-redirect';

const go = (target: { to: string; next?: string; reason?: SignedOutReason }) =>
  redirect({
    to: target.to,
    search: {
      ...(target.next ? { next: target.next } : {}),
      ...(target.reason ? { reason: target.reason } : {}),
    },
  });

/**
 * The guard of every signed-in page (admin spec A02): the session is read once from
 * `GET /me`; no session goes to sign-in and comes back afterwards; a session with setup
 * left goes to that step. Any other failure is thrown, and the shell shows it with Retry.
 */
export const requireSignedIn = async (queryClient: QueryClient, current: string) => {
  let me;
  try {
    me = await withoutSessionRedirect(() => queryClient.ensureQueryData(meQuery));
  } catch (error) {
    const target =
      error instanceof ApiError
        ? sessionRedirect(error.problem.status, error.problem.reason, current, error.problem.cause)
        : undefined;
    if (target) throw go(target);
    throw error;
  }
  const setup = pendingSetupPath(me);
  if (setup) throw go({ to: setup });
  return me;
};

/**
 * The guard of the setup pages (`/enrol/…`): they need a session of any kind. Without one
 * the admin goes to sign-in.
 */
export const requireSession = async (queryClient: QueryClient) => {
  try {
    return await withoutSessionRedirect(() => queryClient.ensureQueryData(meQuery));
  } catch (error) {
    if (error instanceof ApiError && error.problem.status === 401) throw go({ to: SIGN_IN_PATH });
    throw error;
  }
};
