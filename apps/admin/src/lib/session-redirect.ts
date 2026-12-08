/**
 * Where an API answer sends the admin (MOD-01-API-01, -03, -05; admin spec A02):
 * - 401 `unauthenticated`, or `session_expired` after idle time: sign-in, and back afterwards;
 * - 401 `session_expired` with cause `expired` or `revoked`: the signed-out page, with why;
 * - 403 `suspended`: the signed-out page ("Your access changed");
 * - 403 `password_change_required`: the password screen;
 * - 403 `mfa_enrolment_required`: the second-factor screen.
 */
export const SIGN_IN_PATH = '/sign-in';
export const SIGNED_OUT_PATH = '/signed-out';
export const PASSWORD_CHANGE_PATH = '/enrol/password';
export const FACTOR_ENROLMENT_PATH = '/enrol/mfa';

/** The reasons the signed-out page words (admin spec A02, `/signed-out?reason=`). */
export const SIGNED_OUT_REASONS = [
  'signed-out',
  'session-ended',
  'access-changed',
  'signed-out-elsewhere',
] as const;
export type SignedOutReason = (typeof SIGNED_OUT_REASONS)[number];

// A02's pages before sign-in: an answer received there never redirects again.
const PRE_AUTH = ['/sign-in', '/invite', '/enrol', '/signed-out'];
export const isPreAuth = (path: string) =>
  PRE_AUTH.some((root) => path === root || path.startsWith(`${root}/`));

/**
 * The component gallery holds sample data only and calls no API, so it opens without a
 * session (it is also what the browser tests wait for before they start).
 */
export const needsSession = (path: string) =>
  !isPreAuth(path) && path !== '/_design' && !path.startsWith('/_design/');

export interface SessionRedirect {
  to: string;
  /** Where the admin was, so sign-in can bring them back. Read with `safeReturnPath`. */
  next?: string;
  /** Why the session ended, for the signed-out page. */
  reason?: SignedOutReason;
}

/**
 * A return path is used only when it is a path on this console: one leading slash, no host.
 * Whitespace and control characters are refused, because browsers drop them from a URL and
 * "/\t/host" would then read as another host.
 */
export const safeReturnPath = (value: string | undefined): string | undefined =>
  value !== undefined &&
  /^\/(?![/\\])/.test(value) &&
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  !/[\s\u0000-\u001f\u007f]/.test(value) &&
  !isPreAuth(value.split(/[?#]/)[0] ?? '')
    ? value
    : undefined;

export const sessionRedirect = (
  status: number,
  reason: string | undefined,
  /** The current path with its query string. */
  current: string,
  /** The finer cause the API gives within `session_expired`. */
  cause?: string,
): SessionRedirect | undefined => {
  if (isPreAuth(current.split(/[?#]/)[0] ?? '')) return undefined;
  if (status === 401 && reason === 'session_expired' && cause === 'expired') {
    return { to: SIGNED_OUT_PATH, reason: 'session-ended' };
  }
  if (status === 401 && reason === 'session_expired' && cause === 'revoked') {
    return { to: SIGNED_OUT_PATH, reason: 'signed-out-elsewhere' };
  }
  if (status === 401 && (reason === 'unauthenticated' || reason === 'session_expired')) {
    const next = safeReturnPath(current);
    return next && next !== '/' ? { to: SIGN_IN_PATH, next } : { to: SIGN_IN_PATH };
  }
  if (status === 403 && reason === 'suspended') {
    return { to: SIGNED_OUT_PATH, reason: 'access-changed' };
  }
  if (status === 403 && reason === 'password_change_required') return { to: PASSWORD_CHANGE_PATH };
  if (status === 403 && reason === 'mfa_enrolment_required') return { to: FACTOR_ENROLMENT_PATH };
  return undefined;
};
