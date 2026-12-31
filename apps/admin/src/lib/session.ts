import type { AdminMe, AdminSignInChallenge } from '@1minitman/contracts';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { api } from './api';
import { setConsoleZone } from './console-zone';
import { call } from './problem';
import { unlockSession } from './session-lock';
import { FACTOR_ENROLMENT_PATH, PASSWORD_CHANGE_PATH } from './session-redirect';

/**
 * The signed-in admin (`GET /admin/v1/me`): who they are, what is left to set up, their own
 * factors and the console's limits. One query, shared by the route guard and the A02 screens.
 */
export const meQuery = queryOptions({
  queryKey: ['me'],
  queryFn: async () => {
    const me = await call<AdminMe>(api.GET('/admin/v1/me'));
    // P-1349: every console date follows the admin's display zone from here on.
    setConsoleZone(me.settings.display_timezone);
    return me;
  },
  staleTime: 30_000,
  retry: false,
});

/**
 * Where a session that is not finished must go before anything else (rules 15, 16 and 49):
 * a password still to set or change, then a second factor still to add. Undefined when the
 * admin may use the console.
 */
export const pendingSetupPath = (me: AdminMe): string | undefined => {
  if (!me.enrolment.password_set || me.admin.password_change_required) return PASSWORD_CHANGE_PATH;
  if (me.enrolment.must_add_factor) return FACTOR_ENROLMENT_PATH;
  return undefined;
};

/**
 * Between the two sign-in steps: the e-mail typed and the factors the API offered. Kept in
 * memory only, never in storage, so a reload of the second step starts sign-in again.
 */
export interface PendingSignIn {
  email: string;
  challenge: AdminSignInChallenge;
  /** Where to go after sign-in, already checked by `safeReturnPath`. */
  next: string | undefined;
}
let pending: PendingSignIn | undefined;
export const setPendingSignIn = (value: PendingSignIn | undefined) => {
  pending = value;
};
export const pendingSignIn = () => pending;

/**
 * Recovery codes just made, on their way to the page that shows them once. Memory only:
 * a reload drops them, and the admin makes a new set on "Your security".
 */
let freshCodes: string[] | undefined;
export const setFreshRecoveryCodes = (codes: string[] | undefined) => {
  freshCodes = codes;
};
export const freshRecoveryCodes = () => freshCodes;

/**
 * Drops every cached answer of `/admin/v1`, not only `GET /me`: lists such as everyone's
 * sessions were given to one admin after a fresh check, and whoever uses this tab next must
 * not be shown them. Only the public `/health` and `/ready` reports stay.
 */
export const forgetSessionData = (queryClient: QueryClient) => {
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'system' });
};

/** After a sign-in, a sign-out or a change of factors: nothing cached about the last session. */
export const forgetSession = (queryClient: QueryClient) => {
  unlockSession();
  pending = undefined;
  // Codes made for one session are never shown to the next one in this tab.
  freshCodes = undefined;
  forgetSessionData(queryClient);
};

/**
 * True from the moment the admin presses "Sign out" in this tab. The API announces the end of
 * the session to this tab's stream as well; that must not read as "signed out elsewhere".
 */
let signingOut = false;
export const isSigningOut = () => signingOut;
/** The signed-in pages are open again (a new session, or the old one after all). */
export const sessionBegan = () => {
  signingOut = false;
};

/** Ends this session on the API. The caller then goes to the signed-out page. */
export const signOut = async (queryClient: QueryClient) => {
  signingOut = true;
  try {
    await call(api.POST('/admin/v1/auth/sign-out'));
  } finally {
    // Signed out here even when the answer was lost: the cookie is the API's to clear, and a
    // session that is already gone answers 401.
    forgetSession(queryClient);
  }
};
