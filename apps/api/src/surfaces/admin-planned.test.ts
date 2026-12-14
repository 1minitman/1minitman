import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildOpenApiDocument, createApp } from '../app';
import { testAppDeps } from '../platform/observability/test-support';
import { ADMIN_PLANNED_ROUTES, buildAdminPlannedDocument } from './admin-planned';

// The planned admin routes (coordinator, 13 Dec 2026; MOD-09-API-01b, P-0483): in
// `openapi/admin-planned.json` only. None may be in the served admin document, in the committed
// `openapi/admin.json`, or answer anything but 404 in the app.

const METHODS = ['get', 'put', 'post', 'delete', 'patch'];
type Paths = Record<string, Record<string, unknown>>;
const operationsOf = (paths: Paths) =>
  Object.entries(paths).flatMap(([path, item]) =>
    Object.keys(item)
      .filter((method) => METHODS.includes(method))
      .map((method) => `${method.toUpperCase()} ${path}`),
  );
const committed = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/openapi/${name}.json`, import.meta.url),
      'utf8',
    ),
  ) as { paths: Paths };

const planned = ADMIN_PLANNED_ROUTES.map((r) => `${r.method.toUpperCase()} /admin/v1${r.path}`);

describe('planned admin routes', () => {
  test('the planned document holds exactly the planned routes, as committed', () => {
    const doc = buildAdminPlannedDocument('0.0.0') as unknown as { paths: Paths };
    expect(operationsOf(doc.paths).sort()).toEqual([...planned].sort());
    expect(operationsOf(committed('admin-planned').paths).sort()).toEqual([...planned].sort());
  });

  test('none is in the served admin document or the committed admin.json', () => {
    const served = new Set(
      operationsOf(
        (buildOpenApiDocument(testAppDeps(), 'admin') as unknown as { paths: Paths }).paths,
      ),
    );
    const file = new Set(operationsOf(committed('admin').paths));
    expect(planned.filter((op) => served.has(op) || file.has(op))).toEqual([]);
  });

  test('none is mounted: each answers 404', async () => {
    const app = createApp(testAppDeps());
    const answering: string[] = [];
    for (const op of planned) {
      const [method, template] = op.split(' ') as [string, string];
      const path = template
        .replace('{hash}', 'a'.repeat(64))
        .replace(/\{[a-z_]+\}/g, '0190a5a0-0000-7000-8000-000000000000');
      const res = await app.request(path, {
        method,
        headers: { cookie: 'mm_admin=not-a-session', 'content-type': 'application/json' },
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      if (res.status !== 404) answering.push(`${op} ${res.status}`);
    }
    expect(answering).toEqual([]);
  });
});
