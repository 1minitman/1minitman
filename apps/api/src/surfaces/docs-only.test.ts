import { describe, expect, test } from 'bun:test';
import { BUILD_STATUS_EXTENSION } from '@1minitman/contracts/routes';
import { buildOpenApiDocument, createApp } from '../app';
import { testAppDeps } from '../platform/observability/test-support';
import { DOCS_ONLY_MEMBER_ROUTES } from './docs-only';

// The docs-only member routes (coordinator, 12 Dec 2026; MOD-06-API-01, P-0409). A handler task
// that mounts one of these removes it here and in docs-only.ts in the same change.
const EXPECTED = [
  // MOD-06-API-02 (P-0410)
  'GET /v1/badge',
  'PUT /v1/me/vibes',
  'GET /v1/me/vibes/suggestions',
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
      const [method, path] = name.split(' ') as [string, string];
      const res = await app.request(path, {
        method,
        headers: { authorization: 'Bearer not-a-token', 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      expect({ name, status: res.status }).toEqual({ name, status: 404 });
    }
  });
});
