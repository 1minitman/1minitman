import type { Environment } from '@1minitman/contracts';

// The web app's refresh-token cookie (MOD-03-API-09; rule 28, TRX-020, 1MM-ADR-0007 (4)):
// HttpOnly, Secure, SameSite=Strict, host-only on the API host. The `__Host-` prefix makes the
// browser enforce Secure, Path=/ and no Domain, so no other host of the zone can set or read it.
// It mirrors the admin session cookie and shares nothing with it: its own name and its own reader.
// On `local` the web app runs on plain http://localhost, where a Secure cookie is not kept by
// every browser: the cookie drops the prefix and Secure there, and nowhere else.

export const REFRESH_COOKIE_NAME = '__Host-mm_refresh';
export const LOCAL_REFRESH_COOKIE_NAME = 'mm_refresh';

export const refreshCookieName = (appEnv: Environment): string =>
  appEnv === 'local' ? LOCAL_REFRESH_COOKIE_NAME : REFRESH_COOKIE_NAME;

const attributes = (appEnv: Environment, maxAgeSeconds: number): string[] => [
  'Path=/',
  'HttpOnly',
  'SameSite=Strict',
  ...(appEnv === 'local' ? [] : ['Secure']),
  `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
];

/** `Set-Cookie` value that stores the refresh token until it expires. */
export const refreshCookie = (
  appEnv: Environment,
  token: string,
  expiresAt: Date,
  now: Date = new Date(),
): string =>
  [
    `${refreshCookieName(appEnv)}=${token}`,
    ...attributes(appEnv, (expiresAt.getTime() - now.getTime()) / 1000),
  ].join('; ');

/** `Set-Cookie` value that removes it (sign-out, or a refresh the server refused). */
export const clearedRefreshCookie = (appEnv: Environment): string =>
  [`${refreshCookieName(appEnv)}=`, ...attributes(appEnv, 0)].join('; ');

/** The refresh token from a `Cookie` header, or undefined. Only this cookie is read. */
export const readRefreshCookie = (
  appEnv: Environment,
  cookieHeader: string | null | undefined,
): string | undefined => {
  if (!cookieHeader) return undefined;
  const name = refreshCookieName(appEnv);
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || undefined;
  }
  return undefined;
};
