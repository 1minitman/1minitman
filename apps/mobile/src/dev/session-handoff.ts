// DEVELOPMENT BUILDS ONLY (P-0667, TRX-447). Nothing may import this file except the
// `__DEV__ && appInfo.env === 'local'` branch of `app/+native-intent.tsx`: Metro removes that
// branch, and with it this module, from every release bundle, and
// `scripts/check-release-bundle.mjs` proves it (DEV_SESSION_MARKER must not be in the bundle).
//
// The local member seed (`pnpm --filter @1minitman/api member:dev-seed`) prints
// `oneminitman://dev-session?rt=<refresh token>`. Opening it in a simulator ends whatever session
// the app has, keeps the new refresh token where a sign-in keeps it, and restores the session the
// way a cold start does. The token is never logged, shown or routed.

import { session } from '@/lib/auth/session';
import { SECURE_KEYS, secureStore } from '@/lib/storage/secure';

/** A string only this module contains; the release-bundle check looks for it. */
export const DEV_SESSION_MARKER = 'dev-session-handoff:P-0667';

/** `oneminitman://dev-session?…`, `/dev-session?…` or `dev-session?…`, as the router may pass it. */
const HANDOFF_PATH = /^(?:oneminitman:\/\/|\/)?dev-session(?:[?#]|$)/;

/** A refresh token is 43 base64url characters (the API's `REFRESH_TOKEN`). */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface HandoffDeps {
  /** Settles a start-up restore still in flight, so the old session cannot come back after. */
  restore: () => Promise<unknown>;
  signOut: () => Promise<void>;
  saveRefreshToken: (token: string) => Promise<void>;
}

const appDeps: HandoffDeps = {
  restore: () => session.restore(),
  signOut: () => session.signOut(),
  saveRefreshToken: (token) => secureStore.set(SECURE_KEYS.refreshToken, token),
};

/** The refresh token a hand-off link carries, or null when it carries none in the right shape. */
export const handoffToken = (path: string): string | null => {
  const query = path.split(/[?#]/, 2)[1] ?? '';
  const token = new URLSearchParams(query).get('rt');
  return token !== null && TOKEN.test(token) ? token : null;
};

/**
 * Null when `path` is not a hand-off link (the router goes on with it). Otherwise the app is
 * signed in with the link's token and the router goes to the entry route, which picks the first
 * screen from the member. A link without a well-formed token changes nothing. Either way the
 * token never reaches the router.
 */
export const takeDevSession = async (
  path: string,
  deps: HandoffDeps = appDeps,
): Promise<string | null> => {
  if (!HANDOFF_PATH.test(path)) return null;
  const token = handoffToken(path);
  if (!token) return '/';
  await deps.restore().catch(() => null);
  await deps.signOut();
  await deps.saveRefreshToken(token);
  await deps.restore();
  return '/';
};
