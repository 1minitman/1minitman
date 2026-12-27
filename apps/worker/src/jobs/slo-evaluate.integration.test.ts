import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type QuerySql } from '@1minitman/db';
import { readBoundedSettings } from '../config/settings';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { DECK_ROUTE_KEY } from '../platform/probe-routes';
import { recordingLogger } from '../platform/test-support';
import {
  ERROR_SPIKE_TYPE,
  evaluateLatency,
  evaluateSlo,
  LATENCY_SETTINGS,
  LATENCY_TYPE,
  SLO_BURN_TYPE,
  SLO_SETTINGS,
  sloEvaluate,
  type LatencySettings,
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
  let L: LatencySettings;

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    S = await readBoundedSettings(database.sql, SLO_SETTINGS);
    L = await readBoundedSettings(database.sql, LATENCY_SETTINGS);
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

  // P-1099 (TRX-873): the latency SLO, `api.latency`.
  interface Slow {
    route?: string;
    method?: string;
    p95: number;
    requests?: number;
    platform?: string;
  }
  /** One minute's rollup row of a route with this p95. */
  const timed = (tx: QuerySql, minute: number, m: Slow) => tx`
    INSERT INTO api_request_rollups
      (bucket_start, route_key, method, status_class, platform, requests, p95_ms)
    VALUES (${at(minute).toISOString()}::timestamptz, ${m.route ?? '/v1/p1099/read'},
            ${m.method ?? 'GET'}, 2, ${m.platform ?? 'ios'}, ${m.requests ?? 10}, ${m.p95})`;
  /** `count` minutes ending just before `end`, each the same. */
  const slowSpan = async (tx: QuerySql, end: number, count: number, m: Slow) => {
    for (let i = 1; i <= count; i += 1) await timed(tx, end - i, m);
  };
  const latencyRun = (fill: (tx: QuerySql) => Promise<unknown>, end = END) =>
    rolledBack(async (tx) => {
      const admin = await superAdmin(tx);
      await fill(tx);
      const outcome = await evaluateLatency(tx, L, { now: at(end) });
      return {
        outcome,
        bell: (await bell(tx, admin)).filter((r) => r.type === LATENCY_TYPE),
      };
    });

  test('latency: the job reads the seeded keys, the ruled values', () => {
    expect(L).toEqual({
      readMs: 200,
      writeMs: 400,
      deckMs: 300,
      defaultMs: 1000,
      window: 15,
      minRequests: 50,
    });
  });

  test('latency: the deck at 301 ms for 15 minutes raises api.latency, priority 1, titled by method and route; 300 does not', async () => {
    const over = await latencyRun((tx) =>
      slowSpan(tx, END, 15, { route: DECK_ROUTE_KEY, p95: 301 }),
    );
    const key = `GET ${DECK_ROUTE_KEY}`;
    // The rule first held once all 15 minutes of the window had traffic: at END.
    expect(over.outcome.routes).toEqual([{ route: key, episode: iso(END) }]);
    expect(over.bell).toEqual([
      {
        type: LATENCY_TYPE,
        priority: 1,
        title: key,
        link: '/overview',
        dedupe_key: `api.latency:${key}:${iso(END)}`,
      },
    ]);
    const at300 = await latencyRun((tx) =>
      slowSpan(tx, END, 15, { route: DECK_ROUTE_KEY, p95: 300 }),
    );
    expect(at300.outcome.routes).toEqual([]);
    expect(at300.bell).toEqual([]);
  });

  test('latency budgets: a read at 201 fires, 200 not; a write at 401 fires, 400 not', async () => {
    const run = async (method: string, p95: number) =>
      (await latencyRun((tx) => slowSpan(tx, END, 15, { route: '/v1/p1099/x', method, p95 })))
        .outcome.routes.length;
    expect(await run('GET', 201)).toBe(1);
    expect(await run('GET', 200)).toBe(0);
    expect(await run('POST', 401)).toBe(1);
    expect(await run('POST', 400)).toBe(0);
    expect(await run('PATCH', 401)).toBe(1);
  });

  test('latency: a minute`s p95 is the largest of its platform rows (control: each row alone under)', async () => {
    const merged = await latencyRun(async (tx) => {
      await slowSpan(tx, END, 15, { p95: 150, platform: 'ios' });
      await slowSpan(tx, END, 15, { p95: 250, platform: 'android' });
    });
    expect(merged.outcome.routes.map((r) => r.route)).toEqual(['GET /v1/p1099/read']);
    const under = await latencyRun((tx) => slowSpan(tx, END, 15, { p95: 150 }));
    expect(under.outcome.routes).toEqual([]);
  });

  test('latency: one minute at the budget in the window clears it; so does a quiet minute (strict reading)', async () => {
    const cleared = await latencyRun(async (tx) => {
      await slowSpan(tx, END, 15, { p95: 900 });
      await tx`UPDATE api_request_rollups SET p95_ms = 200
                WHERE route_key = '/v1/p1099/read' AND bucket_start = ${iso(END - 8)}::timestamptz`;
    });
    expect(cleared.outcome.routes).toEqual([]);
    const quiet = await latencyRun(async (tx) => {
      await slowSpan(tx, END, 15, { p95: 900 });
      await tx`DELETE FROM api_request_rollups
                WHERE route_key = '/v1/p1099/read' AND bucket_start = ${iso(END - 8)}::timestamptz`;
    });
    expect(quiet.outcome.routes).toEqual([]);
    expect(quiet.bell).toEqual([]);
    // Control: all 15 minutes slow fires.
    const all = await latencyRun((tx) => slowSpan(tx, END, 15, { p95: 900 }));
    expect(all.outcome.routes.map((r) => r.route)).toEqual(['GET /v1/p1099/read']);
  });

  test('latency floor: 49 requests (429s out) in 15 slow minutes raise nothing; 50 do', async () => {
    const run = (last: number) =>
      latencyRun(async (tx) => {
        await slowSpan(tx, END - 1, 14, { p95: 900, requests: 3 });
        // The last minute: `last` requests, 1,000 of them 429s on top.
        await tx`
          INSERT INTO api_request_rollups
            (bucket_start, route_key, method, status_class, requests, rate_limited, p95_ms)
          VALUES (${iso(END - 1)}::timestamptz, '/v1/p1099/read', 'GET', 4, ${last + 1000},
                  1000, 900)`;
      });
    const below = await run(7);
    expect(below.outcome.routes).toEqual([]);
    expect(below.bell).toEqual([]);
    expect((await run(8)).bell.length).toBe(1);
  });

  test('latency: the probe routes are left out; the same rows on a member route fire (control)', async () => {
    for (const probe of ['/health', '/ready', '/health/worker']) {
      const out = await latencyRun((tx) => slowSpan(tx, END, 15, { route: probe, p95: 5000 }));
      expect({ probe, routes: out.outcome.routes }).toEqual({ probe, routes: [] });
    }
    const control = await latencyRun((tx) =>
      slowSpan(tx, END, 15, { route: '/v1/p1099/other', p95: 5000 }),
    );
    expect(control.outcome.routes.length).toBe(1);
  });

  test('latency: once per route and episode; a minute under budget ends it, and a new run starts a new one', async () => {
    const out = await rolledBack(async (tx) => {
      const admin = await superAdmin(tx);
      await slowSpan(tx, END, 15, { p95: 900 });
      await slowSpan(tx, END, 15, { route: '/v1/p1099/second', method: 'DELETE', p95: 900 });
      const first = await evaluateLatency(tx, L, { now: at(END) });
      const again = await evaluateLatency(tx, L, { now: at(END) });
      await timed(tx, END, { p95: 900 });
      const nextMinute = await evaluateLatency(tx, L, { now: at(END + 1) });
      // A minute at the budget, then 15 over it again.
      await timed(tx, END + 1, { p95: 100 });
      await slowSpan(tx, END + 17, 15, { p95: 900 });
      const second = await evaluateLatency(tx, L, { now: at(END + 17) });
      const keys = (await bell(tx, admin))
        .filter((r) => r.type === LATENCY_TYPE)
        .map((r) => r.dedupe_key);
      return { first, again, nextMinute, second, keys };
    });
    expect(out.first.routes.map((r) => r.route)).toEqual([
      'DELETE /v1/p1099/second',
      'GET /v1/p1099/read',
    ]);
    expect(out.first.notified).toBeGreaterThanOrEqual(2);
    expect(out.again.notified).toBe(0);
    expect(out.nextMinute.routes.find((r) => r.route === 'GET /v1/p1099/read')?.episode).toBe(
      iso(END),
    );
    expect(out.nextMinute.notified).toBe(0);
    // The first window without the minute at the budget ends at END + 17.
    expect(out.second.routes).toEqual([{ route: 'GET /v1/p1099/read', episode: iso(END + 17) }]);
    expect(out.keys.sort()).toEqual(
      [
        `api.latency:DELETE /v1/p1099/second:${iso(END)}`,
        `api.latency:GET /v1/p1099/read:${iso(END)}`,
        `api.latency:GET /v1/p1099/read:${iso(END + 17)}`,
      ].sort(),
    );
  });

  test('the slo.evaluate job runs the latency rule and logs the routes it found (the handler)', async () => {
    const lines = await rolledBack(async (tx) => {
      await superAdmin(tx);
      // Positive control: a route of the test's own, slow over the last 16 minutes and this one,
      // so the window is full even if the minute turns before the handler reads it.
      const now = Math.floor(Date.now() / 60_000);
      await slowSpan(tx, now + 1, 17, { route: '/v1/p1099/handler', p95: 5000 });
      const logger = recordingLogger();
      await sloEvaluate.handle({}, { database: { sql: tx } as unknown as Database, logger });
      return logger.lines;
    });
    const line = lines.find((l) => l.message === 'slo rules holding');
    expect(line?.fields?.slowRoutes).toEqual(expect.arrayContaining(['GET /v1/p1099/handler']));
  });
});
