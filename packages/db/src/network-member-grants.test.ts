import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves the member API's column grants on the IP rules and the request rollups (roles.sql;
// MOD-17-DB-followup-member-grants, P-0595, TRX-380; GAP-MOD17-13, coordinator ruling 16 Dec 2026):
// `app_api` reads only the columns of the live IP rule check, upserts the two rollup tables without
// rewriting a key, inserts samples without reading them, and deletes from none of the four; no
// partition opens to it. Every row is written in a transaction that is rolled back; the statements
// run as `app_api` through SET LOCAL ROLE inside a savepoint.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback<T> extends Error {
  constructor(readonly value: T) {
    super('roll back the test rows');
  }
}
type Tx = postgres.TransactionSql;
/** Runs `fn` in a transaction, rolls it back and returns what `fn` returned. */
const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  owner
    .begin(async (tx) => {
      throw new Rollback(await fn(tx));
    })
    .then(
      () => undefined as T,
      (e: unknown) => {
        if (e instanceof Rollback) return e.value as T;
        throw e;
      },
    );

/** Runs `run` as `app_api` in a savepoint and returns its value; the role ends with the savepoint. */
const asApi = <T>(tx: Tx, run: (sp: Tx) => Promise<T>): Promise<T> =>
  tx.savepoint(async (sp) => {
    await sp.unsafe('SET LOCAL ROLE app_api');
    const value = await run(sp as Tx);
    await sp`RESET ROLE`;
    return value;
  }) as Promise<T>;

/** 'ok', or the SQLSTATE the statement failed with as `app_api` (the test goes on). */
const apiState = async (tx: Tx, run: (sp: Tx) => PromiseLike<unknown>) => {
  try {
    await asApi(tx, async (sp) => {
      await run(sp);
    });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

const TABLES = [
  'ip_access_rules',
  'api_request_ip_rollups',
  'api_request_rollups',
  'api_request_samples',
] as const;

/** The columns `app_api` holds each privilege on, by name. */
const columnGrants = async (table: string) => {
  const rows = await owner<{ priv: string; cols: string[] }[]>`
    SELECT p.priv, coalesce(array_agg(a.attname::text ORDER BY a.attnum)
                              FILTER (WHERE has_column_privilege('app_api', a.attrelid, a.attnum, p.priv)),
                            '{}') AS cols
      FROM pg_attribute a
      CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p(priv)
     WHERE a.attrelid = ${table}::regclass AND a.attnum > 0 AND NOT a.attisdropped
     GROUP BY p.priv`;
  return Object.fromEntries(rows.map((row) => [row.priv, [...row.cols].sort()]));
};

const MINUTE = 60_000;
/** A random minute of 1999, so the rows meet no real bucket. */
const bucket = () =>
  new Date(Date.UTC(1999, 0, 1) + Math.floor(Math.random() * 500_000) * MINUTE).toISOString();
const octet = () => Math.floor(Math.random() * 256);

const IP_RULE_CHECK_COLUMNS = ['cidr', 'expires_at', 'list', 'removed_at', 'scope'];
const IP_ROLLUP_COLUMNS = [
  'asn',
  'bucket_start',
  'bytes_out',
  'country',
  'errors',
  'ip_prefix',
  'p50_ms',
  'p95_ms',
  'p99_ms',
  'rate_limited',
  'requests',
  'route_key',
  'status_4xx',
  'status_5xx',
  'user_agent_family',
];
const IP_ROLLUP_COUNTS = [
  'bytes_out',
  'errors',
  'p50_ms',
  'p95_ms',
  'p99_ms',
  'rate_limited',
  'requests',
  'status_4xx',
  'status_5xx',
];
const ROLLUP_COLUMNS = [
  'bucket_start',
  'bytes_in',
  'bytes_out',
  'country',
  'errors',
  'method',
  'p50_ms',
  'p95_ms',
  'p99_ms',
  'platform',
  'rate_limited',
  'requests',
  'route_key',
  'status_class',
];
const ROLLUP_COUNTS = [
  'bytes_in',
  'bytes_out',
  'errors',
  'p50_ms',
  'p95_ms',
  'p99_ms',
  'rate_limited',
  'requests',
];
const SAMPLE_INSERT_COLUMNS = [
  'app_version',
  'asn',
  'at',
  'country',
  'error_code',
  'ip_prefix',
  'latency_ms',
  'method',
  'platform',
  'request_id',
  'route_key',
  'status',
  'user_agent_family',
];

/** The per-prefix upsert of the flusher (MOD-17-API-01), shaped as MOD-00's rollup upsert. */
const upsertIpRollup = (sp: Tx, row: Record<string, string | number | null>) => sp`
  INSERT INTO api_request_ip_rollups ${sp(row)}
  ON CONFLICT (bucket_start, ip_prefix, asn, country, route_key, user_agent_family)
  DO UPDATE SET
    p50_ms = CASE
      WHEN api_request_ip_rollups.p50_ms IS NULL OR excluded.p50_ms IS NULL
        THEN COALESCE(api_request_ip_rollups.p50_ms, excluded.p50_ms)
      ELSE round(
        (api_request_ip_rollups.p50_ms::numeric * api_request_ip_rollups.requests
          + excluded.p50_ms::numeric * excluded.requests)
        / GREATEST(1, api_request_ip_rollups.requests + excluded.requests))::integer
    END,
    p95_ms = GREATEST(api_request_ip_rollups.p95_ms, excluded.p95_ms),
    p99_ms = GREATEST(api_request_ip_rollups.p99_ms, excluded.p99_ms),
    requests = api_request_ip_rollups.requests + excluded.requests,
    errors = api_request_ip_rollups.errors + excluded.errors,
    rate_limited = api_request_ip_rollups.rate_limited + excluded.rate_limited,
    status_4xx = api_request_ip_rollups.status_4xx + excluded.status_4xx,
    status_5xx = api_request_ip_rollups.status_5xx + excluded.status_5xx,
    bytes_out = api_request_ip_rollups.bytes_out + excluded.bytes_out`;

/** postgresMetricsSink()'s rollup upsert (apps/api/src/platform/observability), as written there. */
const upsertRollup = (sp: Tx, row: Record<string, string | number | null>) => sp`
  INSERT INTO api_request_rollups ${sp(row)}
  ON CONFLICT (bucket_start, route_key, method, status_class, platform, country)
  DO UPDATE SET
    p50_ms = CASE
      WHEN api_request_rollups.p50_ms IS NULL OR excluded.p50_ms IS NULL
        THEN COALESCE(api_request_rollups.p50_ms, excluded.p50_ms)
      ELSE round(
        (api_request_rollups.p50_ms::numeric * api_request_rollups.requests
          + excluded.p50_ms::numeric * excluded.requests)
        / GREATEST(1, api_request_rollups.requests + excluded.requests))::integer
    END,
    p95_ms = GREATEST(api_request_rollups.p95_ms, excluded.p95_ms),
    p99_ms = GREATEST(api_request_rollups.p99_ms, excluded.p99_ms),
    requests = api_request_rollups.requests + excluded.requests,
    errors = api_request_rollups.errors + excluded.errors,
    rate_limited = api_request_rollups.rate_limited + excluded.rate_limited,
    bytes_in = api_request_rollups.bytes_in + excluded.bytes_in,
    bytes_out = api_request_rollups.bytes_out + excluded.bytes_out`;

describe.skipIf(!ready)('the member API on the IP rules and request rollups (P-0595)', () => {
  test('app_api holds exactly the ruled column grants and no table privilege on the four tables', async () => {
    const tableLevel = await owner<{ tbl: string; priv: string }[]>`
      SELECT t.tbl, p.priv
        FROM unnest(${[...TABLES]}::text[]) t(tbl),
             unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES',
                          'TRIGGER']) p(priv)
       WHERE has_table_privilege('app_api', t.tbl, p.priv)`;
    expect([...tableLevel]).toEqual([]);
    expect(await columnGrants('ip_access_rules')).toEqual({
      SELECT: IP_RULE_CHECK_COLUMNS,
      INSERT: [],
      UPDATE: [],
      REFERENCES: [],
    });
    expect(await columnGrants('api_request_ip_rollups')).toEqual({
      SELECT: IP_ROLLUP_COLUMNS,
      INSERT: IP_ROLLUP_COLUMNS,
      UPDATE: IP_ROLLUP_COUNTS,
      REFERENCES: [],
    });
    expect(await columnGrants('api_request_rollups')).toEqual({
      SELECT: ROLLUP_COLUMNS,
      INSERT: ROLLUP_COLUMNS,
      UPDATE: ROLLUP_COUNTS,
      REFERENCES: [],
    });
    expect(await columnGrants('api_request_samples')).toEqual({
      SELECT: [],
      INSERT: SAMPLE_INSERT_COLUMNS,
      UPDATE: [],
      REFERENCES: [],
    });
    // The admin API (A32, the network dashboard) and the worker (the purges, the jobs) keep theirs.
    const others = await owner<{ role: string; tbl: string; held: boolean }[]>`
      SELECT r.role, t.tbl,
             has_table_privilege(r.role, t.tbl, 'SELECT') AND has_table_privilege(r.role, t.tbl, 'INSERT')
               AND has_table_privilege(r.role, t.tbl, 'UPDATE')
               AND has_table_privilege(r.role, t.tbl, 'DELETE') AS held
        FROM (VALUES ('app_admin_api'), ('app_worker')) r(role), unnest(${[...TABLES]}::text[]) t(tbl)`;
    expect(others.every((row) => row.held)).toBe(true);
  });

  test('no partition of the three rollup tables opens to app_api, also one made later', async () => {
    const open = await owner<{ part: string }[]>`
      SELECT i.inhrelid::regclass::text AS part
        FROM pg_inherits i
       WHERE i.inhparent IN ('api_request_ip_rollups'::regclass, 'api_request_rollups'::regclass,
                             'api_request_samples'::regclass)
         AND (has_any_column_privilege('app_api', i.inhrelid, 'SELECT')
              OR has_any_column_privilege('app_api', i.inhrelid, 'INSERT')
              OR has_any_column_privilege('app_api', i.inhrelid, 'UPDATE')
              OR has_table_privilege('app_api', i.inhrelid, 'DELETE')
              OR has_table_privilege('app_api', i.inhrelid, 'TRUNCATE'))`;
    expect([...open]).toEqual([]);
    // ensure_monthly_partitions() gives a new partition its parent's table privileges: none for
    // app_api. Made and checked in a transaction that is rolled back.
    const made = await rolledBack(async (tx) => {
      const [name] = await tx<{ part: string }[]>`
        SELECT 'api_request_ip_rollups_p'
               || to_char(date_trunc('month', now()) + interval '30 months', 'YYYYMM') AS part`;
      await tx`SELECT ensure_monthly_partitions('api_request_ip_rollups',
                                                (now() + interval '30 months')::date, 1)`;
      const [privs] = await tx<{ api: boolean; worker: boolean }[]>`
        SELECT has_any_column_privilege('app_api', ${name!.part}::regclass, 'SELECT')
                 OR has_any_column_privilege('app_api', ${name!.part}::regclass, 'INSERT')
                 OR has_table_privilege('app_api', ${name!.part}::regclass, 'DELETE') AS api,
               has_table_privilege('app_worker', ${name!.part}::regclass, 'DELETE') AS worker`;
      return { ...privs };
    });
    expect(made).toEqual({ api: false, worker: true });
  });

  test('ip_access_rules: the live rule check runs as app_api; no other column is readable', async () => {
    const outcome = await rolledBack(async (tx) => {
      const base = `198.18.${octet()}`;
      const live = `${base}.10`;
      const expired = `${base}.20`;
      const adminOnly = `${base}.30`;
      const removed = `${base}.50`;
      await tx`
        INSERT INTO ip_access_rules (cidr, list, scope, reason, label, expires_at, created_at)
        VALUES (${`${live}/32`}::cidr, 'deny', 'api', 'Synthetic rule', 'Synthetic',
                now() + interval '1 hour', now()),
               (${`${expired}/32`}::cidr, 'deny', 'all', 'Synthetic rule', 'Synthetic',
                now() - interval '1 day', now() - interval '2 days'),
               (${`${adminOnly}/32`}::cidr, 'deny', 'admin', 'Synthetic rule', 'Synthetic',
                now() + interval '1 hour', now())`;
      // A removed rule that would otherwise apply to member traffic: scope `api`, not expired.
      await tx`
        INSERT INTO ip_access_rules (cidr, list, scope, reason, label, expires_at, created_at,
                                     removed_at)
        VALUES (${`${removed}/32`}::cidr, 'deny', 'api', 'Synthetic rule', 'Synthetic',
                now() + interval '1 hour', now() - interval '1 hour', now())`;
      // The member-side check (MOD-17-API-02): live rules of the scopes `api`, `webhooks`, `all`.
      const denied = (ip: string) =>
        asApi(tx, async (sp) => {
          const [row] = await sp<{ denied: boolean }[]>`
            WITH live AS (
              SELECT cidr, list FROM ip_access_rules
               WHERE removed_at IS NULL AND scope IN ('api', 'webhooks', 'all')
                 AND (expires_at IS NULL OR expires_at > now())
            )
            SELECT EXISTS (SELECT 1 FROM live WHERE list = 'deny' AND cidr >>= ${ip}::inet) AS denied`;
          return row!.denied;
        });
      const checks = {
        live: await denied(live),
        expired: await denied(expired),
        adminOnly: await denied(adminOnly),
        removed: await denied(removed),
      };
      const hidden = [
        'id',
        'reason',
        'label',
        'created_by',
        'created_at',
        'approval_id',
        'detection_id',
        'cf_rule_id',
        'synced_at',
        'sync_error',
      ];
      const reads: Record<string, string> = {};
      for (const column of hidden) {
        reads[column] = await apiState(
          tx,
          (sp) => sp`SELECT ${sp(column)} FROM ip_access_rules WHERE cidr = ${`${live}/32`}::cidr`,
        );
      }
      reads['*'] = await apiState(tx, (sp) => sp`SELECT * FROM ip_access_rules LIMIT 1`);
      const writes = {
        insert: await apiState(
          tx,
          (sp) => sp`
            INSERT INTO ip_access_rules (cidr, list, scope, reason, expires_at)
            VALUES (${`${base}.40/32`}::cidr, 'deny', 'api', 'Synthetic rule', now() + interval '1 hour')`,
        ),
        update: await apiState(
          tx,
          (sp) =>
            sp`UPDATE ip_access_rules SET removed_at = now() WHERE cidr = ${`${live}/32`}::cidr`,
        ),
        delete: await apiState(
          tx,
          (sp) => sp`DELETE FROM ip_access_rules WHERE cidr = ${`${live}/32`}::cidr`,
        ),
      };
      return { checks, reads, writes };
    });
    expect(outcome).toEqual({
      checks: { live: true, expired: false, adminOnly: false, removed: false },
      reads: {
        id: '42501',
        reason: '42501',
        label: '42501',
        created_by: '42501',
        created_at: '42501',
        approval_id: '42501',
        detection_id: '42501',
        cf_rule_id: '42501',
        synced_at: '42501',
        sync_error: '42501',
        '*': '42501',
      },
      writes: { insert: '42501', update: '42501', delete: '42501' },
    });
  });

  test('api_request_ip_rollups: the upsert works as app_api; a key rewrite and DELETE do not', async () => {
    const outcome = await rolledBack(async (tx) => {
      const at = bucket();
      const prefix = `203.0.${octet()}.0/24`;
      const row = (requests: number, p95: number) => ({
        bucket_start: at,
        ip_prefix: prefix,
        asn: 64_500,
        country: 'ZZ',
        route_key: '/v1/test-grants',
        user_agent_family: 'okhttp',
        requests,
        errors: 1,
        rate_limited: 0,
        status_4xx: 1,
        status_5xx: 0,
        p50_ms: 100,
        p95_ms: p95,
        p99_ms: p95,
        bytes_out: 10,
      });
      const first = await apiState(tx, (sp) => upsertIpRollup(sp, row(2, 200)));
      const merged = await apiState(tx, (sp) => upsertIpRollup(sp, row(3, 900)));
      const [stored] = await asApi(
        tx,
        (sp) => sp<{ requests: string; errors: string; p95_ms: number; status_4xx: string }[]>`
          SELECT requests::text, errors::text, p95_ms, status_4xx::text FROM api_request_ip_rollups
           WHERE bucket_start = ${at} AND ip_prefix = ${prefix}::cidr`,
      );
      const refused = {
        delete: await apiState(
          tx,
          (sp) => sp`
            DELETE FROM api_request_ip_rollups WHERE bucket_start = ${at} AND ip_prefix = ${prefix}::cidr`,
        ),
        keyUpdate: await apiState(
          tx,
          (sp) => sp`
            UPDATE api_request_ip_rollups SET ip_prefix = '198.51.100.0/24'
             WHERE bucket_start = ${at} AND ip_prefix = ${prefix}::cidr`,
        ),
        keyInUpsert: await apiState(
          tx,
          (sp) => sp`
            INSERT INTO api_request_ip_rollups ${sp(row(1, 1))}
            ON CONFLICT (bucket_start, ip_prefix, asn, country, route_key, user_agent_family)
            DO UPDATE SET route_key = excluded.route_key`,
        ),
        truncate: await apiState(tx, (sp) => sp`TRUNCATE api_request_ip_rollups`),
      };
      return { first, merged, stored: { ...stored }, refused };
    });
    expect(outcome).toEqual({
      first: 'ok',
      merged: 'ok',
      stored: { requests: '5', errors: '2', p95_ms: 900, status_4xx: '2' },
      refused: { delete: '42501', keyUpdate: '42501', keyInUpsert: '42501', truncate: '42501' },
    });
  });

  test("MOD-00's rollups and samples: the metrics sink's writes work as app_api; DELETE does not", async () => {
    const outcome = await rolledBack(async (tx) => {
      const at = bucket();
      const requestId = `test-grants-${crypto.randomUUID()}`;
      const rollup = (requests: number) => ({
        bucket_start: at,
        route_key: '/v1/test-grants',
        method: 'GET',
        status_class: 2,
        platform: 'unknown',
        country: 'ZZ',
        requests,
        errors: 0,
        rate_limited: 0,
        p50_ms: 10,
        p95_ms: 20,
        p99_ms: 30,
        bytes_in: 0,
        bytes_out: 5,
      });
      // The sink's sample record, plus the columns MOD-17-API-01 fills.
      const sample = {
        at,
        request_id: requestId,
        route_key: '/v1/test-grants',
        method: 'GET',
        status: 503,
        latency_ms: 12,
        ip_prefix: '198.51.100.0/24',
        platform: 'ios',
        app_version: '1.0.0',
        error_code: 'internal',
        country: 'ZZ',
        asn: 64_500,
        user_agent_family: 'okhttp',
      };
      const writes = {
        rollup: await apiState(tx, (sp) => upsertRollup(sp, rollup(2))),
        merge: await apiState(tx, (sp) => upsertRollup(sp, rollup(3))),
        sample: await apiState(tx, (sp) => sp`INSERT INTO api_request_samples ${sp(sample)}`),
      };
      const [stored] = await asApi(
        tx,
        (sp) => sp<{ requests: string }[]>`
          SELECT requests::text FROM api_request_rollups
           WHERE bucket_start = ${at} AND route_key = '/v1/test-grants'`,
      );
      const [kept] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM api_request_samples WHERE request_id = ${requestId}`;
      const refused = {
        rollupDelete: await apiState(
          tx,
          (sp) => sp`DELETE FROM api_request_rollups WHERE bucket_start = ${at}`,
        ),
        rollupKeyUpdate: await apiState(
          tx,
          (sp) =>
            sp`UPDATE api_request_rollups SET route_key = '/other' WHERE bucket_start = ${at}`,
        ),
        sampleDelete: await apiState(
          tx,
          (sp) => sp`DELETE FROM api_request_samples WHERE request_id = ${requestId}`,
        ),
        sampleRead: await apiState(
          tx,
          (sp) => sp`SELECT request_id FROM api_request_samples WHERE request_id = ${requestId}`,
        ),
        sampleUpdate: await apiState(
          tx,
          (sp) => sp`UPDATE api_request_samples SET error_code = NULL WHERE at = ${at}`,
        ),
        sampleUserHash: await apiState(
          tx,
          (sp) => sp`
            INSERT INTO api_request_samples (at, request_id, route_key, method, status, latency_ms, user_hash)
            VALUES (${at}, ${`${requestId}-h`}, '/v1/test-grants', 'GET', 200, 1,
                    decode(repeat('ab', 32), 'hex'))`,
        ),
      };
      return { writes, requests: stored?.requests, samples: kept?.n, refused };
    });
    expect(outcome).toEqual({
      writes: { rollup: 'ok', merge: 'ok', sample: 'ok' },
      requests: '5',
      samples: 1,
      refused: {
        rollupDelete: '42501',
        rollupKeyUpdate: '42501',
        sampleDelete: '42501',
        sampleRead: '42501',
        sampleUpdate: '42501',
        sampleUserHash: '42501',
      },
    });
  });
});
