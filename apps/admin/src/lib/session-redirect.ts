/**
 * Where an API answer sends the admin (MOD-01-API-01, MOD-01-API-03): a 401 `unauthenticated`
 * or `session_expired` to sign-in, a 403 `password_change_required` to the password screen.
 * The routes are admin spec A02; their screens arrive with MOD-01-ADM-01.
 */
export const SIGN_IN_PATH = '/sign-in';
export const PASSWORD_CHANGE_PATH = '/enrol/password';

// A02's pages before sign-in: an answer received there never redirects again.
const PRE_AUTH = ['/sign-in', '/invite/', '/enrol/', '/signed-out'];

export const sessionRedirect = (
  status: number,
  reason: string | undefined,
  currentPath: string,
): string | undefined => {
  let target: string | undefined;
  if (status === 401 && (reason === 'unauthenticated' || reason === 'session_expired'))
    target = SIGN_IN_PATH;
  if (status === 403 && reason === 'password_change_required') target = PASSWORD_CHANGE_PATH;
  if (!target) return undefined;
  const onPreAuth = PRE_AUTH.some((path) => currentPath === path || currentPath.startsWith(path));
  return onPreAuth ? undefined : target;
};
