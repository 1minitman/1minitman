import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SURFACE_NAMES, SURFACES } from '@1minitman/contracts';
import { BUILD_STATUS_EXTENSION } from '@1minitman/contracts/routes';
import { SPLIT_DOCUMENTS, writeOpenApiDocument } from '@1minitman/contracts/openapi-parts';
import { createApp } from '../app';
import { OPENAPI_DEFAULT_VERSION, openApiDeps, openApiDocuments } from '../cli/openapi-documents';
import {
  calls,
  HTTP_METHODS,
  requestedPathsIn,
  requestedPathsUnder,
} from './contract-freeze.test-support';
import { UNCOVERED_OPERATIONS } from './contract-freeze.uncovered';

// The contract freeze of MOD-19 §4.1 (MOD-19-QA-01b, P-0599; TRX-384), on every surface with a
// document (member, public, admin; the webhooks surface has none: vendors define its bodies):
// (a) an operation is marked not built exactly when no handler is mounted for it;
// (b) the documents built here, by the function `pnpm contracts:generate` uses, equal the
//     committed files byte for byte;
// (c) every built operation is requested by some test, except the reviewed list of operations not
//     covered yet (contract-freeze.uncovered.ts, GAP-MOD19-10), which can only shrink.

// The one value the documents take from the environment, pinned as committed.
const VERSION = OPENAPI_DEFAULT_VERSION;
const OPENAPI_DIR = join(import.meta.dirname, '../../../../packages/contracts/openapi');
const API_SRC = join(import.meta.dirname, '..');

type Operation = Record<string, unknown>;
type Document = { paths?: Record<string, Record<string, Operation>> };

const documents = openApiDocuments(VERSION);

/** Every operation of every surface document: `METHOD /path{template}`, the base path, the status. */
const operations = SURFACE_NAMES.flatMap((surface) =>
  Object.entries((documents.surfaces[surface] as Document).paths ?? {}).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([method]) => (HTTP_METHODS as readonly string[]).includes(method.toUpperCase()))
      .map(([method, operation]) => ({
        key: `${method.toUpperCase()} ${path}`,
        method: method.toUpperCase(),
        path,
        basePath: SURFACES[surface].basePath,
        built: operation[BUILD_STATUS_EXTENSION] !== 'not-built',
      })),
  ),
);

/** `/a/{id}/b` and `/a/:other/b` as one key: every parameter is `:`. */
const routeShape = (method: string, path: string) =>
  `${method} ${path
    // A Hono parameter with a pattern (`:id{[0-9a-f-]{36}}`), then a plain one, then `{id}`.
    .replace(/:[A-Za-z0-9_]+\{(?:[^{}]|\{[^{}]*\})*\}/g, ':')
    .replace(/:[A-Za-z0-9_]+/g, ':')
    .replace(/\{[^}]+\}/g, ':')}`;

/**
 * Not-built operations with a mounted placeholder that answers 404 as an unbuilt route does, each
 * with why: a fixed path that must be matched before a parameter route of the same prefix.
 */
const NOT_BUILT_PLACEHOLDERS: Record<string, string> = {
  'GET /v1/groups/invite-candidates':
    'MOD-12-API-05 mounts it before `/groups/{id}`; until then groups-routes.ts answers 404',
};

describe('the contract freeze (MOD-19 §4.1, MOD-19-QA-01b)', () => {
  test('(a) an operation is marked not built exactly when no handler is mounted for it', () => {
    const app = createApp(openApiDeps(VERSION));
    const mounted = new Set(
      app.routes
        .filter((route) => (HTTP_METHODS as readonly string[]).includes(route.method))
        .map((route) => routeShape(route.method, route.path)),
    );
    expect(operations.length).toBeGreaterThan(0);
    const problems = operations.flatMap((op) => {
      const isMounted = mounted.has(routeShape(op.method, op.path));
      if (op.built && !isMounted) return [`${op.key}: documented as built, no handler mounted`];
      if (!op.built && isMounted && !(op.key in NOT_BUILT_PLACEHOLDERS)) {
        return [`${op.key}: marked not-built, but a handler is mounted`];
      }
      return [];
    });
    expect(problems).toEqual([]);
  });

  test('(a) each listed placeholder is still not built and still answers 404', async () => {
    const app = createApp(openApiDeps(VERSION));
    for (const key of Object.keys(NOT_BUILT_PLACEHOLDERS)) {
      const op = operations.find((candidate) => candidate.key === key);
      expect({ key, built: op?.built }).toEqual({ key, built: false });
      const [method, path] = key.split(' ');
      expect({ key, status: (await app.request(path!, { method })).status }).toEqual({
        key,
        status: 404,
      });
    }
  });

  test('(b) the generator needs no database or Redis: readiness refuses, no admin is read', async () => {
    const deps = openApiDeps(VERSION);
    expect(deps.env.APP_VERSION).toBe(VERSION);
    expect(() => deps.checkReadiness()).toThrow('not available while emitting documents');
    expect(await deps.surfaces.adminAccess?.readMe('any-admin', 'any-session')).toBeNull();
  });

  test('(b) the documents built from the routes equal the committed files, byte for byte', () => {
    const out = mkdtempSync(join(tmpdir(), 'openapi-freeze-'));
    try {
      const files = (dir: string, name: string): Record<string, string> => {
        const single = join(dir, `${name}.json`);
        const folder = join(dir, name);
        const result: Record<string, string> = {};
        try {
          if (statSync(single).isFile()) result[`${name}.json`] = readFileSync(single, 'utf8');
        } catch {
          // Not written as one file.
        }
        try {
          for (const file of readdirSync(folder).sort()) {
            result[`${name}/${file}`] = readFileSync(join(folder, file), 'utf8');
          }
        } catch {
          // Not written as parts.
        }
        return result;
      };
      for (const surface of SURFACE_NAMES) {
        const prefix = SPLIT_DOCUMENTS.includes(surface) ? `${SURFACES[surface].basePath}/` : null;
        writeOpenApiDocument(out, surface, documents.surfaces[surface], prefix);
        expect({ surface, files: files(out, surface) }).toEqual({
          surface,
          files: files(OPENAPI_DIR, surface),
        });
      }
      expect(`${JSON.stringify(documents.planned, null, 2)}\n`).toBe(
        readFileSync(join(OPENAPI_DIR, 'admin-planned.json'), 'utf8'),
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test('(c) every built operation is requested by a test, but the listed ones (shrink-only)', () => {
    const requested = requestedPathsUnder(API_SRC);
    expect(requested.length).toBeGreaterThan(0);
    const uncovered = operations
      .filter((op) => op.built)
      .filter((op) => !requested.some((r) => calls(r, op.method, op.path, op.basePath)))
      .map((op) => op.key)
      .sort();
    const listed = [...UNCOVERED_OPERATIONS].sort();
    // Both ways: a new uncovered operation must be listed (and covered before the candidate), and a
    // listed one that a test now requests must leave the list.
    expect({
      newlyUncovered: uncovered.filter((key) => !listed.includes(key)),
      nowCovered: listed.filter((key) => !uncovered.includes(key)),
    }).toEqual({ newlyUncovered: [], nowCovered: [] });
    // It parses every API test file: well under a second here, a few on a slow runner (P-0599).
  }, 30_000);

  test('(c) a path counts only inside a request call, never in a comment or a plain string', () => {
    const source = `
      // GET /v1/only-in-a-comment
      const label = '/v1/only-in-a-string';
      await app.request('/v1/by-app-request');
      await app.request(\`/v1/with/\${id}/hole\`, { method: 'POST' });
      await call(admin, 'DELETE', '/members/x');
      await post('/v1/by-helper');
      await fetch('http://local/v1/by-fetch?x=1');
      await log('/v1/not-a-request');
    `;
    const found = requestedPathsIn('x.test.ts', source).map(
      (r) => `${r.method ?? '*'} /${r.segments.join('/').split('\u0000').join('{}')}`,
    );
    expect(found).toEqual([
      'GET /v1/by-app-request',
      'POST /v1/with/{}/hole',
      'DELETE /members/x',
      'POST /v1/by-helper',
      'GET /v1/by-fetch',
    ]);
    const one = (text: string) => requestedPathsIn('x.test.ts', text)[0]!;
    expect(
      calls(one(`await app.request('/admin/v1/me')`), 'GET', '/admin/v1/me', '/admin/v1'),
    ).toBe(true);
    expect(calls(one(`await call(a, 'GET', '/me')`), 'GET', '/admin/v1/me', '/admin/v1')).toBe(
      true,
    );
    expect(calls(one(`await call(a, 'POST', '/me')`), 'GET', '/admin/v1/me', '/admin/v1')).toBe(
      false,
    );
    expect(
      calls(
        one('await app.request(`${base}/members/${id}`)'),
        'GET',
        '/admin/v1/members/{id}',
        '/admin/v1',
      ),
    ).toBe(true);
    expect(calls(one(`await app.request('/v1/a/b')`), 'GET', '/v1/a/{id}', '/v1')).toBe(true);
    expect(calls(one(`await app.request('/v1/a')`), 'GET', '/v1/a/{id}', '/v1')).toBe(false);
  });
});
