import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { createMemberGuards, currentMember, denyAllMemberAuthPorts } from '../../../platform/auth';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger, type Logger } from '../../../platform/logger';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from '../infrastructure/token-access';
import type { RefreshRefusal, SessionTokens, TokenPair } from '../infrastructure/token-sessions';
import { mountTokenRoutes, type TokenRoutesDeps } from './token-routes';

const appWith = (deps: TokenRoutesDeps, extra?: (router: Router) => void) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountTokenRoutes(v1, deps);
  extra?.(v1);
  app.route('/', v1);
  return app;
};

const post = (app: ReturnType<typeof appWith>, body: unknown) =>
  app.request('/v1/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const PAIR: TokenPair = {
  sessionId: '01936f8e-0000-7000-8000-000000000002',
  accessToken: 'header.claims.signature',
  accessTokenExpiresAt: new Date('2026-12-09T12:15:00.000Z'),
  refreshToken: 'r'.repeat(43),
  refreshTokenExpiresAt: new Date('2027-01-08T12:00:00.000Z'),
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

describe('POST /v1/auth/refresh', () => {
  test('answers the new pair, not cached', async () => {
    const { tokens, seen } = answering(PAIR);
    const res = await post(appWith({ tokens }), { refresh_token: 'old-token' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      token_type: 'Bearer',
      access_token: PAIR.accessToken,
      access_token_expires_at: '2026-12-09T12:15:00.000Z',
      refresh_token: PAIR.refreshToken,
      refresh_token_expires_at: '2027-01-08T12:00:00.000Z',
    });
    expect(seen).toEqual(['old-token']);
  });

  test('each refusal is its 401 problem', async () => {
    for (const refused of ['token_reuse', 'session_expired', 'unauthenticated'] as const) {
      const res = await post(appWith(answering({ refused })), { refresh_token: 'x' });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ reason: refused });
    }
  });

  // P-1088 (1MM-STD-13 section 7.3): `token_reuse` is a warn line naming the session it ended,
  // from refresh()'s own row; the id is never in the body, and no other refusal names one.
  test('token_reuse logs at warn with the reused session id; the body does not carry it', async () => {
    const lines: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
    const recording = (level: string): Logger => ({
      debug: () => {},
      info: (message, fields = {}) => void lines.push({ level: 'info', message, fields }),
      warn: (message, fields = {}) => void lines.push({ level: 'warn', message, fields }),
      error: (message, fields = {}) => void lines.push({ level: 'error', message, fields }),
      child: () => recording(level),
    });
    const app = createRouter();
    app.use('*', requestContext(recording('info')));
    app.onError(errorHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    const reuse = { refused: 'token_reuse' as const, sessionId: PAIR.sessionId };
    mountTokenRoutes(v1, { tokens: { refresh: () => Promise.resolve(reuse) } });
    app.route('/', v1);
    const res = await app.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: 'x' }),
    });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(PAIR.sessionId);
    expect(lines.filter((l) => l.message === 'request')).toEqual([
      {
        level: 'warn',
        message: 'request',
        fields: expect.objectContaining({
          reason: 'token_reuse',
          surface: 'member',
          status: 401,
          route: '/v1/auth/refresh',
          session_id: PAIR.sessionId,
        }),
      },
    ]);
    // Positive control: an expired session is an info line with no id.
    lines.length = 0;
    const expired = createRouter().basePath('/v1') as Router;
    mountTokenRoutes(expired, answering({ refused: 'session_expired' }));
    const app2 = createRouter();
    app2.use('*', requestContext(recording('info')));
    app2.route('/', expired);
    await app2.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: 'x' }),
    });
    const [line] = lines.filter((l) => l.message === 'request');
    expect(line?.level).toBe('info');
    expect(line?.fields.reason).toBe('session_expired');
    expect(line?.fields).not.toHaveProperty('session_id');
  });

  test('no body is a validation problem; no signing key is 503', async () => {
    const { tokens, seen } = answering(PAIR);
    const bad = await post(appWith({ tokens }), { token: 'x' });
    expect(bad.status).toBe(422);
    expect(seen).toEqual([]);
    const off = await post(appWith({}), { refresh_token: 'x' });
    expect(off.status).toBe(503);
    expect(await off.json()).toMatchObject({ reason: 'dependency_unavailable' });
  });
});

describe('requireMember() with the real verifier', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!;
  const access = createAccessTokens(keys, accessTokenIssuer('local'));
  const denied = new Set<string>();
  const guards = createMemberGuards({
    ...denyAllMemberAuthPorts(),
    tokens: access,
    denyList: { isDenied: (id) => Promise.resolve(denied.has(id)) },
    accountStatus: { statusOf: () => Promise.resolve('active') },
  });
  const app = appWith({}, (router) => {
    router.get('/whoami', guards.requireMember(), (c) => c.json(currentMember(c)));
  });
  const get = (token: string) =>
    app.request('/v1/whoami', { headers: { Authorization: `Bearer ${token}` } });

  test('a fresh token passes; a denied session or another token does not', async () => {
    const memberId = '01936f8e-0000-7000-8000-000000000001';
    const sessionId = '01936f8e-0000-7000-8000-000000000003';
    const { token } = access.issue({ memberId, sessionId, clientKind: 'app' });
    const ok = await get(token);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ memberId, sessionId });
    expect((await get(`${token}x`)).status).toBe(401);
    denied.add(sessionId);
    const out = await get(token);
    expect(out.status).toBe(401);
    expect(await out.json()).toMatchObject({ reason: 'session_expired' });
  });
});
