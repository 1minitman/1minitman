import { describe, expect, test } from 'bun:test';
import { BUILD_STATUS_EXTENSION } from '@1minitman/contracts/routes';
import { buildOpenApiDocument, createApp } from '../app';
import { testAppDeps } from '../platform/observability/test-support';
import { DOCS_ONLY_MEMBER_ROUTES } from './docs-only';

// The docs-only member routes (coordinator, 12 Dec 2026; MOD-06-API-01, P-0409; MOD-07-API-01,
// P-0425). A handler task that mounts one of these removes it here and in docs-only.ts in the same
// change.
const EXPECTED = [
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
  // MOD-09-API-02
  'GET /v1/abuse-rules/pack',
  // MOD-09-API-03
  'POST /v1/blocks',
  'DELETE /v1/blocks/{id}',
  'GET /v1/me/blocked',
  // MOD-09-API-04
  'POST /v1/reports',
  'GET /v1/me/reports',
  // MOD-09-API-05
  'POST /v1/me/age-check',
  // MOD-07-API-02
  'GET /v1/discovery/deck',
  // MOD-07-API-04
  'POST /v1/reactions',
  'POST /v1/reactions/undo',
  'POST /v1/reactions/rewind',
  // MOD-07-API-05
  'GET /v1/specs/{userId}',
  'POST /v1/specs/{userId}/hide',
  'DELETE /v1/me/hidden/{userId}',
  // MOD-07-API-06
  'GET /v1/likes',
  'GET /v1/likes/summary',
  'PUT /v1/me/likes-filter',
  'GET /v1/matches/{id}',
  // MOD-07-API-07
  'PUT /v1/me/status',
  // MOD-07-API-08
  'GET /v1/spotlight',
  'PUT /v1/me/spotlight',
];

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
    for (const surface of ['admin', 'public'] as const) {
      expect(operations(surface).filter(({ op }) => BUILD_STATUS_EXTENSION in op)).toEqual([]);
    }
  });

  test('none of them has a handler: each answers 404', async () => {
    const app = createApp(testAppDeps());
    for (const name of EXPECTED) {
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
