import { describe, expect, test } from 'bun:test';
import { BUILD_STATUS_EXTENSION } from '@1minitman/contracts/routes';
import { buildOpenApiDocument, createApp } from '../app';
import { testAppDeps } from '../platform/observability/test-support';
import { DOCS_ONLY_MEMBER_ROUTES } from './docs-only';

// The docs-only member routes (coordinator, 12 Dec 2026; MOD-06-API-01, P-0409; MOD-07-API-01,
// P-0425; MOD-08-API-01, P-0439). A handler task that mounts one of these removes it here and in docs-only.ts in the
// same change.
const EXPECTED = [
  // MOD-07-API-02
  'GET /v1/discovery/deck',
  // MOD-07-API-04
  'POST /v1/reactions',
  'POST /v1/reactions/undo',
  'POST /v1/reactions/rewind',
  // MOD-07-API-05
  'GET /v1/specs/:userId',
  'POST /v1/specs/:userId/hide',
  'DELETE /v1/me/hidden/:userId',
  // MOD-07-API-06
  'GET /v1/likes',
  'GET /v1/likes/summary',
  'PUT /v1/me/likes-filter',
  'GET /v1/matches/:id',
  // MOD-07-API-07
  'PUT /v1/me/status',
  // MOD-07-API-08
  'GET /v1/spotlight',
  'PUT /v1/me/spotlight',
  // MOD-08-API-02
  'GET /v1/matches',
  // MOD-08-API-04
  'POST /v1/intros/:id/decision',
  'POST /v1/intros/:id/skip',
  // MOD-08-API-05
  'GET /v1/conversations',
  'GET /v1/conversations/search',
  'GET /v1/conversations/:id/messages',
  'GET /v1/conversations/:id/media',
  // MOD-08-API-06
  'POST /v1/conversations/:id/messages',
  // MOD-08-API-07
  'POST /v1/conversations/:id/read',
  'PUT /v1/messages/:id/reaction',
  'DELETE /v1/messages/:id/reaction',
  'DELETE /v1/messages/:id',
  'PATCH /v1/conversations/:id',
  // MOD-08-API-08
  'POST /v1/direct-specs',
  'GET /v1/requests',
  'POST /v1/requests/:id/accept',
  'POST /v1/requests/:id/decline',
  // MOD-08-API-09
  'POST /v1/matches/:id/unmatch',
  // MOD-08-API-11
  'POST /v1/conversations/:id/calls',
  'POST /v1/calls/:id/answer',
  'POST /v1/calls/:id/decline',
  'POST /v1/calls/:id/end',
  'POST /v1/calls/:id/feedback',
  // MOD-06-API-03
  'POST /v1/verification/phone/start',
  'POST /v1/verification/phone/confirm',
  // MOD-06-API-04
  'POST /v1/verification/liveness/session',
  'POST /v1/verification/liveness/result',
  // MOD-06-API-05
  'POST /v1/badge/submit',
  'GET /v1/badge/status',
  'POST /v1/badge/fix',
  // MOD-06-API-06
  'GET /v1/me/verification',
  'DELETE /v1/me/verification/face',
  // MOD-09-API-02
  'GET /v1/abuse-rules/pack',
  // MOD-09-API-03
  'POST /v1/blocks',
  'DELETE /v1/blocks/:id',
  'GET /v1/me/blocked',
  // MOD-09-API-04
  'POST /v1/reports',
  'GET /v1/me/reports',
  // MOD-09-API-05
  'POST /v1/me/age-check',
];

type Operation = Record<string, unknown>;
const operations = (surface: 'member' | 'admin' | 'public') => {
  const doc = buildOpenApiDocument(testAppDeps(), surface) as unknown as {
    paths: Record<string, Record<string, Operation>>;
  };
  return Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, op]) => ({
      name: `${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ':$1')}`,
      op,
    })),
  );
};

describe('docs-only member routes', () => {
  test('the list names exactly the routes registered docs-only', () => {
    expect(
      DOCS_ONLY_MEMBER_ROUTES.map(
        (route) => `${route.method.toUpperCase()} /v1${route.path.replace(/\{([^}]+)\}/g, ':$1')}`,
      ),
    ).toEqual(EXPECTED);
  });

  test('the member document lists them, each marked not-built, and no other path is so marked', () => {
    const marked = operations('member')
      .filter(({ op }) => op[BUILD_STATUS_EXTENSION] === 'not-built')
      .map(({ name }) => name)
      .sort();
    expect(marked).toEqual([...EXPECTED].sort());
    for (const surface of ['admin', 'public'] as const) {
      expect(operations(surface).filter(({ op }) => BUILD_STATUS_EXTENSION in op)).toEqual([]);
    }
  });

  test('none of them has a handler: each answers 404', async () => {
    const app = createApp(testAppDeps());
    for (const name of EXPECTED) {
      const [method, rawPath] = name.split(' ') as [string, string];
      const path = rawPath.replace(/:[A-Za-z]+/g, '01890000-0000-7000-8000-000000000001');
      const res = await app.request(path, {
        method,
        headers: { authorization: 'Bearer not-a-token', 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      expect({ name, status: res.status }).toEqual({ name, status: 404 });
    }
  });
});
