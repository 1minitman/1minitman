import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { createMemberGuards, denyAllMemberAuthPorts } from '../../../platform/auth';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter, type Router } from '../../../platform/http/router';
import { createLogger } from '../../../platform/logger';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from '../../member-identity/infrastructure/token-access';
import type { DismissResult, MemberAnnouncements } from '../infrastructure/member-announcements';
import { mountAnnouncementMemberRoutes } from './announcement-member-routes';

// `GET /v1/me/announcements` and the dismiss (MOD-11-API-05c-b) over a fake store, behind the
// real member guard. The store's SQL is proved in member-announcements.integration.test.ts.

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const access = createAccessTokens(
  accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!,
  accessTokenIssuer('local'),
);
const guards = createMemberGuards({
  ...denyAllMemberAuthPorts(),
  tokens: access,
  denyList: { isDenied: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve('active') },
});

const MEMBER = '01936f8e-0000-7000-8000-000000000001';
const ANNOUNCEMENT = '01936f8e-0000-7000-8000-0000000000a1';
const token = access.issue({
  memberId: MEMBER,
  sessionId: '01936f8e-0000-7000-8000-000000000003',
  clientKind: 'app',
}).token;

const ITEM = {
  id: ANNOUNCEMENT,
  title_key: 'announce.t',
  title: 'Hello',
  body_key: 'announce.b',
  body: 'World',
  cta_label_key: null,
  cta_label: null,
  cta_deep_link: null,
  placement: ['home_banner' as const],
  dismissible: true,
  priority: 1,
  starts_at: '2026-12-10T00:00:00.000Z',
  ends_at: null,
};

const appWith = (announcements?: MemberAnnouncements) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountAnnouncementMemberRoutes(v1, { guards, ...(announcements ? { announcements } : {}) });
  app.route('/', v1);
  return app;
};

const store = (dismissal: DismissResult = 'dismissed') => {
  const calls: unknown[][] = [];
  const announcements: MemberAnnouncements = {
    list: (...args) => {
      calls.push(['list', ...args]);
      return Promise.resolve([ITEM]);
    },
    dismiss: (...args) => {
      calls.push(['dismiss', ...args]);
      return Promise.resolve(dismissal);
    },
  };
  return { calls, announcements };
};

const auth = { Authorization: `Bearer ${token}` };
const dismiss = (app: ReturnType<typeof appWith>, id = ANNOUNCEMENT) =>
  app.request(`/v1/me/announcements/${id}/dismiss`, { method: 'POST', headers: auth });

describe('GET /v1/me/announcements', () => {
  test("lists the member's announcements for the placement, not cached", async () => {
    const { calls, announcements } = store();
    const res = await appWith(announcements).request('/v1/me/announcements?placement=inbox', {
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ items: [ITEM] });
    expect(calls).toEqual([['list', MEMBER, 'inbox']]);
  });

  test('needs a placement it knows', async () => {
    const { calls, announcements } = store();
    const app = appWith(announcements);
    for (const query of ['', '?placement=popup']) {
      const res = await app.request(`/v1/me/announcements${query}`, { headers: auth });
      expect(res.status).toBe(422);
    }
    expect(calls).toEqual([]);
  });

  test('needs a member session', async () => {
    const res = await appWith(store().announcements).request(
      '/v1/me/announcements?placement=inbox',
    );
    expect(res.status).toBe(401);
  });

  test('answers 503 without the store', async () => {
    const res = await appWith().request('/v1/me/announcements?placement=inbox', { headers: auth });
    expect(res.status).toBe(503);
  });
});

describe('POST /v1/me/announcements/{id}/dismiss', () => {
  test('204 when dismissed (a repeat is the same)', async () => {
    const { calls, announcements } = store('dismissed');
    const res = await dismiss(appWith(announcements));
    expect(res.status).toBe(204);
    expect(calls).toEqual([['dismiss', MEMBER, ANNOUNCEMENT]]);
  });

  test('404 when the member cannot see it', async () => {
    const res = await dismiss(appWith(store('not_found').announcements));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: 'not_found' });
  });

  test('409 illegal_state, cause not_dismissible', async () => {
    const res = await dismiss(appWith(store('not_dismissible').announcements));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'illegal_state', cause: 'not_dismissible' });
  });

  test('refuses an id that is not a UUID before the store', async () => {
    const { calls, announcements } = store();
    expect((await dismiss(appWith(announcements), 'nope')).status).toBe(422);
    expect(calls).toEqual([]);
  });

  test('needs a member session; 503 without the store', async () => {
    const res = await appWith(store().announcements).request(
      `/v1/me/announcements/${ANNOUNCEMENT}/dismiss`,
      { method: 'POST' },
    );
    expect(res.status).toBe(401);
    expect((await dismiss(appWith())).status).toBe(503);
  });
});
