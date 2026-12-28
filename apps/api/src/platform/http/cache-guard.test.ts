import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SURFACES, type SurfaceName } from '@1minitman/contracts';
import * as routes from '@1minitman/contracts/routes';
import { CACHEABLE_ROUTES } from './cache';

// P-1116 (TRX-890), the static guard: a cacheable `Cache-Control` reaches a response only through
// `cacheFor` (platform/http/cache.ts), from the routes on `CACHEABLE_ROUTES`, or from Hono's
// `streamSSE` on the two admin streams. It reads every source file of the API (not the tests):
//
// 1. Every `'Cache-Control'` string (any case) is a read (`.get(` / `.has(`), or a write whose
//    value is the literal `'no-store'` (or `NO_STORE`). Anything else (a `max-age`, a variable,
//    `no-cache`) is refused outside cache.ts, so a route cannot write its own value.
// 2. The files that call `cacheFor(` are exactly those of `CALLERS`, each with its count of calls;
//    the files that call `streamSSE(` are exactly those of `STREAMS`.
// 3. Each table entry names the contract routes it serves, which the file (or, for a stream, the
//    file that mounts it) imports; the operations those routes make, as `METHOD /base/path`, are
//    exactly the keys of `CACHEABLE_ROUTES`. So a new `cacheFor` call, a new stream, or a list entry
//    no route serves fails here until the table and the list agree, and the review sees both.
//
// The SSE streams' `no-cache` is written by Hono, not by this code: the guard holds where
// `streamSSE` is called, and the list must name each stream with Hono's value.

const SRC = join(import.meta.dir, '../..');
const CACHE_FILE = 'platform/http/cache.ts';

type RouteRef = readonly [SurfaceName, keyof typeof routes];

/** The files that call `cacheFor`, how often, and the routes they serve. */
const CALLERS: Record<string, { calls: number; routes: readonly RouteRef[] }> = {
  'modules/platform-config/http/site-config-routes.ts': {
    calls: 1,
    routes: [['public', 'publicConfigRoute']],
  },
  'modules/platform-config/http/routes.ts': { calls: 1, routes: [['member', 'memberConfigRoute']] },
  'modules/member-identity/http/public-legal-routes.ts': {
    calls: 1,
    routes: [['public', 'publicLegalVersionsRoute']],
  },
  'modules/billing-plans/http/plans-routes.ts': {
    calls: 2,
    routes: [
      ['member', 'memberPlansRoute'],
      ['public', 'publicPlansRoute'],
    ],
  },
  // One handler for both surfaces.
  'modules/translations/http/routes.ts': {
    calls: 1,
    routes: [
      ['member', 'memberI18nCatalogueRoute'],
      ['public', 'publicI18nCatalogueRoute'],
    ],
  },
  'modules/safety/http/rule-pack-routes.ts': {
    calls: 1,
    routes: [['member', 'abuseRulePackRoute']],
  },
};

/** The files that call `streamSSE`, and the route each stream serves and where it is mounted. */
const STREAMS: Record<string, { calls: number; route: RouteRef; mountedIn: string }> = {
  'platform/realtime/sse-hub.ts': {
    calls: 1,
    route: ['admin', 'adminStreamRoute'],
    mountedIn: 'modules/admin-access/http/routes.ts',
  },
  'modules/network-live/http/stream-routes.ts': {
    calls: 1,
    route: ['admin', 'adminNetworkStreamRoute'],
    mountedIn: 'modules/network-live/http/stream-routes.ts',
  },
};

/** The source, less comment-only lines (prose may name a header value). */
const code = (text: string) =>
  text
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
    .join('\n');

const HEADER_NAME = /(['"`])cache-control\1/gi;
const NO_STORE_VALUE = /^\s*[,:]\s*(?:(['"`])no-store\1|NO_STORE\b)/;
const READ = /\.(?:get|has)\(\s*$/;

/** Rule 1: every write of `Cache-Control` with anything but `no-store`, as `file: snippet`. */
const cacheableWrites = (files: Record<string, string>): string[] =>
  Object.entries(files).flatMap(([file, text]) => {
    if (file === CACHE_FILE) return [];
    const source = code(text);
    return [...source.matchAll(HEADER_NAME)].flatMap((match) => {
      const at = match.index;
      const after = source.slice(at + match[0].length, at + match[0].length + 80);
      const before = source.slice(Math.max(0, at - 20), at);
      if (NO_STORE_VALUE.test(after) || READ.test(before)) return [];
      return [`${file}: ${match[0]}${after.split('\n')[0]}`];
    });
  });

/** Rule 2: the number of calls of `name(` per file, for the files that have any. */
const callsOf = (files: Record<string, string>, name: 'cacheFor' | 'streamSSE') => {
  const call = name === 'cacheFor' ? /\bcacheFor\(/g : /\bstreamSSE\(/g;
  return Object.fromEntries(
    Object.entries(files)
      .filter(([file]) => file !== CACHE_FILE)
      .map(([file, text]) => [file, code(text).match(call)?.length ?? 0] as const)
      .filter(([, count]) => count > 0),
  );
};

const operationOf = ([surface, name]: RouteRef): string => {
  const route = routes[name] as { method: string; path: string };
  return `${route.method.toUpperCase()} ${SURFACES[surface].basePath}${route.path}`;
};

const sources = (): Record<string, string> =>
  Object.fromEntries(
    [...new Bun.Glob('**/*.ts').scanSync({ cwd: SRC })]
      .filter((file) => !/\.test(-support)?\.ts$/.test(file))
      .sort()
      .map((file) => [file, readFileSync(join(SRC, file), 'utf8')]),
  );

describe('static guard: Cache-Control only through cacheFor (P-1116)', () => {
  const files = sources();

  test('reads the API source (sanity)', () => {
    expect(Object.keys(files).length).toBeGreaterThan(300);
    expect(files[CACHE_FILE]).toContain('export const cacheFor');
  });

  test('rule 1 refuses a cacheable value written outside cacheFor (positive control)', () => {
    const fixture = {
      'modules/x/http/a.ts': "c.header('Cache-Control', 'public, max-age=60');",
      'modules/x/http/b.ts': "return c.json(v, 200, { 'cache-control': 'private, max-age=5' });",
      'modules/x/http/c.ts': 'res.headers.set(\n  "Cache-Control",\n  value,\n);',
      'modules/x/http/d.ts': "const H = 'Cache-Control';",
      'modules/x/http/ok.ts': [
        "c.header('Cache-Control', 'no-store');",
        "c.json(v, 200, { 'Cache-Control': 'no-store' });",
        "c.header('Cache-Control', NO_STORE);",
        "const max = res.headers.get('cache-control');",
        "if (!c.res.headers.has('Cache-Control')) {}",
        "// c.header('Cache-Control', 'public, max-age=60') in prose",
      ].join('\n'),
      [CACHE_FILE]: "c.header('Cache-Control', value);",
    };
    expect(cacheableWrites(fixture).map((line) => line.split(':')[0])).toEqual([
      'modules/x/http/a.ts',
      'modules/x/http/b.ts',
      'modules/x/http/c.ts',
      'modules/x/http/d.ts',
    ]);
  });

  test('rule 1: no source file writes a cacheable value itself', () => {
    expect(cacheableWrites(files)).toEqual([]);
  });

  test('rule 2 counts calls (positive control)', () => {
    const fixture = {
      'a.ts': 'cacheFor(c, X);\n// cacheFor(c, Y) in prose\ncacheFor(c, Z);',
      'b.ts': "import { cacheFor } from './cache';",
      [CACHE_FILE]: 'cacheFor(c, v);',
    };
    expect(callsOf(fixture, 'cacheFor')).toEqual({ 'a.ts': 2 });
  });

  test('rule 2: cacheFor and streamSSE are called only where the tables say', () => {
    expect(callsOf(files, 'cacheFor')).toEqual(
      Object.fromEntries(Object.entries(CALLERS).map(([file, entry]) => [file, entry.calls])),
    );
    expect(callsOf(files, 'streamSSE')).toEqual(
      Object.fromEntries(Object.entries(STREAMS).map(([file, entry]) => [file, entry.calls])),
    );
  });

  test('rule 3: each caller serves its routes, and they are exactly the allow-list', () => {
    const missing = [
      ...Object.entries(CALLERS).flatMap(([file, entry]) =>
        entry.routes.filter(([, name]) => !files[file]?.includes(name)).map(([, name]) => name),
      ),
      ...Object.values(STREAMS)
        .filter((entry) => !files[entry.mountedIn]?.includes(entry.route[1]))
        .map((entry) => entry.route[1]),
    ];
    expect(missing).toEqual([]);
    const served = [
      ...Object.values(CALLERS).flatMap((entry) => entry.routes.map(operationOf)),
      ...Object.values(STREAMS).map((entry) => operationOf(entry.route)),
    ];
    expect(served.sort()).toEqual(Object.keys(CACHEABLE_ROUTES).sort());
  });

  test("the streams are listed with Hono's no-cache", () => {
    for (const entry of Object.values(STREAMS)) {
      expect(CACHEABLE_ROUTES[operationOf(entry.route)]).toBe('no-cache');
    }
  });
});
