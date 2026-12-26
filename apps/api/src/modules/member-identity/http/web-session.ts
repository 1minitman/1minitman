import { HEADER, type Environment, type ProblemCode } from '@1minitman/contracts';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { ClientKind } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import { problemResponse } from '../../../platform/http/problem';
import {
  clearedRefreshCookie,
  readRefreshCookie,
  refreshCookie,
} from '../infrastructure/refresh-cookie';

// The web app's cookie session (MOD-03-API-09; rule 28, TRX-020, GAP-MOD03-25, TRX-145). The
// same endpoints serve both clients: `X-Client-Mode: web` keeps the refresh token in an HttpOnly
// cookie on the API host and answers the access token only. Every state-changing call that
// carries the cookie, or asks for web mode, needs `X-CSRF: 1` and an allowed `Origin`.

export interface WebSessionOptions {
  appEnv: Environment;
  /** `CORS_ALLOWED_ORIGINS`: the only origins a cookie-carrying write may come from. */
  allowedOrigins: readonly string[];
}

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const asksForWeb = (c: Context<AppEnv>) => c.req.header(HEADER.clientMode) === 'web';

/**
 * The cookie options when the caller asked for web mode; undefined in bearer mode. Web mode on a
 * server started without them answers 503 rather than hand a refresh token to page script.
 */
export const webMode = (
  c: Context<AppEnv>,
  options: WebSessionOptions | undefined,
): WebSessionOptions | undefined => {
  if (!asksForWeb(c)) return undefined;
  if (!options) throw new ProblemError('dependency_unavailable');
  return options;
};

/**
 * The client a new session records (P-0517, TRX-303): `web` for a request in web mode, else
 * `app`. Read only where a session starts; a refresh keeps the session's own kind.
 */
export const clientKindOf = (web: WebSessionOptions | undefined): ClientKind =>
  web ? 'web' : 'app';

/** The refresh token from the cookie, read in web mode only. */
export const presentedCookie = (c: Context<AppEnv>, web: WebSessionOptions | undefined) =>
  web ? readRefreshCookie(web.appEnv, c.req.header('cookie')) : undefined;

/** The CSRF and origin check (TRX-020 (4)), on every member route. */
export const webSessionGuard = (options: WebSessionOptions) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (!STATE_CHANGING.has(c.req.method)) return next();
    const carriesCookie = readRefreshCookie(options.appEnv, c.req.header('cookie')) !== undefined;
    if (!carriesCookie && !asksForWeb(c)) return next();
    const origin = c.req.header('origin');
    if (
      c.req.header(HEADER.csrf) !== '1' ||
      origin === undefined ||
      !options.allowedOrigins.includes(origin)
    ) {
      return problemResponse(c, 'csrf_failed');
    }
    return next();
  });

export interface IssuedTokens {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

/**
 * The answer for newly issued tokens, for refresh and for every sign-in that issues them: the
 * pair in bearer mode; in web mode the cookie is set and the refresh token left out. Never cached.
 */
export const answerTokens = (
  c: Context<AppEnv>,
  web: WebSessionOptions | undefined,
  tokens: IssuedTokens,
) => {
  c.header('Cache-Control', 'no-store');
  const common = {
    token_type: 'Bearer' as const,
    access_token: tokens.accessToken,
    access_token_expires_at: tokens.accessTokenExpiresAt.toISOString(),
    refresh_token_expires_at: tokens.refreshTokenExpiresAt.toISOString(),
  };
  if (!web) return { ...common, refresh_token: tokens.refreshToken };
  c.header(
    'Set-Cookie',
    refreshCookie(web.appEnv, tokens.refreshToken, tokens.refreshTokenExpiresAt),
    {
      append: true,
    },
  );
  return common;
};

/** A refusal; in web mode it also clears the cookie, so a dead token is not sent again. */
export const refuseTokens = (
  c: Context<AppEnv>,
  web: WebSessionOptions | undefined,
  code: ProblemCode,
  /** Log-only ids (the reused session of `token_reuse`); never in the body. */
  fields?: Record<string, string>,
): Response => {
  const res = problemResponse(c, code, {}, fields ? { fields } : {});
  if (web) res.headers.append('Set-Cookie', clearedRefreshCookie(web.appEnv));
  return res;
};

/** Sign-out clears the cookie when the caller is in web mode or still holds it. */
export const clearOnSignOut = (c: Context<AppEnv>, options: WebSessionOptions | undefined) => {
  if (!options) return;
  if (asksForWeb(c) || readRefreshCookie(options.appEnv, c.req.header('cookie')) !== undefined) {
    c.header('Set-Cookie', clearedRefreshCookie(options.appEnv), { append: true });
  }
};
