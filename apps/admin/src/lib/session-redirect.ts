/**
 * Where an API answer sends the admin (MOD-01-API-01, MOD-01-API-03): a 401 `unauthenticated`
 * or `session_expired` to sign-in, a 403 `password_change_required` to the password screen.
 * The routes are admin spec A02; their screens arrive with MOD-01-ADM-01.
 */
export const SIGN_IN_PATH = '/sign-in';
export const PASSWORD_CHANGE_PATH = '/enrol/password';

// A02's pages before sign-in: an answer received there never redirects again.
const PRE_AUTH = ['/sign-in', '/invite', '/enrol', '/signed-out'];
const isPreAuth = (path: string) =>
  PRE_AUTH.some((root) => path === root || path.startsWith(`${root}/`));

export interface SessionRedirect {
  to: string;
  /** Where the admin was, so sign-in can bring them back. Read with `safeReturnPath`. */
  next?: string;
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
): SessionRedirect | undefined => {
  if (isPreAuth(current.split(/[?#]/)[0] ?? '')) return undefined;
  if (status === 401 && (reason === 'unauthenticated' || reason === 'session_expired')) {
    const next = safeReturnPath(current);
    return next && next !== '/' ? { to: SIGN_IN_PATH, next } : { to: SIGN_IN_PATH };
  }
  if (status === 403 && reason === 'password_change_required') return { to: PASSWORD_CHANGE_PATH };
  return undefined;
};
