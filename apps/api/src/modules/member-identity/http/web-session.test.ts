import { describe, expect, test } from 'bun:test';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import type { RefreshRefusal, SessionTokens, TokenPair } from '../infrastructure/token-sessions';
import { mountTokenRoutes, type TokenRoutesDeps } from './token-routes';
import {
  clientKindOf,
  clearOnSignOut,
  webSessionGuard,
  type WebSessionOptions,
} from './web-session';

// MOD-03-API-09: the web app's cookie session (rule 28; TRX-020, GAP-MOD03-25, TRX-145).

const WEB: WebSessionOptions = { appEnv: 'staging', allowedOrigins: ['https://pay.example.test'] };
const ORIGIN = 'https://pay.example.test';
const COOKIE = '__Host-mm_refresh';
const CLEARED = `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0`;

const PAIR: TokenPair = {
  sessionId: '01936f8e-0000-7000-8000-000000000002',
  accessToken: 'header.claims.signature',
  accessTokenExpiresAt: new Date('2026-12-09T12:15:00.000Z'),
  refreshToken: 'n'.repeat(43),
  refreshTokenExpiresAt: new Date('2099-01-08T12:00:00.000Z'),
};

const answering = (result: TokenPair | { refused: RefreshRefusal }) => {
  const seen: string[] = [];
  const tokens: Pick<SessionTokens, 'refresh'> = {
    refresh: (token) => {
      seen.push(token);
      return Promise.resolve(result);
    },
  };
  return { tokens, seen };
};

const appWith = (deps: TokenRoutesDeps, guard = true) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  if (guard && deps.web) v1.use('*', webSessionGuard(deps.web));
  mountTokenRoutes(v1, deps);
  v1.post('/auth/logout', (c) => {
    clearOnSignOut(c, deps.web);
    return c.body(null, 204);
  });
  v1.get('/me', (c) => c.json({ ok: true }));
  app.route('/', v1);
  return app;
};

const webHeaders = (extra: Record<string, string> = {}) => ({
  'Content-Type': 'application/json',
  'X-Client-Mode': 'web',
  'X-CSRF': '1',
  Origin: ORIGIN,
  Cookie: `${COOKIE}=old-cookie-token`,
  ...extra,
});

const refresh = (app: ReturnType<typeof appWith>, headers: Record<string, string>, body = {}) =>
  app.request('/v1/auth/refresh', { method: 'POST', headers, body: JSON.stringify(body) });

describe('refresh in web mode', () => {
  test('reads the cookie, sets the next one and answers the access token only', async () => {
    const { tokens, seen } = answering(PAIR);
    const res = await refresh(appWith({ tokens, web: WEB }), webHeaders());
    expect(res.status).toBe(200);
    expect(seen).toEqual(['old-cookie-token']);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      token_type: 'Bearer',
      access_token: PAIR.accessToken,
      access_token_expires_at: PAIR.accessTokenExpiresAt.toISOString(),
      refresh_token_expires_at: PAIR.refreshTokenExpiresAt.toISOString(),
    });
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toStartWith(
      `${COOKIE}=${PAIR.refreshToken}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=`,
    );
    expect(cookie).not.toContain('Domain');
  });

  test('bearer mode never sets the cookie, nor reads it', async () => {
    const { tokens, seen } = answering(PAIR);
    const app = appWith({ tokens, web: WEB });
    const res = await refresh(
      app,
      { 'Content-Type': 'application/json' },
      { refresh_token: 'body-token' },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(((await res.json()) as Record<string, unknown>).refresh_token).toBe(PAIR.refreshToken);
    // No body token and no web mode: the cookie is not a credential, so nobody is signed in.
    const none = await refresh(app, { 'Content-Type': 'application/json' });
    expect(none.status).toBe(401);
    expect(none.headers.get('set-cookie')).toBeNull();
    expect(seen).toEqual(['body-token']);
    // A refusal in bearer mode clears nothing.
    const refused = await refresh(
      appWith({ tokens: answering({ refused: 'token_reuse' }).tokens, web: WEB }),
      { 'Content-Type': 'application/json' },
      { refresh_token: 'x' },
    );
    expect(refused.status).toBe(401);
    expect(refused.headers.get('set-cookie')).toBeNull();
  });

  test('every refusal clears the cookie', async () => {
    for (const refusal of ['session_expired', 'token_reuse', 'unauthenticated'] as const) {
      const res = await refresh(
        appWith({ tokens: answering({ refused: refusal }).tokens, web: WEB }),
        webHeaders(),
      );
      expect(res.status).toBe(401);
      expect(((await res.json()) as Record<string, unknown>).reason).toBe(refusal);
      expect(res.headers.get('set-cookie')).toBe(CLEARED);
    }
    const { tokens, seen } = answering(PAIR);
    const missing = await refresh(appWith({ tokens, web: WEB }), webHeaders({ Cookie: '' }));
    expect(missing.status).toBe(401);
    expect(missing.headers.get('set-cookie')).toBe(CLEARED);
    expect(seen).toEqual([]);
  });

  test('web mode on a server without the cookie options answers 503', async () => {
    const res = await refresh(appWith({ tokens: answering(PAIR).tokens }), webHeaders());
    expect(res.status).toBe(503);
    expect(res.headers.get('set-cookie')).toBeNull();
  });
});

describe('CSRF and origin check', () => {
  const app = appWith({ tokens: answering(PAIR).tokens, web: WEB });
  const reason = async (res: Response) => ((await res.json()) as Record<string, unknown>).reason;

  test('a cookie-carrying write without X-CSRF, or from another origin, is refused', async () => {
    for (const headers of <Record<string, string>[]>[
      webHeaders({ 'X-CSRF': '' }),
      webHeaders({ 'X-CSRF': '0' }),
      webHeaders({ Origin: 'https://evil.example.test' }),
      webHeaders({ Origin: '' }),
      // Without the mode header too: the cookie alone needs the check.
      { Cookie: `${COOKIE}=t`, Origin: 'https://evil.example.test', 'X-CSRF': '1' },
      // Asking for web mode without a cookie (a sign-in from another site).
      { 'X-Client-Mode': 'web', Origin: 'https://evil.example.test', 'X-CSRF': '1' },
    ]) {
      const res = await app.request('/v1/auth/logout', { method: 'POST', headers });
      expect(res.status).toBe(403);
      expect(await reason(res)).toBe('csrf_failed');
    }
  });

  test('passes the web app, bearer calls and reads', async () => {
    expect(
      (await app.request('/v1/auth/logout', { method: 'POST', headers: webHeaders() })).status,
    ).toBe(204);
    // A bearer client carries no cookie and is not checked.
    expect((await app.request('/v1/auth/logout', { method: 'POST' })).status).toBe(204);
    expect((await app.request('/v1/me', { headers: { Cookie: `${COOKIE}=t` } })).status).toBe(200);
    // Another API host's cookie name is not this one.
    expect(
      (
        await app.request('/v1/auth/logout', {
          method: 'POST',
          headers: { Cookie: 'mm_refresh=t' },
        })
      ).status,
    ).toBe(204);
  });
});

describe('sign-out', () => {
  const app = appWith({ tokens: answering(PAIR).tokens, web: WEB });

  test('clears the cookie in web mode or when it is held, and only then', async () => {
    const web = await app.request('/v1/auth/logout', { method: 'POST', headers: webHeaders() });
    expect(web.headers.get('set-cookie')).toBe(CLEARED);
    const bearer = await app.request('/v1/auth/logout', { method: 'POST' });
    expect(bearer.headers.get('set-cookie')).toBeNull();
    const none = appWith({ tokens: answering(PAIR).tokens });
    const unwired = await none.request('/v1/auth/logout', {
      method: 'POST',
      headers: webHeaders(),
    });
    expect(unwired.headers.get('set-cookie')).toBeNull();
  });
});

describe('clientKindOf (P-0517)', () => {
  test('web mode starts a web session; bearer mode an app one', () => {
    expect(clientKindOf({ appEnv: 'staging', allowedOrigins: [] })).toBe('web');
    expect(clientKindOf(undefined)).toBe('app');
  });
});
