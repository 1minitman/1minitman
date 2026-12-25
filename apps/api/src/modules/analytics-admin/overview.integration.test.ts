import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { isMetricId, type AdminOverview } from '@1minitman/contracts';
import { createDatabase, type Database, withAdminTx } from '@1minitman/db';
import {
  type AnalyticsFixture,
  FIXTURE_COUNTRY,
  loadAnalyticsFixture,
  OTHER_COUNTRY,
  refreshAnalyticsViews,
} from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import type { Scope } from '../admin-access';
import { mountOverviewRoutes } from './index';

// MOD-18-API-03 (P-0970, TRX-745; plan §8 task 8: "tile values equal fixture answers; permission
// filtering proven"): `GET /admin/v1/overview` end to end on PostgreSQL over the view fixture
// (P-0596), read as `app_admin_api` inside the owner's transaction, which is rolled back. The
// queue stores and the approvals engine are the other modules' (their own tests count them): here
// they answer fixed figures, so the test shows each reaches its tile only under its permission.

const ownerUrl = process.env.DATABASE_MIGRATION_URL;
class Rollback extends Error {}
const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const AS_OF = '2026-12-24T08:00:00.000Z';

const guards: AdminGuards = {
  requireAdmin: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('admin', { adminId: ADMIN, sessionId: 's' });
      await next();
    }),
  requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
};

type Tile = AdminOverview['tiles'][number];
const tileOf = (body: AdminOverview, id: string): Tile | undefined =>
  body.tiles.find((t) => t.id === id);

describe.skipIf(!ownerUrl)('the A33 overview on PostgreSQL, as app_admin_api (P-0970)', () => {
  let owner: Database;
  let fixture: AnalyticsFixture;
  const seen: Record<string, { status: number; body: AdminOverview }> = {};
  const run = crypto
    .randomUUID()
    .slice(0, 8)
    .replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);

  beforeAll(async () => {
    owner = createDatabase({ url: ownerUrl ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    try {
      await withAdminTx(owner, async (tx) => {
        fixture = await loadAnalyticsFixture(tx, run);
        await refreshAnalyticsViews(tx);
        await tx.execute(sql`
          INSERT INTO stats_view_refreshes (view_name, refreshed_at)
          SELECT v, ${AS_OF}::timestamptz
            FROM unnest(ARRAY['mv_admin_daily_kpis', 'mv_admin_daily_kpis_by_country',
                              'mv_revenue_daily', 'mv_moderation_sla']) AS v
          ON CONFLICT (view_name) DO UPDATE SET refreshed_at = EXCLUDED.refreshed_at`);
        await tx.execute(sql`SET LOCAL ROLE app_admin_api`);
        let grants: Record<string, Scope[]> = {};
        const app = createRouter();
        app.use('*', requestContext(createLogger('error')));
        app.onError(errorHandler);
        const admin = createRouter().basePath('/admin/v1') as Router;
        mountOverviewRoutes(admin, {
          guards,
          overview: {
            reader: (fn) => fn(tx),
            scopesOf: (_id, permission) => Promise.resolve(grants[permission] ?? []),
            queues: {
              badges: () => Promise.resolve({ open: 7, overdue: 2 }),
              reports: () => Promise.resolve({ open: 5, overdue: 1 }),
              escalations: () => Promise.resolve({ open: 3, overdue: 0 }),
            },
            approvalsWaiting: () => Promise.resolve(4),
          },
        });
        app.route('/', admin);
        const range = `from=${fixture.dayA}&to=${fixture.dayB}`;
        const request = async (name: string, who: Record<string, Scope[]>, query: string) => {
          grants = who;
          const res = await app.request(`/admin/v1/overview?${query}`);
          seen[name] = { status: res.status, body: (await res.json()) as AdminOverview };
        };
        const global: Scope[] = [{ kind: 'global', value: null }];
        await request(
          'xa',
          { 'analytics.read': [{ kind: 'country', value: FIXTURE_COUNTRY }] },
          range,
        );
        await request(
          'xb',
          { 'analytics.read': [{ kind: 'country', value: OTHER_COUNTRY }] },
          range,
        );
        await request(
          'xbOutside',
          { 'analytics.read': [{ kind: 'country', value: FIXTURE_COUNTRY }] },
          `${range}&country=${OTHER_COUNTRY}`,
        );
        await request(
          'globalXa',
          { 'analytics.read': global },
          `${range}&country=${FIXTURE_COUNTRY}`,
        );
        await request('global', { 'analytics.read': global }, `${range}&interval=week`);
        await request('city', { 'analytics.read': [{ kind: 'city', value: '1' }] }, range);
        await request(
          'queues',
          {
            'badges.review': global,
            'reports.read': [{ kind: 'country', value: 'NG' }],
            'cases.read': [{ kind: 'country', value: 'NG' }],
            'safety.escalations': global,
            'approvals.decide': global,
          },
          range,
        );
        await request('desk', { 'cases.read': global, 'roles.read': global }, range);
        // Role drift counts every member: a country-scoped roles.read does not show it.
        await request('driftScoped', { 'roles.read': [{ kind: 'country', value: 'NG' }] }, range);
        // A range whose previous period starts before the views' 90 days: no comparison.
        const day = (back: number) =>
          new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
        await request('edge', { 'analytics.read': global }, `from=${day(60)}&to=${day(0)}`);
        await request('tooLong', { 'analytics.read': global }, `from=2026-01-01&to=2026-12-01`);
        // P-1001 (review of #987): rule 12's threshold is `analytics.min_cell_size`. At 20, XB's
        // DAU 11 and MAU 12 are suppressed too; the rollback below puts the key back.
        await tx.execute(sql`RESET ROLE`);
        await tx.execute(
          sql`UPDATE remote_config SET value = '20'::jsonb WHERE key = 'analytics.min_cell_size'`,
        );
        await tx.execute(sql`SET LOCAL ROLE app_admin_api`);
        await request(
          'xbAt20',
          { 'analytics.read': [{ kind: 'country', value: OTHER_COUNTRY }] },
          range,
        );
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });
  afterAll(async () => {
    await owner.close();
  });

  test('XA (country grant): the by-country view’s answers; members 1–9 suppressed (rule 12)', () => {
    const { status, body } = seen.xa!;
    expect(status).toBe(200);
    expect(tileOf(body, 'signup')).toMatchObject({ value: null, suppressed: true, as_of: AS_OF });
    expect(tileOf(body, 'verified')).toMatchObject({ value: null, suppressed: true });
    // Kind `match` only (GAP-MOD18-06), the maybe on its own tile.
    expect(tileOf(body, 'matches')).toMatchObject({ value: 2, suppressed: false });
    expect(tileOf(body, 'maybe_matches')).toMatchObject({ value: 1, suppressed: false });
    // The by-country view has no onboarding or intros-started figure.
    expect(tileOf(body, 'onboarded')).toMatchObject({ all_markets_only: true, value: null });
    expect(tileOf(body, 'intros_started')).toMatchObject({ all_markets_only: true });
    // DAU on dayB (member 1) and MAU (members 1 and 2): under 10, suppressed.
    expect(tileOf(body, 'dau')).toMatchObject({ value: null, suppressed: true, as_of: null });
    expect(tileOf(body, 'mau')).toMatchObject({ value: null, suppressed: true });
    // Without a global grant: no revenue, no queues, no access tiles (rule 13: absent).
    expect(body.tiles.map((t) => t.id).sort()).toEqual(
      [
        'dau',
        'intros_completed',
        'intros_started',
        'mau',
        'matches',
        'maybe_matches',
        'messages_sent',
        'onboarded',
        'signup',
        'verified',
      ].sort(),
    );
    expect(body.charts.map((c) => c.id)).toEqual(['signups_vs_verified']);
  });

  test('XB: a figure of 10 or more shows (DAU 11 on dayA, MAU 12)', () => {
    const { body } = seen.xb!;
    const dau = tileOf(body, 'dau')!;
    expect(dau.series).toContainEqual({ start: fixture.dayA, value: 11, suppressed: false });
    expect(tileOf(body, 'mau')).toMatchObject({ value: 12, suppressed: false });
  });

  test('analytics.min_cell_size 20: the 10–19 figures XB shows at 10 are suppressed (P-1001)', () => {
    const { body } = seen.xbAt20!;
    const dau = tileOf(body, 'dau')!;
    expect(dau.series).toContainEqual({ start: fixture.dayA, value: null, suppressed: true });
    expect(tileOf(body, 'mau')).toMatchObject({ value: null, suppressed: true });
  });

  test('a country outside the admin’s scope is 404; a range over 90 days is 422 (rule 15)', () => {
    expect(seen.xbOutside!.status).toBe(404);
    expect(seen.tooLong!.status).toBe(422);
  });

  test('a global admin choosing XA: XA’s figures; revenue shows "All markets only"', () => {
    const { body } = seen.globalXa!;
    expect(tileOf(body, 'matches')).toMatchObject({ value: 2 });
    for (const id of ['gross_revenue', 'black_badge_fees', 'refunds']) {
      expect(tileOf(body, id)).toMatchObject({ all_markets_only: true, value: null });
    }
    expect(tileOf(body, 'disputes_open')).toMatchObject({ link: '/revenue/disputes' });
  });

  test('rule 16: a global admin, all markets by week: every growth and revenue tile, with series and as_of', () => {
    const { body } = seen.global!;
    for (const id of ['signup', 'onboarded', 'verified', 'intros_started', 'gross_revenue']) {
      const tile = tileOf(body, id)!;
      expect({ id, all: tile.all_markets_only, asOf: tile.as_of }).toEqual({
        id,
        all: false,
        asOf: AS_OF,
      });
      expect(tile.series!.every((p) => new Date(`${p.start}T00:00:00Z`).getUTCDay() === 1)).toBe(
        true,
      );
    }
    // The fixture's 9.99 and 19.99 are in the all-markets gross (the database is shared).
    expect(tileOf(body, 'gross_revenue')!.value!).toBeGreaterThanOrEqual(2998);
    // DAU's series is per day only.
    expect(tileOf(body, 'dau')!.series).toBeNull();
    expect(body.charts.map((c) => c.id).sort()).toEqual([
      'gross_revenue_by_product',
      'signups_vs_verified',
    ]);
  });

  test('the comparison is the previous period, null once it starts before the views’ 90 days', () => {
    // The fixture's range (dayA−10 … dayB−5 days ago) has its previous period inside the views.
    expect(tileOf(seen.global!.body, 'signup')!.comparison).not.toBeNull();
    // 61 days ending today: the previous 61 start 122 days back.
    for (const id of ['signup', 'matches', 'gross_revenue']) {
      expect({ id, comparison: tileOf(seen.edge!.body, id)!.comparison }).toEqual({
        id,
        comparison: null,
      });
    }
    // DAU and MAU read events, kept 13 months: their comparison stays.
    expect(tileOf(seen.edge!.body, 'mau')!.comparison).not.toBeNull();
  });

  test('a city grant names no country: the growth tiles show "All markets only"', () => {
    const { body } = seen.city!;
    expect(body.tiles.length).toBe(10);
    expect(body.tiles.every((t) => t.all_markets_only && t.value === null)).toBe(true);
  });

  test('queue tiles: each only under its own permission, counted by its store; SLA is global only', () => {
    const { body } = seen.queues!;
    expect(tileOf(body, 'verifications_pending')).toMatchObject({
      value: 7,
      overdue: 2,
      link: '/safety/badges',
    });
    expect(tileOf(body, 'reports_open')).toMatchObject({ value: 5, overdue: 1 });
    expect(tileOf(body, 'escalations_open')).toMatchObject({ value: 3, link: '/safety/desk' });
    expect(tileOf(body, 'approvals_waiting')).toMatchObject({ value: 4 });
    expect(tileOf(body, 'moderation_sla')).toMatchObject({ all_markets_only: true });
    expect(tileOf(body, 'signup')).toBeUndefined();
    expect(body.charts).toEqual([]);
    const desk = seen.desk!.body;
    expect(tileOf(desk, 'moderation_sla')).toMatchObject({ all_markets_only: false, as_of: AS_OF });
    expect(tileOf(desk, 'role_drift')).toMatchObject({ link: '/revenue/drift' });
    expect(desk.tiles.map((t) => t.id).sort()).toEqual(['moderation_sla', 'role_drift']);
    expect(seen.driftScoped!.body.tiles).toEqual([]);
  });

  test('rule 11: no answer carries an id: no UUID anywhere in any 200 response', () => {
    const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const found: string[] = [];
    const walk = (node: unknown, at: string) => {
      if (typeof node === 'string' && UUID.test(node)) found.push(at);
      else if (Array.isArray(node)) node.forEach((x, i) => walk(x, `${at}[${i}]`));
      else if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) walk(v, `${at}.${k}`);
      }
    };
    // The answers; a problem body's request_id is the request's correlation id, not data.
    const answers = Object.entries(seen).filter(([, r]) => r.status === 200);
    for (const [name, { body }] of answers) walk(body, name);
    expect(answers.length).toBeGreaterThan(5);
    expect(found).toEqual([]);
  });

  test('every tile and chart names a registered definition (rule 17)', () => {
    for (const { body } of Object.values(seen)) {
      for (const tile of body.tiles ?? []) {
        expect(isMetricId(tile.definition_id)).toBe(true);
        expect(tile.definition_id).toBe(tile.id);
      }
      for (const chart of body.charts ?? []) {
        expect(chart.definition_ids.every(isMetricId)).toBe(true);
      }
    }
  });
});
