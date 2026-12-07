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

/** The session token from a `Cookie` header, or undefined. Only this cookie is read. */
export const readSessionToken = (
  appEnv: Environment,
  cookieHeader: string | null,
): string | undefined => {
  if (!cookieHeader) return undefined;
  const name = adminCookieName(appEnv);
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || undefined;
  }
  return undefined;
};
