import { describe, expect, test } from 'bun:test';
import { METRICS } from '@1minitman/contracts';
import { ADMIN_PERMISSION_EXTENSION } from '@1minitman/contracts/routes';
import { createMiddleware } from 'hono/factory';
import { buildOpenApiDocument } from '../../app';
import type { AdminGuards } from '../../platform/auth/admin';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { testAppDeps } from '../../platform/observability/test-support';
import type { Scope } from '../admin-access';
import { ANALYTICS_READ, mountAdminAnalyticsRoutes, type AdminAnalytics } from './index';

// MOD-18-API-04b (P-0607): the A34 routes over stub guards and a stub service (the reads, the
// fixture and `app_admin_api` are analytics.integration.test.ts's): the permission, the scopes
// handed on, rule 15's 422, the 503 without a service; and, from the admin document, that every
// count of members an analytics response can carry is a cell (rule 12; coordinator, 16 Dec 2026).

const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const guards: AdminGuards = {
  requireAdmin: (permission, options) =>
    createMiddleware<AppEnv>(async (c, next) => {
      if (c.req.header('x-test-deny') === permission) return problemResponse(c, 'permission');
      if (options?.scoped !== true) return problemResponse(c, 'permission');
      c.set('admin', { adminId: ADMIN, sessionId: 's' });
      await next();
    }),
  requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const cell = { value: 0, suppressed: false };
const rate = { numerator: 0, denominator: 0, rate: null, suppressed: false };
const recording = () => {
  const calls: { read: string; scopes: Scope[]; query: unknown }[] = [];
  const log = (read: string) => (scopes: Scope[], query: unknown) => {
    calls.push({ read, scopes, query });
  };
  const analytics: AdminAnalytics = {
    funnel: (s, q) => (log('funnel')(s, q), Promise.resolve({ segments: [], total: [] })),
    retention: (s, q) => (log('retention')(s, q), Promise.resolve({ rows: [] })),
    matching: (s, q) => (
      log('matching')(s, q),
      Promise.resolve({
        match_rate: rate,
        maybe_share: rate,
        intro_start_rate: rate,
        intro_completion: rate,
        keep_talking_rate: rate,
        expired_intro_rate: rate,
      })
    ),
    safety: (s, q) => (
      log('safety')(s, q),
      Promise.resolve({
        active_members: cell,
        reports_per_1000_active: rate,
        fake_or_scam_reports_per_1000_active: rate,
        report_sla_compliance: rate,
        under_one_hour_compliance: rate,
        escalation_acknowledge: {
          median_seconds: null,
          acknowledged: 0,
          open: 0,
          suppressed: false,
        },
        blocks_per_1000_active: rate,
        restriction_rate: rate,
        appeal_overturn_rate: rate,
      })
    ),
    markets: (s, q) => (
      log('markets')(s, q),
      Promise.resolve({
        rows: [],
        total: {
          signups: cell,
          verified: cell,
          matches: 0,
          active: cell,
          reports_per_1000_active: rate,
          paid: cell,
        },
      })
    ),
  };
  return { analytics, calls };
};

const QUEUE_ONLY: Scope[] = [{ kind: 'queue', value: 'reports' }];
const appWith = (analytics?: AdminAnalytics, scopes: Scope[] = QUEUE_ONLY) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const admin = createRouter().basePath('/admin/v1') as Router;
  mountAdminAnalyticsRoutes(admin, {
    guards,
    scopesOf: (_adminId, permission) =>
      Promise.resolve(permission === ANALYTICS_READ ? scopes : []),
    ...(analytics ? { analytics } : {}),
  });
  app.route('/', admin);
  return app as unknown as Router;
};

const RANGE = 'from=2026-11-01&to=2026-11-30';

describe('the A34 analytics routes', () => {
  test('each tab reads with the admin’s analytics.read scopes, as given', async () => {
    const { analytics, calls } = recording();
    const app = appWith(analytics);
    for (const path of [
      `/admin/v1/analytics/funnel?${RANGE}&within_days=7&breakdown=platform`,
      `/admin/v1/analytics/retention?${RANGE}&cohort=month&metric=verified&periods=3`,
      `/admin/v1/analytics/matching?${RANGE}&country=NG`,
      `/admin/v1/analytics/safety?${RANGE}`,
      `/admin/v1/analytics/markets?${RANGE}`,
    ]) {
      expect({ path, status: (await app.request(path)).status }).toEqual({ path, status: 200 });
    }
    expect(calls.map((c) => c.read)).toEqual([
      'funnel',
      'retention',
      'matching',
      'safety',
      'markets',
    ]);
    expect(calls.every((c) => c.scopes === QUEUE_ONLY)).toBe(true);
    expect(calls[0]!.query).toMatchObject({ within_days: 7, breakdown: 'platform' });
    expect(calls[1]!.query).toMatchObject({ cohort: 'month', metric: 'verified', periods: 3 });
    expect(calls[2]!.query).toMatchObject({ country: 'NG' });
  });

  test('the metric definitions: every registered metric with its key, under analytics.read', async () => {
    const app = appWith(recording().analytics);
    const res = await app.request('/admin/v1/analytics/definitions');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Record<string, unknown>[] };
    expect(body.items.length).toBe(METRICS.length);
    expect(body.items.find((m) => m.id === 'mau')).toEqual({
      id: 'mau',
      area: 'growth',
      unit: 'count',
      member_count: true,
      source: 'analytics_events',
      i18n_key: 'admin.metric.mau',
    });
    // No member data: it needs no analytics service, and a queue-only grant reads it all.
    expect((await appWith(undefined).request('/admin/v1/analytics/definitions')).status).toBe(200);
    const denied = await app.request('/admin/v1/analytics/definitions', {
      headers: { 'x-test-deny': ANALYTICS_READ },
    });
    expect(denied.status).toBe(403);
  });

  test('without analytics.read: 403 permission', async () => {
    const res = await appWith(recording().analytics).request(
      `/admin/v1/analytics/markets?${RANGE}`,
      { headers: { 'x-test-deny': ANALYTICS_READ } },
    );
    expect(res.status).toBe(403);
  });

  test('rule 15: longer than 90 days, backwards, or not a real date is 422 validation', async () => {
    const { analytics, calls } = recording();
    const app = appWith(analytics);
    for (const query of [
      'from=2026-01-01&to=2026-04-01', // 91 days
      'from=2026-02-02&to=2026-02-01',
      'from=2026-02-28&to=2026-02-30',
      // 2026 is not a leap year: Date.parse rolls the 29th to 1 March; the route refuses it.
      'from=2026-02-29&to=2026-03-02',
      'from=2026-02-27&to=2026-02-29',
      'from=2026-02-01',
    ]) {
      const res = await app.request(`/admin/v1/analytics/safety?${query}`);
      expect({ query, status: res.status }).toEqual({ query, status: 422 });
    }
    expect((await app.request(`/admin/v1/analytics/funnel?${RANGE}&within_days=14`)).status).toBe(
      422,
    );
    expect(
      (await app.request(`/admin/v1/analytics/retention?${RANGE}&cohort=month&periods=4`)).status,
    ).toBe(422);
    expect(
      (await app.request(`/admin/v1/analytics/retention?${RANGE}&cohort=week&periods=14`)).status,
    ).toBe(422);
    expect(
      (await app.request('/admin/v1/analytics/markets?from=2026-01-01&to=2026-03-31')).status,
    ).toBe(200); // exactly 90 days
    expect(calls.map((c) => c.read)).toEqual(['markets']);
  });

  test('without a service: 503 dependency_unavailable', async () => {
    expect((await appWith().request(`/admin/v1/analytics/funnel?${RANGE}`)).status).toBe(503);
  });
});

/** A schema node of the admin document, only the fields walked here. */
interface Node {
  $ref?: string;
  type?: string | string[];
  properties?: Record<string, Node>;
  items?: Node;
  anyOf?: Node[];
  oneOf?: Node[];
  allOf?: Node[];
}

/** Integers an analytics response may carry bare: counts of events, and an index. Never members. */
const EVENT_COUNTS = new Set(['matches', 'acknowledged', 'open', 'n']);
const CELLS = new Set([
  '#/components/schemas/AnalyticsMemberCell',
  '#/components/schemas/AnalyticsRateCell',
]);

describe('rule 12 on the route level: every member count comes through analytics-cells', () => {
  const doc = buildOpenApiDocument(testAppDeps(), 'admin') as unknown as {
    paths: Record<
      string,
      Record<string, { responses: Record<string, { content?: Record<string, { schema: Node }> }> }>
    >;
    components: { schemas: Record<string, Node> };
  };
  const resolve = (node: Node): Node =>
    node.$ref && !CELLS.has(node.$ref)
      ? resolve(doc.components.schemas[node.$ref.split('/').pop()!]!)
      : node;
  /** Every bare integer under `node`, as a path, stopping at a cell. */
  const bareIntegers = (node: Node, at: string, out: string[]): string[] => {
    if (node.$ref && CELLS.has(node.$ref)) return out;
    const n = resolve(node);
    const types = Array.isArray(n.type) ? n.type : n.type ? [n.type] : [];
    if (types.includes('integer')) out.push(at);
    for (const [key, child] of Object.entries(n.properties ?? {})) {
      bareIntegers(child, `${at}.${key}`, out);
    }
    if (n.items) bareIntegers(n.items, `${at}[]`, out);
    for (const child of [...(n.anyOf ?? []), ...(n.oneOf ?? []), ...(n.allOf ?? [])]) {
      bareIntegers(child, at, out);
    }
    return out;
  };
  // A34's saved reports and schedules (P-0955), its exports (P-0965) and the metric definitions
  // (P-0957) share the prefix but are not metric tabs: they answer report, calendar and registry
  // fields, never a count, and have their own tests.
  const NOT_TABS =
    /^\/admin\/v1\/analytics\/(reports|schedules|exports|definitions|installs)(\/|$)/;
  const tabs = Object.keys(doc.paths).filter(
    (path) => path.startsWith('/admin/v1/analytics/') && !NOT_TABS.test(path),
  );

  test('the five A34 tabs are in the admin document, read-only, under analytics.read', () => {
    expect(tabs.sort()).toEqual([
      '/admin/v1/analytics/funnel',
      '/admin/v1/analytics/markets',
      '/admin/v1/analytics/matching',
      '/admin/v1/analytics/retention',
      '/admin/v1/analytics/safety',
    ]);
    for (const path of tabs) {
      expect(Object.keys(doc.paths[path]!)).toEqual(['get']);
      expect(
        (doc.paths[path]!.get as unknown as Record<string, unknown>)[ADMIN_PERMISSION_EXTENSION],
      ).toBe(ANALYTICS_READ);
    }
  });

  test('a bare integer in any tab’s answer is a named count of events, never of members', () => {
    for (const path of tabs) {
      const schema = doc.paths[path]!.get!.responses['200']!.content!['application/json']!.schema;
      const bare = bareIntegers(schema, path, []);
      expect({
        path,
        members: bare.filter((at) => !EVENT_COUNTS.has(at.split('.').pop()!)),
      }).toEqual({ path, members: [] });
    }
  });

  test('the walk sees a bare member count when one is there', () => {
    const planted: Node = {
      type: 'object',
      properties: {
        signups: { type: 'integer' },
        ok: { $ref: '#/components/schemas/AnalyticsMemberCell' },
      },
    };
    expect(bareIntegers(planted, 'x', [])).toEqual(['x.signups']);
  });
});
