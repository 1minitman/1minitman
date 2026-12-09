import type { Environment } from '@1minitman/contracts';

// The admin session cookie (TRX-009, [TR §7.1], [ADM §1.1]): HttpOnly, Secure, SameSite=Strict,
// host-only on the console's origin. The `__Host-` prefix makes the browser enforce Secure,
// Path=/ and no Domain, so no other host of the zone can set or read it. On `local` the console
// runs on plain http://localhost, where a Secure cookie is not kept by every browser: the cookie
// drops the prefix and Secure there, and nowhere else.

export const ADMIN_COOKIE_NAME = '__Host-mm_admin';
export const LOCAL_ADMIN_COOKIE_NAME = 'mm_admin';

export const adminCookieName = (appEnv: Environment): string =>
  appEnv === 'local' ? LOCAL_ADMIN_COOKIE_NAME : ADMIN_COOKIE_NAME;

const attributes = (appEnv: Environment, maxAgeSeconds: number): string[] => [
  'Path=/',
  'HttpOnly',
  'SameSite=Strict',
  ...(appEnv === 'local' ? [] : ['Secure']),
  `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
];

/** `Set-Cookie` value that stores `token` until `expiresAt` (the session's absolute expiry). */
export const sessionCookie = (
  appEnv: Environment,
  token: string,
  expiresAt: Date,
  now: Date = new Date(),
): string =>
  [
    `${adminCookieName(appEnv)}=${token}`,
    ...attributes(appEnv, (expiresAt.getTime() - now.getTime()) / 1000),
  ].join('; ');

/** `Set-Cookie` value that removes the cookie (sign out, revoked or expired session). */
export const clearedSessionCookie = (appEnv: Environment): string =>
  [`${adminCookieName(appEnv)}=`, ...attributes(appEnv, 0)].join('; ');

const readCookie = (name: string, cookieHeader: string | null): string | undefined => {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || undefined;
  }
  return undefined;
};

/** The session token from a `Cookie` header, or undefined. Only this cookie is read. */
export const readSessionToken = (
  appEnv: Environment,
  cookieHeader: string | null,
): string | undefined => readCookie(adminCookieName(appEnv), cookieHeader);

// The pending sign-in between the password and the second factor (MOD-01-API-04b) has its own
// cookie with the same attributes, so a pending sign-in is never mistaken for a session.
export const SIGNIN_COOKIE_NAME = '__Host-mm_admin_signin';
export const LOCAL_SIGNIN_COOKIE_NAME = 'mm_admin_signin';

export const signInCookieName = (appEnv: Environment): string =>
  appEnv === 'local' ? LOCAL_SIGNIN_COOKIE_NAME : SIGNIN_COOKIE_NAME;

export const signInCookie = (appEnv: Environment, token: string, maxAgeSeconds: number): string =>
  [`${signInCookieName(appEnv)}=${token}`, ...attributes(appEnv, maxAgeSeconds)].join('; ');

export const clearedSignInCookie = (appEnv: Environment): string =>
  [`${signInCookieName(appEnv)}=`, ...attributes(appEnv, 0)].join('; ');

export const readSignInToken = (
  appEnv: Environment,
  cookieHeader: string | null,
): string | undefined => readCookie(signInCookieName(appEnv), cookieHeader);
