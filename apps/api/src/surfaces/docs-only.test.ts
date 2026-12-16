import { describe, expect, test } from 'bun:test';
import { BUILD_STATUS_EXTENSION } from '@1minitman/contracts/routes';
import { buildOpenApiDocument, createApp } from '../app';
import { testAppDeps } from '../platform/observability/test-support';
import { DOCS_ONLY_MEMBER_ROUTES, DOCS_ONLY_PUBLIC_ROUTES } from './docs-only';

// The docs-only member routes (coordinator, 12 Dec 2026; MOD-06-API-01, P-0409; MOD-07-API-01,
// P-0425; MOD-08-API-01, P-0439). A handler task that mounts one of these removes it here and in
// docs-only.ts in the same change.
const EXPECTED = [
  // MOD-06-API-04
  'POST /v1/verification/liveness/session',
  'POST /v1/verification/liveness/result',
  // MOD-09-API-05
  'POST /v1/me/age-check',
  // MOD-07-API-02
  'GET /v1/discovery/deck',
  // MOD-07-API-05
  'GET /v1/specs/{userId}',
  // MOD-07-API-06
  'GET /v1/likes',
  'GET /v1/matches/{id}',
  // MOD-07-API-07
  'PUT /v1/me/status',
  // MOD-08-API-02
  'GET /v1/matches',
  // MOD-08-API-04
  // MOD-08-API-05
  'GET /v1/conversations/{id}/messages',
  'GET /v1/conversations/{id}/media',
  // MOD-08-API-06
  // MOD-08-API-07
  // MOD-08-API-08
  // MOD-08-API-09
  // MOD-08-API-11
  'POST /v1/conversations/{id}/calls',
  'POST /v1/calls/{id}/answer',
  'POST /v1/calls/{id}/decline',
  'POST /v1/calls/{id}/end',
  'POST /v1/calls/{id}/feedback',
  // MOD-12-API-03 to -08 (MOD-12-API-01, P-0533)
  'POST /v1/groups',
  'PATCH /v1/groups/{id}',
  'DELETE /v1/groups/{id}',
  'POST /v1/groups/{id}/join',
  'POST /v1/groups/{id}/leave',
  'PUT /v1/groups/{id}/mute',
  'GET /v1/groups/{id}/messages',
  'POST /v1/groups/{id}/messages',
  'DELETE /v1/groups/{id}/messages/{messageId}',
  'PUT /v1/groups/{id}/messages/{messageId}/reaction',
  'DELETE /v1/groups/{id}/messages/{messageId}/reaction',
  'POST /v1/groups/{id}/read',
  'GET /v1/groups/{id}/members',
  'POST /v1/groups/{id}/members/{userId}/approve',
  'POST /v1/groups/{id}/members/{userId}/decline',
  'POST /v1/groups/{id}/members/{userId}/remove',
  'PUT /v1/groups/{id}/members/{userId}/role',
  'POST /v1/groups/{id}/transfer',
  'POST /v1/groups/{id}/invites',
  'GET /v1/me/group-invites',
  'GET /v1/groups/invite-candidates',
  'POST /v1/group-invites/{id}/accept',
  'POST /v1/group-invites/{id}/decline',
  // MOD-13-API-02 to -07 (MOD-13-API-01, P-0548)
  'GET /v1/venues',
  'POST /v1/meetups',
  'GET /v1/meetups/{id}',
  'POST /v1/meetups/{id}/rsvp',
  'POST /v1/meetups/{id}/proposals',
  'POST /v1/meetups/{id}/cancel',
  'POST /v1/meetups/{id}/checkin',
  'POST /v1/meetups/{id}/checkin/snooze',
  'POST /v1/meetups/{id}/feedback',
  'GET /v1/me/trusted-contacts',
  'POST /v1/me/trusted-contacts',
  'DELETE /v1/me/trusted-contacts/{id}',
  'POST /v1/safety/help',
];

/** The docs-only public routes (MOD-13-API-01, P-0548). */
const EXPECTED_PUBLIC = ['GET /public/v1/share/{token}'];

type Operation = Record<string, unknown>;
const operations = (surface: 'member' | 'admin' | 'public') => {
  const doc = buildOpenApiDocument(testAppDeps(), surface) as unknown as {
    paths: Record<string, Record<string, Operation>>;
  };
  return Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, op]) => ({
      name: `${method.toUpperCase()} ${path}`,
      op,
    })),
  );
};

describe('docs-only member routes', () => {
  test('the list names exactly the routes registered docs-only', () => {
    expect(
      DOCS_ONLY_MEMBER_ROUTES.map((route) => `${route.method.toUpperCase()} /v1${route.path}`),
    ).toEqual(EXPECTED);
  });

  test('the member document lists them, each marked not-built, and no other path is so marked', () => {
    const marked = operations('member')
      .filter(({ op }) => op[BUILD_STATUS_EXTENSION] === 'not-built')
      .map(({ name }) => name)
      .sort();
    expect(marked).toEqual([...EXPECTED].sort());
    expect(operations('admin').filter(({ op }) => BUILD_STATUS_EXTENSION in op)).toEqual([]);
  });

  test('the public list and document agree, each marked not-built', () => {
    expect(
      DOCS_ONLY_PUBLIC_ROUTES.map(
        (route) => `${route.method.toUpperCase()} /public/v1${route.path}`,
      ),
    ).toEqual(EXPECTED_PUBLIC);
    const marked = operations('public')
      .filter(({ op }) => op[BUILD_STATUS_EXTENSION] === 'not-built')
      .map(({ name }) => name)
      .sort();
    expect(marked).toEqual([...EXPECTED_PUBLIC].sort());
  });

  test('none of them has a handler: each answers 404', async () => {
    const app = createApp(testAppDeps());
    for (const name of [...EXPECTED, ...EXPECTED_PUBLIC]) {
      const [method, template] = name.split(' ') as [string, string];
      // A path parameter gets a well-formed id, so a 404 means no handler, not a bad path.
      const path = template.replace(/\{[^}]+\}/g, '0190a5a0-0000-7000-8000-000000000000');
      const res = await app.request(path, {
        method,
        headers: { authorization: 'Bearer not-a-token', 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      expect({ name, status: res.status }).toEqual({ name, status: 404 });
    }
  });
});
