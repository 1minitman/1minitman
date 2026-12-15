import { describe, expect, test } from 'bun:test';
import { isProblemCode, PROBLEM_CODES } from '../errors/registry';
import { markdownSections, readRepoFile, tableRows } from '../test-support/sources';
import { matchViewRoute } from './discovery';
import { MESSAGING_MEMBER_ROUTES } from './messaging';
import { MEMBER_TOKEN_SECURITY, PROBLEM_CODES_EXTENSION } from './operation';

// Every row of MOD-08 plan §4.1 is a route with the problems the row lists (MOD-08-API-01,
// P-0439). The table is read from the plan, so a new row or reason fails here until the contract
// follows. `GET /v1/matches/{id}` is MOD-07's route (GAP-MOD07-16).

const PLAN = 'docs/execution/1MM-EXE-MOD-08-INTRO-CHAT-AND-DIRECT-SPECS.md';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const PIPE = '¦';

type Route = (typeof MESSAGING_MEMBER_ROUTES)[number] | typeof matchViewRoute;
const ROUTES: readonly Route[] = [...MESSAGING_MEMBER_ROUTES, matchViewRoute];
const routeName = (r: Route) => `${r.method.toUpperCase()} /v1${r.path}`;

const declared = (r: Route): Set<string> =>
  new Set(
    Object.values(r.responses as Record<string, Record<string, unknown>>).flatMap(
      (response) => (response[PROBLEM_CODES_EXTENSION] as string[] | undefined) ?? [],
    ),
  );

/** "`PUT` / `DELETE /v1/messages/{id}/reaction`" → PUT and DELETE of the path; "a\|b" alternatives. */
const endpoints = (cell: string): string[] => {
  const spans = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
  const out: string[] = [];
  const pending: string[] = [];
  let method = '';
  let base = '';
  for (const span of spans) {
    if ((METHODS as readonly string[]).includes(span)) {
      pending.push(span);
      continue;
    }
    const [first, second] = span.split(' ');
    let path = second ?? first ?? '';
    if (second) method = first ?? '';
    path = path.replace(/\?.*$/, '');
    if (!path.startsWith('/v1/')) path = `${base}${path}`;
    const segments = path.split('/');
    const last = segments.pop() ?? '';
    const prefix = segments.join('/');
    base = prefix;
    for (const alternative of last.split(PIPE)) {
      for (const m of [...pending, method]) out.push(`${m} ${prefix}/${alternative}`);
    }
    pending.length = 0;
  }
  return out;
};

/** The registered problem codes a row's Errors cell names; a bare "404" is `not_found`. */
const errorCodes = (cell: string): string[] => {
  const codes = [...cell.matchAll(/`([a-z_]+)`/g)].map((m) => m[1] ?? '').filter(isProblemCode);
  if (/(^|[^0-9])404([^0-9]|$)/.test(cell) && !codes.some((c) => PROBLEM_CODES[c].status === 404))
    codes.push('not_found');
  return codes;
};

const section = markdownSections(readRepoFile(PLAN)).get('4.1') ?? '';
const rows = tableRows(section.replaceAll('\\|', PIPE), 'Method and path').map((cells) => ({
  endpoints: endpoints(cells[0] ?? ''),
  errors: errorCodes(cells[4] ?? ''),
}));

describe('MOD-08 §4.1 against the contracts', () => {
  test('the table was read: 21 rows, 26 endpoints', () => {
    expect(rows.length).toBe(21);
    expect(rows.flatMap((row) => row.endpoints).length).toBe(26);
  });

  test('every endpoint of §4.1 is a route, and every MOD-08 route is in §4.1', () => {
    const documented = rows.flatMap((row) => row.endpoints).sort();
    expect(documented).toEqual(ROUTES.map(routeName).sort());
  });

  // A row naming one endpoint: that route declares every listed problem. A row naming several
  // (`GET /v1/matches` · `/v1/matches/{id}`, `PUT` / `DELETE …/reaction`, the call actions) lists
  // the problems of the group: each is declared by at least one of the row's routes (a list has no
  // 404; a DELETE has no body to fail validation), and every route declares the session codes.
  for (const row of rows) {
    test(`${row.endpoints.join(' · ')} declares ${row.errors.join(', ') || 'only the session codes'}`, () => {
      const routes = row.endpoints.map((endpoint) => {
        const route = ROUTES.find((r) => routeName(r) === endpoint);
        expect({ endpoint, found: Boolean(route) }).toEqual({ endpoint, found: true });
        return { endpoint, codes: declared(route as Route) };
      });
      for (const { endpoint, codes } of routes) {
        for (const code of ['unauthenticated', 'session_expired'])
          expect({ endpoint, code, declared: codes.has(code) }).toEqual({
            endpoint,
            code,
            declared: true,
          });
      }
      for (const code of row.errors) {
        const by = routes.filter(({ codes }) => codes.has(code)).map(({ endpoint }) => endpoint);
        expect({ code, declared: by.length > 0 }).toEqual({ code, declared: true });
        if (routes.length === 1) expect(by).toEqual(row.endpoints);
      }
    });
  }

  test('every MOD-08 route needs the member token', () => {
    for (const route of MESSAGING_MEMBER_ROUTES)
      expect(route.security).toEqual(MEMBER_TOKEN_SECURITY);
  });
});
