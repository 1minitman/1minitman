import { describe, expect, test } from 'bun:test';
import { EDGE_TRAFFIC_MAX_ROWS } from '@1minitman/contracts';
import { ProblemError } from '../../platform/errors';
import {
  createEdgeTrafficReads,
  edgeRows,
  edgeTrafficReaderFromProcess,
  EdgeTrafficUnavailableError,
  OTHER,
  PLACEHOLDER_EDGE_SAMPLE,
  placeholderEdgeTrafficReader,
  routeTemplateMatcher,
  UNKNOWN_COUNTRY,
  type EdgeTrafficReader,
} from './index';

// GAP-MOD17-02 (P-1474): the edge traffic read without a database: paths become our route
// templates or `other` (never a raw path), countries and status classes are checked, the row
// limit holds, and the placeholder behaves as the WAF one does in each environment.

const TEMPLATES = [
  '/v1/me',
  '/v1/members/:id',
  '/v1/:section',
  '/admin/v1/support/tickets/{id}/escalate',
  '/health',
  '*',
  '/v1/*',
];
const FROM = '2027-01-01T00:00:00.000Z';
const TO = '2027-01-02T00:00:00.000Z';

describe('route templates (the coordinator condition: never a raw path)', () => {
  const template = routeTemplateMatcher(TEMPLATES);

  test('a path with an id or a query string becomes its template', () => {
    expect(template('/v1/members/7c9e6679-7425-40de-944b-e07fc1f90ae7?email=a%40b.test')).toBe(
      '/v1/members/:id',
    );
    expect(template('/admin/v1/support/tickets/42/escalate#x')).toBe(
      '/admin/v1/support/tickets/:id/escalate',
    );
  });

  test('the template with fewer parameters wins; a path that matches none is other', () => {
    expect(template('/v1/me')).toBe('/v1/me');
    expect(template('/v1/settings')).toBe('/v1/:section');
    expect(template('/wp-login.php?redirect=/')).toBe(OTHER);
    expect(template('/v1/members/1/extra')).toBe(OTHER);
    expect(template('https://example.test/v1/me')).toBe(OTHER);
    expect(template('')).toBe(OTHER);
  });

  test('wildcard middleware paths are not templates', () => {
    expect(routeTemplateMatcher(['*', '/v1/*'])('/v1/anything')).toBe(OTHER);
  });
});

describe('edge rows', () => {
  const template = routeTemplateMatcher(TEMPLATES);

  test('countries: ISO 3166 codes upper-cased; Cloudflare XX, T1 and anything else are ZZ', () => {
    const rows = edgeRows(
      'country',
      [
        { value: 'ng', requests: 5, bytes: 50 },
        { value: 'NG', requests: 5, bytes: 50 },
        { value: 'XX', requests: 1, bytes: 1 },
        { value: 'T1', requests: 1, bytes: 1 },
        { value: 'Nigeria', requests: 1, bytes: 1 },
      ],
      template,
    );
    expect(rows).toEqual([
      { key: 'NG', requests: 10, bytes: 100 },
      { key: UNKNOWN_COUNTRY, requests: 3, bytes: 3 },
    ]);
  });

  test('status classes 1–5 from status codes; anything else is other; bad counts are 0', () => {
    const rows = edgeRows(
      'status_class',
      [
        { value: '200', requests: 3, bytes: 30 },
        { value: '204', requests: 2, bytes: 0 },
        { value: '404', requests: 1, bytes: 10 },
        { value: '700', requests: 1, bytes: 1 },
        { value: 'ok', requests: -4, bytes: Number.NaN },
      ],
      template,
    );
    expect(rows).toEqual([
      { key: '2', requests: 5, bytes: 30 },
      { key: '4', requests: 1, bytes: 10 },
      { key: OTHER, requests: 1, bytes: 1 },
    ]);
  });

  test('paths: every key is a template or other, whatever Cloudflare sends', () => {
    const raw = [
      '/v1/members/42?token=secret',
      '/v1/members/ada@example.test',
      '/v1/me',
      '/.env',
      '/v1/a/b/c',
    ];
    const rows = edgeRows(
      'path',
      raw.map((value) => ({ value, requests: 1, bytes: 1 })),
      template,
    );
    const allowed = new Set([...TEMPLATES.map((path) => path.replace('{id}', ':id')), OTHER]);
    for (const row of rows) expect(allowed.has(row.key)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('secret');
    expect(JSON.stringify(rows)).not.toContain('@');
    expect(rows).toContainEqual({ key: '/v1/members/:id', requests: 2, bytes: 2 });
  });

  test('past the row limit the rest, and other, are summed into one last other row', () => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWYZ';
    const codes = [...letters].flatMap((a) => [...letters].map((b) => `${a}${b}`)).slice(0, 150);
    const rows = edgeRows(
      'country',
      codes.map((value, i) => ({ value, requests: 1000 - i, bytes: 1 })),
      template,
    );
    expect(rows).toHaveLength(EDGE_TRAFFIC_MAX_ROWS);
    expect(rows.at(-1)?.key).toBe(OTHER);
    const total = rows.reduce((sum, row) => sum + row.requests, 0);
    expect(total).toBe(codes.reduce((sum, _, i) => sum + 1000 - i, 0));
  });
});

describe('the edge traffic read (P-1474)', () => {
  const query = { from: FROM, to: TO, group_by: 'path' as const };

  test('the placeholder outside production: the fixed sample, marked sample, paths mapped', async () => {
    let asked = 0;
    const reads = createEdgeTrafficReads({
      reader: placeholderEdgeTrafficReader('staging'),
      routePaths: () => ((asked += 1), TEMPLATES),
      now: () => new Date(TO),
    });
    const first = await reads.read(query);
    expect(first).toMatchObject({ fetched_at: TO, group_by: 'path', sample: true });
    expect(first.rows.map((row) => row.key).sort()).toEqual(['/health', '/v1/me', OTHER].sort());
    expect(JSON.stringify(first)).not.toContain('wp-login');
    await reads.read({ ...query, group_by: 'country' });
    // The templates are read once.
    expect(asked).toBe(1);
    expect(PLACEHOLDER_EDGE_SAMPLE.path.some((row) => row.value.includes('?'))).toBe(true);
  });

  test('the placeholder in production: not configured, a 503 marked expected, the kind logged', async () => {
    const warnings: unknown[] = [];
    const reads = createEdgeTrafficReads({
      reader: placeholderEdgeTrafficReader('production'),
      routePaths: () => TEMPLATES,
      logger: { warn: (message, fields) => void warnings.push([message, fields]) },
    });
    const error = await reads.read(query).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemError);
    expect(error).toMatchObject({ code: 'dependency_unavailable', expected: true });
    expect(warnings).toEqual([['edge traffic unavailable', { error: 'not_configured' }]]);
  });

  test('the process reader is the placeholder until MOD-17-OPS-01: not configured in production, the sample elsewhere', async () => {
    const request = { from: new Date(0), to: new Date(1), groupBy: 'status_class' } as const;
    const signal = new AbortController().signal;
    const inProduction = await edgeTrafficReaderFromProcess('production')
      .edgeTraffic(request, signal)
      .catch((e: unknown) => e);
    expect(inProduction).toBeInstanceOf(EdgeTrafficUnavailableError);
    expect(inProduction).toMatchObject({ kind: 'not_configured' });
    expect(await edgeTrafficReaderFromProcess('staging').edgeTraffic(request, signal)).toEqual({
      sample: true,
      rows: PLACEHOLDER_EDGE_SAMPLE.status_class,
    });
  });

  test('Cloudflare slower than the bound: a 503, not expected, and the read is aborted', async () => {
    let signal: AbortSignal | undefined;
    const hanging: EdgeTrafficReader = {
      edgeTraffic: (_request, given) => ((signal = given), new Promise(() => {})),
    };
    const reads = createEdgeTrafficReads({ reader: hanging, routePaths: () => [], timeoutMs: 20 });
    const error = await reads.read(query).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'dependency_unavailable', expected: false });
    expect(signal?.aborted).toBe(true);
  });

  test('an unreachable Cloudflare is a 503; its own error text is never passed on', async () => {
    const reads = createEdgeTrafficReads({
      reader: {
        edgeTraffic: () => Promise.reject(new EdgeTrafficUnavailableError('unreachable')),
      },
      routePaths: () => [],
    });
    const error = await reads.read(query).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'dependency_unavailable', details: {} });
  });
});
