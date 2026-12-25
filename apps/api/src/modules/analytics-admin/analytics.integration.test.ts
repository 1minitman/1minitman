import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, withAdminTx } from '@1minitman/db';
import {
  BIG_COUNTRY,
  type DomainFixture,
  loadDomainFixture,
  SMALL_COUNTRY,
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
import { adminAnalyticsOver, mountAdminAnalyticsRoutes, readOnlyReader } from './index';

// MOD-18-API-04b (P-0607): the A34 routes end to end on PostgreSQL: the real routes, adapter and
// reads (P-0606) over the domain fixture, read as `app_admin_api` inside the owner's transaction,
// which is rolled back (the fixture is never committed). The answers are the fixture's, worked
// out by hand in P-0606's analytics-domain.test.ts. Every response is walked: no member count of
// 1–9 leaves unsuppressed (rule 12), and no id leaves at all (rule 11).

const ownerUrl = process.env.DATABASE_MIGRATION_URL;

class Rollback extends Error {}

const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const guards: AdminGuards = {
  requireAdmin: () =>
    createMiddleware<AppEnv>(async (c, next) => {
      c.set('admin', { adminId: ADMIN, sessionId: 's' });
      await next();
    }),
  requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
};

const shown = (value: number) => ({ value, suppressed: false });
const SUP = { value: null, suppressed: true };

/** Every member cell shown with 1–9 in `json`, and every key that names an id, as paths. */
const leaks = (json: unknown, at = '$', out: string[] = []): string[] => {
  if (Array.isArray(json)) json.forEach((item, i) => leaks(item, `${at}[${i}]`, out));
  else if (json && typeof json === 'object') {
    const o = json as Record<string, unknown>;
    if (o.suppressed === false && typeof o.value === 'number' && o.value >= 1 && o.value <= 9) {
      out.push(`${at}.value`);
    }
    for (const [key, value] of Object.entries(o)) {
      if (/(^|_)ids?$/.test(key)) out.push(`${at}.${key}`);
      leaks(value, `${at}.${key}`, out);
    }
  }
  return out;
};

describe.skipIf(!ownerUrl)('A34 analytics routes on PostgreSQL, as app_admin_api', () => {
  let owner: Database;
  const run = crypto
    .randomUUID()
    .slice(0, 8)
    .replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
  const seen: Record<string, { status: number; json: unknown }> = {};
  let fixture: DomainFixture;

  beforeAll(async () => {
    owner = createDatabase({ url: ownerUrl ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    try {
      await withAdminTx(owner, async (tx) => {
        fixture = await loadDomainFixture(tx, run);
        await tx.execute(sql`SET LOCAL ROLE app_admin_api`);
        const scopesByHeader: Record<string, Scope[]> = {
          big: [{ kind: 'country', value: BIG_COUNTRY }],
          both: [
            { kind: 'country', value: BIG_COUNTRY },
            { kind: 'country', value: SMALL_COUNTRY },
          ],
          city: [{ kind: 'city', value: String(fixture.cityId) }],
          queue: [{ kind: 'queue', value: 'reports' }],
        };
        let current: Scope[] = [];
        const app = createRouter();
        app.use('*', requestContext(createLogger('error')));
        app.onError(errorHandler);
        const admin = createRouter().basePath('/admin/v1') as Router;
        mountAdminAnalyticsRoutes(admin, {
          guards,
          scopesOf: () => Promise.resolve(current),
          analytics: adminAnalyticsOver((fn) => fn(tx)),
        });
        app.route('/', admin);
        const cohort = `from=${fixture.cohortDay}&to=${fixture.cohortDay}`;
        const week = `from=${fixture.cohortDay}&to=${fixture.day(6)}`;
        const request = async (name: string, who: string, path: string) => {
          current = scopesByHeader[who]!;
          const res = await app.request(path);
          seen[name] = { status: res.status, json: await res.json() };
        };
        await request('funnel', 'big', `/admin/v1/analytics/funnel?${cohort}`);
        await request('funnelCity', 'city', `/admin/v1/analytics/funnel?${cohort}&within_days=30`);
        await request('funnelQueue', 'queue', `/admin/v1/analytics/funnel?${cohort}`);
        await request(
          'funnelAndroid',
          'big',
          `/admin/v1/analytics/funnel?${cohort}&platform=android`,
        );
        await request('retention', 'big', `/admin/v1/analytics/retention?${cohort}&periods=4`);
        await request('matching', 'big', `/admin/v1/analytics/matching?${week}`);
        await request(
          'matchingSmall',
          'both',
          `/admin/v1/analytics/matching?${week}&country=${SMALL_COUNTRY}`,
        );
        await request('safety', 'big', `/admin/v1/analytics/safety?${week}`);
        await request(
          'safetySmall',
          'both',
          `/admin/v1/analytics/safety?${week}&country=${SMALL_COUNTRY}`,
        );
        await request('markets', 'both', `/admin/v1/analytics/markets?${week}`);
        await request('marketsQueue', 'queue', `/admin/v1/analytics/markets?${week}`);
        // P-1001 (TRX-777): the keys take effect, set as the owner inside this rolled-back tx.
        const setKey = async (key: string, value: string) => {
          await tx.execute(sql`RESET ROLE`);
          await tx.execute(
            sql`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${key}`,
          );
          await tx.execute(sql`SET LOCAL ROLE app_admin_api`);
        };
        await setKey('analytics.funnel_windows_days', '[30]');
        await request('funnelOff', 'big', `/admin/v1/analytics/funnel?${cohort}&within_days=7`);
        await request('funnelOn', 'big', `/admin/v1/analytics/funnel?${cohort}&within_days=30`);
        await setKey('analytics.min_cell_size', '100');
        await request('marketsAt100', 'both', `/admin/v1/analytics/markets?${week}`);
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });
  afterAll(async () => {
    await owner.close();
  });

  test('every tab answers 200', () => {
    expect(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.status]))).toEqual({
      funnel: 200,
      funnelCity: 200,
      funnelQueue: 200,
      funnelAndroid: 200,
      retention: 200,
      matching: 200,
      matchingSmall: 200,
      safety: 200,
      safetySmall: 200,
      markets: 200,
      marketsQueue: 200,
      // P-1001: the key cases (funnelOff is the window turned off).
      funnelOff: 422,
      funnelOn: 200,
      marketsAt100: 200,
    });
  });

  test('rules 11 and 12 on every answer: no member count of 1–9 shown, no id', () => {
    for (const [name, { json }] of Object.entries(seen)) {
      // A refusal carries no cells, only the problem (and its request id).
      if (name === 'funnelOff') continue;
      expect({ name, leaks: leaks(json) }).toEqual({ name, leaks: [] });
    }
  });

  test('funnel: the XC cohort within 30 days, as P-0606 counts it', () => {
    const json = seen.funnel!.json as { total: { members: unknown }[] };
    expect(json.total.map((s) => s.members)).toEqual([
      shown(20),
      shown(18),
      shown(16),
      shown(14),
      shown(12),
      shown(10),
      SUP,
    ]);
  });

  test('filters narrow within the grants: platform, and country on safety', () => {
    // XC's first devices: Android for 12–17, six members, so suppressed.
    const android = seen.funnelAndroid!.json as { total: { members: unknown }[] };
    expect(android.total[0]!.members).toEqual(SUP);
    // XD alone: three active members, so its per-1,000 rates are suppressed too.
    expect(seen.safetySmall!.json).toMatchObject({
      active_members: SUP,
      reports_per_1000_active: { suppressed: true },
    });
  });

  test('scope: a city grant reads its city; a queue grant reads nothing', () => {
    const city = seen.funnelCity!.json as { total: { members: unknown }[] };
    expect(city.total[0]!.members).toEqual(shown(10));
    const queue = seen.funnelQueue!.json as { total: { members: unknown }[] };
    expect(queue.total.map((s) => s.members)).toEqual(Array(7).fill(shown(0)));
    expect(seen.marketsQueue!.json).toMatchObject({ rows: [] });
  });

  test('retention, matching and safety: the XC answers', () => {
    expect((seen.retention!.json as { rows: unknown[] }).rows[0]).toMatchObject({
      cohort: fixture.cohortDay,
      size: shown(20),
    });
    expect(seen.matching!.json).toMatchObject({
      match_rate: { numerator: 7, denominator: 22, rate: 0.3182, suppressed: false },
      keep_talking_rate: { suppressed: true },
    });
    // `country` narrows within the grants: XD alone has one match between two members.
    expect(seen.matchingSmall!.json).toMatchObject({
      maybe_share: { suppressed: true },
      match_rate: { numerator: 1, denominator: 0, rate: null, suppressed: false },
    });
    // P-0958 (DEC-046): active = members last active in the range, 13 (the events would give 15).
    expect(seen.safety!.json).toMatchObject({
      active_members: shown(13),
      reports_per_1000_active: { numerator: 13, denominator: 13, rate: 1000 },
      restriction_rate: { suppressed: true },
    });
  });

  test('markets: two countries; XD suppressed and the totals that would reveal it withheld', () => {
    const json = seen.markets!.json as {
      rows: { country: string; signups: unknown }[];
      total: Record<string, unknown>;
    };
    expect(json.rows.map((r) => [r.country, r.signups])).toEqual([
      [BIG_COUNTRY, shown(20)],
      [SMALL_COUNTRY, SUP],
    ]);
    expect(json.total).toMatchObject({ signups: null, active: null, matches: 8 });
  });

  test('analytics.funnel_windows_days narrows the windows: 7 turned off is 422, 30 still answers (P-1001)', () => {
    expect(seen.funnelOff!.status).toBe(422);
    expect(JSON.stringify(seen.funnelOff!.json)).toContain('within_days');
    expect(seen.funnelOn!.status).toBe(200);
  });

  test('analytics.min_cell_size 100: no member count of 1–99 is shown in the markets read (P-1001)', () => {
    const values = (json: unknown) =>
      [...JSON.stringify(json).matchAll(/"value":(\d+)/g)].map((m) => Number(m[1]));
    expect(seen.marketsAt100!.status).toBe(200);
    // At 10 the fixture shows counts of 10 or more; at 100 only zeros remain shown.
    expect(values(seen.markets!.json).some((v) => v >= 10)).toBe(true);
    expect(values(seen.marketsAt100!.json).filter((v) => v > 0)).toEqual([]);
  });

  test('the production reader is read-only: a write inside it fails (25006)', async () => {
    const write = readOnlyReader(owner)((tx) =>
      tx.execute(sql`UPDATE countries SET name_key = name_key WHERE false`),
    );
    await expect(write).rejects.toMatchObject({ cause: { code: '25006' } });
  });
});
