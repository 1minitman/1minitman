import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { readBoundedSettings } from '../config/settings';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import {
  ERROR_SPIKE_TYPE,
  evaluateSlo,
  SLO_BURN_TYPE,
  SLO_SETTINGS,
  type SloSettings,
} from './slo-evaluate';

// P-1089 (TRX-865): `slo.evaluate` on PostgreSQL, as app_worker. Every test runs in a transaction
// that is rolled back, with rollups in a synthetic hour of its own (March 2026, which no other
// suite writes) and a super admin of its own, whose bell rows are the ones counted.

class Rollback {
  constructor(readonly value: unknown) {}
}

/** 03:00 UTC on 3 March 2026, as a minute number: the evaluation's end. */
const END = Date.UTC(2026, 2, 3, 3, 0) / 60_000;
const at = (minute: number) => new Date(minute * 60_000);
const iso = (minute: number) => at(minute).toISOString();

describe.skipIf(!databaseTestsReady)('slo.evaluate on PostgreSQL (P-1089)', () => {
  let database: Database;
  let S: SloSettings;

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    S = await readBoundedSettings(database.sql, SLO_SETTINGS);
  });
  afterAll(async () => {
    await database.close();
  });

  const rolledBack = async <T>(fn: (tx: QuerySql) => Promise<T>): Promise<T> => {
    try {
      await database.sql.begin(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (e) {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    }
    throw new Error('not rolled back');
  };

  const superAdmin = async (tx: QuerySql) => {
    const id = crypto.randomUUID();
    await tx`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${id}, ${`p1089-slo-${id}@example.com`}, 'Synthetic Admin', 'Tester', 'active',
              'not-a-real-hash')`;
    await tx`
      INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
      SELECT ${id}, r.id, 'global' FROM admin_roles r WHERE r.key = 'super_admin'`;
    return id;
  };

  const bell = (tx: QuerySql, admin: string) =>
    tx<{ type: string; priority: number; title: string; link: string; dedupe_key: string }[]>`
      SELECT type, priority, title, link, dedupe_key FROM admin_notifications
       WHERE admin_id = ${admin}::uuid ORDER BY dedupe_key`;

  interface Minute {
    route?: string;
    ok?: number;
    errors?: number;
    limited?: number;
  }
  /** One minute's rollups: `ok` 2xx answers, `errors` 5xx, `limited` 429s, on one route. */
  const put = async (tx: QuerySql, minute: number, m: Minute) => {
    const route = m.route ?? '/v1/p1089/things';
    const row = (cls: number, requests: number, errors: number, limited: number) => tx`
      INSERT INTO api_request_rollups
        (bucket_start, route_key, method, status_class, requests, errors, rate_limited)
      VALUES (${at(minute).toISOString()}::timestamptz, ${route}, 'GET', ${cls}, ${requests},
              ${errors}, ${limited})`;
    if (m.ok) await row(2, m.ok, 0, 0);
    if (m.errors) await row(5, m.errors, m.errors, 0);
    if (m.limited) await row(4, m.limited, 0, m.limited);
  };
  /** `count` minutes ending just before `end`, each the same. */
  const span = async (tx: QuerySql, end: number, count: number, m: Minute) => {
    for (let i = 1; i <= count; i += 1) await put(tx, end - i, m);
  };

  test('the job reads the seeded keys: the ruled values', () => {
    expect(S).toEqual({
      targetPct: 99.9,
      minRequests: 50,
      fastRate: 14.4,
      fastLong: 60,
      fastShort: 5,
      slowRate: 6,
      slowLong: 360,
      slowShort: 30,
      spikeWindow: 5,
      spikeMinRequests: 50,
      spikeRatePct: 2,
      spikeMultiplier: 3,
      spikeBaseline: 60,
    });
  });

  test('fast burn: 1.45% of requests for an hour raises slo.burn fast, priority 1, to the super admins; 1.44% does not', async () => {
    const out = await rolledBack(async (tx) => {
      const admin = await superAdmin(tx);
      await span(tx, END, 60, { ok: 9855, errors: 145 });
      const outcome = await evaluateSlo(tx, S, { now: at(END) });
      return { outcome, bell: [...(await bell(tx, admin))] };
    });
    // The rule first held at the first minute whose windows held any of the hour's errors.
    expect(out.outcome.fast).toBe(iso(END - 59));
    expect(out.outcome.slow).toBe(iso(END - 59));
    expect(out.bell).toEqual([
      {
        type: SLO_BURN_TYPE,
        priority: 1,
        title: 'fast',
        link: '/overview',
        dedupe_key: `slo.burn:fast:${iso(END - 59)}`,
      },
      {
        type: SLO_BURN_TYPE,
        priority: 2,
        title: 'slow',
        link: '/overview',
        dedupe_key: `slo.burn:slow:${iso(END - 59)}`,
      },
    ]);
    const below = await rolledBack(async (tx) => {
      const admin = await superAdmin(tx);
      await span(tx, END, 60, { ok: 9856, errors: 144 });
      const outcome = await evaluateSlo(tx, S, { now: at(END) });
      return { outcome, bell: (await bell(tx, admin)).filter((r) => r.title === 'fast') };
    });
    expect(below.outcome.fast).toBeNull();
    expect(below.bell).toEqual([]);
  });

  test('slow burn alone: 0.61% for six hours raises slo.burn slow at priority 2 and no fast; 0.60% nothing', async () => {
    const out = await rolledBack(async (tx) => {
      const admin = await superAdmin(tx);
      await span(tx, END, 360, { ok: 9939, errors: 61 });
      const outcome = await evaluateSlo(tx, S, { now: at(END) });
      return { outcome, bell: [...(await bell(tx, admin))] };
    });
    expect(out.outcome.fast).toBeNull();
    expect(out.outcome.slow).not.toBeNull();
    expect(out.bell.map((r) => [r.type, r.title, r.priority])).toEqual([
      [SLO_BURN_TYPE, 'slow', 2],
    ]);
    const below = await rolledBack(async (tx) => {
      const admin = await superAdmin(tx);
      await span(tx, END, 360, { ok: 9940, errors: 60 });
      const outcome = await evaluateSlo(tx, S, { now: at(END) });
      return { outcome, bell: [...(await bell(tx, admin))] };
    });
    expect(below.outcome).toMatchObject({ fast: null, slow: null });
    expect(below.bell).toEqual([]);
  });

  test('one alert per episode: later runs add nothing; a minute that clears it starts a new one', async () => {
    const out = await rolledBack(async (tx) => {
      const admin = await superAdmin(tx);
      await span(tx, END, 60, { ok: 9855, errors: 145 });
      const first = await evaluateSlo(tx, S, { now: at(END) });
      const again = await evaluateSlo(tx, S, { now: at(END) });
      const nextMinute = await evaluateSlo(tx, S, { now: at(END + 1) });
      const fastRows = async () => (await bell(tx, admin)).filter((r) => r.title === 'fast').length;
      const afterRepeats = await fastRows();
      // Five quiet minutes clear the short window, then errors again.
      const cleared = await evaluateSlo(tx, S, { now: at(END + 5) });
      await span(tx, END + 10, 5, { ok: 9000, errors: 1000 });
      const second = await evaluateSlo(tx, S, { now: at(END + 10) });
      return { first, again, nextMinute, afterRepeats, cleared, second, total: await fastRows() };
    });
    expect(out.first.notified).toBeGreaterThanOrEqual(2);
    expect(out.again.notified).toBe(0);
    expect(out.nextMinute.fast).toBe(out.first.fast);
    expect(out.nextMinute.notified).toBe(0);
    expect(out.afterRepeats).toBe(1);
    expect(out.cleared.fast).toBeNull();
    expect(out.second.fast).not.toBeNull();
    expect(out.second.fast).not.toBe(out.first.fast);
    expect(out.total).toBe(2);
  });

  test('the probe routes are left out: their 5xx burn nothing; the same 5xx on a member route do (control)', async () => {
    const run = (route: string) =>
      rolledBack(async (tx) => {
        await superAdmin(tx);
        await span(tx, END, 60, { ok: 9855 });
        await span(tx, END, 60, { route, errors: 145 });
        return evaluateSlo(tx, S, { now: at(END) });
      });
    for (const probe of ['/health', '/ready', '/health/worker']) {
      expect({ probe, ...(await run(probe)) }).toMatchObject({ probe, fast: null, spike: null });
    }
    expect((await run('/v1/p1089/other')).fast).not.toBeNull();
  });

  test('the burn floor: 49 requests (429s out) in the long window raise no slo.burn; 50 do', async () => {
    const run = (errors: number, limited: number) =>
      rolledBack(async (tx) => {
        const admin = await superAdmin(tx);
        await put(tx, END - 1, { errors, limited });
        const outcome = await evaluateSlo(tx, S, { now: at(END) });
        return {
          outcome,
          burns: (await bell(tx, admin)).filter((r) => r.type === SLO_BURN_TYPE).length,
        };
      });
    // 49 failed requests and 1,000 429s: the 429s do not count towards the floor.
    const below = await run(49, 1000);
    expect(below.outcome).toMatchObject({ fast: null, slow: null });
    expect(below.burns).toBe(0);
    const at50 = await run(50, 0);
    expect(at50.outcome.fast).not.toBeNull();
    expect(at50.outcome.slow).not.toBeNull();
    expect(at50.burns).toBe(2);
  });

  test('429s leave the denominator: a flood of them does not dilute the 5xx share', async () => {
    const outcome = await rolledBack(async (tx) => {
      await superAdmin(tx);
      await span(tx, END, 60, { ok: 9855, errors: 145, limited: 10_000 });
      return evaluateSlo(tx, S, { now: at(END) });
    });
    expect(outcome.fast).not.toBeNull();
  });

  test('5xx spike: 2 of 50 in five minutes raises api.error_spike, priority 1; 1 of 50 does not; 49 requests never', async () => {
    const run = (perMinute: Minute[]) =>
      rolledBack(async (tx) => {
        const admin = await superAdmin(tx);
        for (const [i, m] of perMinute.entries()) await put(tx, END - 1 - i, m);
        const outcome = await evaluateSlo(tx, S, { now: at(END) });
        return {
          outcome,
          bell: (await bell(tx, admin)).filter((r) => r.type === ERROR_SPIKE_TYPE),
        };
      });
    const fires = await run([
      { ok: 9, errors: 1 },
      { ok: 9, errors: 1 },
      { ok: 10 },
      { ok: 10 },
      { ok: 10 },
    ]);
    expect(fires.bell).toEqual([
      {
        type: ERROR_SPIKE_TYPE,
        priority: 1,
        title: 'fleet',
        link: '/overview',
        dedupe_key: `api.error_spike:${fires.outcome.spike}`,
      },
    ]);
    const atRate = await run([
      { ok: 9, errors: 1 },
      { ok: 10 },
      { ok: 10 },
      { ok: 10 },
      { ok: 10 },
    ]);
    expect(atRate.outcome.spike).toBeNull();
    expect(atRate.bell).toEqual([]);
    const few = await run([
      { errors: 10 },
      { errors: 10 },
      { errors: 10 },
      { errors: 10 },
      { errors: 9 },
    ]);
    expect(few.outcome.spike).toBeNull();
  });

  test('5xx spike over 3x the previous hour: 1.6% after 0.5% fires; 1.5% does not', async () => {
    const run = (lastMinuteErrors: number) =>
      rolledBack(async (tx) => {
        await superAdmin(tx);
        await span(tx, END - 5, 60, { ok: 199, errors: 1 });
        await span(tx, END, 4, { ok: 197, errors: 3 });
        await put(tx, END - 5, { ok: 200 - lastMinuteErrors, errors: lastMinuteErrors });
        return evaluateSlo(tx, S, { now: at(END) });
      });
    expect((await run(4)).spike).not.toBeNull();
    expect((await run(3)).spike).toBeNull();
  });
});
