import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getTableName, sql } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withWorkerTx } from '../transactions';
import {
  apiRequestIpRollups,
  apiRequestRollups,
  apiRequestSamples,
  DETECTION_STATUSES,
  DETECTION_SUBJECT_KINDS,
  EDGE_EVENT_ACTIONS,
  edgeSecurityEvents,
  IP_RULE_SCOPES,
  ipAccessRules,
  listKind,
  ROLLUP_METHODS,
  SECURITY_INCIDENT_CATEGORIES,
  securityDetections,
} from './network';

/** This test's own route name (a test value, not a credential). */
const TEST_ROUTE = ['test', 'mod17_db01'].join('.');

// MOD-17-DB-01 (P-0594): the network and security models match their tables on PostgreSQL 16
// column for column (name, type, nullability, whether a default exists), the enum and CHECK value
// lists match the database, and the models write and read back with the database's defaults. The
// worker login (it runs the A32 jobs) reads the catalogue and writes in transactions rolled back.
const url = process.env.WORKER_DATABASE_URL;
const ready = databaseReady({ WORKER_DATABASE_URL: url });

const TABLES: PgTable[] = [
  ipAccessRules,
  apiRequestRollups,
  apiRequestSamples,
  apiRequestIpRollups,
  edgeSecurityEvents,
  securityDetections,
];

const PARTITIONED: Record<string, string> = {
  api_request_rollups: 'RANGE (bucket_start)',
  api_request_samples: 'RANGE (at)',
  api_request_ip_rollups: 'RANGE (bucket_start)',
  edge_security_events: 'RANGE (occurred_at)',
};

interface ColumnShape {
  name: string;
  type: string;
  notNull: boolean;
  hasDefault: boolean;
}

let worker: Database;

class Rollback extends Error {}
/** Runs `fn` in a worker transaction that is always rolled back; returns what `fn` returned. */
const rolledBack = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await withWorkerTx(worker, async (tx) => {
    value = await fn(tx);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
  return value as T;
};

beforeAll(() => {
  if (!ready) return;
  worker = createDatabase({
    url: url ?? '',
    surface: 'worker',
    appEnv: 'staging',
    max: 1,
    applicationName: 'db-tests',
  });
});

afterAll(async () => {
  if (ready) await worker.close();
});

describe.skipIf(!ready)('MOD-17 network and security models on PostgreSQL', () => {
  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the model columns are the table columns (name, type, null, default)',
    async (name, table) => {
      const model: ColumnShape[] = getTableConfig(table)
        .columns.map((column) => ({
          name: column.name,
          type: column.getSQLType(),
          notNull: column.notNull,
          hasDefault: column.hasDefault,
        }))
        .sort((x, y) => x.name.localeCompare(y.name));
      // An identity column (edge_security_events.id) has no default in pg_attribute; Drizzle
      // counts it as one.
      const database = await worker.db.execute<ColumnShape & Record<string, unknown>>(sql`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
               a.attnotnull AS "notNull", (a.atthasdef OR a.attidentity <> '') AS "hasDefault"
          FROM pg_attribute a
         WHERE a.attrelid = ${name}::regclass AND a.attnum > 0 AND NOT a.attisdropped
         ORDER BY a.attname`);
      expect(model).toEqual(
        [...database].sort((x, y) => x.name.localeCompare(y.name)) as ColumnShape[],
      );
    },
  );

  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: the primary key is the modelled one',
    async (name, table) => {
      const config = getTableConfig(table);
      const modelled = [
        ...config.columns.filter((column) => column.primary).map((column) => column.name),
        ...config.primaryKeys.flatMap((key) => key.columns.map((column) => column.name)),
      ];
      const rows = await worker.db.execute<{ name: string }>(sql`
        SELECT a.attname AS name
          FROM pg_index i
          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
         WHERE i.indrelid = ${name}::regclass AND i.indisprimary
         ORDER BY array_position(i.indkey::int2[], a.attnum)`);
      expect(modelled).toEqual(rows.map((row) => row.name));
    },
  );

  test('enum list_kind_t: the model values are the database labels, in order', async () => {
    const rows = await worker.db.execute<{ label: string }>(sql`
      SELECT e.enumlabel AS label FROM pg_enum e
       WHERE e.enumtypid = 'list_kind_t'::regtype ORDER BY e.enumsortorder`);
    expect<string[]>([...listKind.enumValues]).toEqual(rows.map((row) => row.label));
  });

  test('the CHECK value lists match the database', async () => {
    // The one-column CHECK on `column`; its quoted values in order.
    const checkValues = async (table: string, column: string) => {
      const [row] = await worker.db.execute<{ definition: string }>(sql`
        SELECT pg_get_constraintdef(c.oid) AS definition
          FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND c.conkey = ARRAY[a.attnum]::int2[]
         WHERE c.conrelid = ${table}::regclass AND c.contype = 'c' AND a.attname = ${column}`);
      return [...(row?.definition ?? '').matchAll(/'([A-Za-z_]+)'::text/g)].map((m) => m[1]);
    };
    expect(await checkValues('ip_access_rules', 'scope')).toEqual([...IP_RULE_SCOPES]);
    expect(await checkValues('api_request_rollups', 'method')).toEqual([...ROLLUP_METHODS]);
    expect(await checkValues('edge_security_events', 'action')).toEqual([...EDGE_EVENT_ACTIONS]);
    expect(await checkValues('security_detections', 'subject_kind')).toEqual([
      ...DETECTION_SUBJECT_KINDS,
    ]);
    expect(await checkValues('security_detections', 'status')).toEqual([...DETECTION_STATUSES]);
    expect(await checkValues('security_incidents', 'category')).toEqual([
      ...SECURITY_INCIDENT_CATEGORIES,
    ]);
  });

  test('the four partitioned parents: monthly ranges with a default partition', async () => {
    for (const [name, key] of Object.entries(PARTITIONED)) {
      const [parent] = await worker.db.execute<{ strategy: string; key: string }>(sql`
        SELECT p.partstrat AS strategy, pg_get_partkeydef(p.partrelid) AS key
          FROM pg_partitioned_table p WHERE p.partrelid = ${name}::regclass`);
      expect({ name, ...parent }).toEqual({ name, strategy: 'r', key });
      const children = await worker.db.execute<{ name: string }>(sql`
        SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = ${name}::regclass`);
      expect(children.map((row) => row.name)).toContain(`${name}_default`);
    }
  });

  test('rows written through the models read back with the database defaults', async () => {
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const later = new Date(minute.getTime() + 60_000);
    const read = await rolledBack(async (tx) => {
      const [rule] = await tx
        .insert(ipAccessRules)
        .values({
          cidr: '198.51.100.0/24',
          list: 'deny',
          scope: 'api',
          reason: 'Synthetic MOD-17-DB-01 rule',
          expiresAt: later,
        })
        .returning();
      const [rollup] = await tx
        .insert(apiRequestRollups)
        .values({
          bucketStart: minute,
          routeKey: TEST_ROUTE,
          method: 'GET',
          statusClass: 2,
          requests: 3,
        })
        .returning();
      const [sample] = await tx
        .insert(apiRequestSamples)
        .values({
          requestId: 'req-mod17-db01',
          routeKey: TEST_ROUTE,
          method: 'GET',
          status: 503,
          latencyMs: 12,
          ipPrefix: '198.51.100.0/24',
        })
        .returning();
      const [ipRollup] = await tx
        .insert(apiRequestIpRollups)
        .values({
          bucketStart: minute,
          ipPrefix: '2001:db8:1::/48',
          routeKey: TEST_ROUTE,
          requests: 2,
        })
        .returning();
      const [event] = await tx
        .insert(edgeSecurityEvents)
        .values({ occurredAt: minute, ruleId: 'synthetic-rule', action: 'log' })
        .returning();
      const [detection] = await tx
        .insert(securityDetections)
        .values({
          ruleKey: 'credential_stuffing',
          subjectKind: 'ip_prefix',
          subjectValue: '198.51.100.0/24',
          windowStart: minute,
          windowEnd: later,
        })
        .returning();
      return { rule, rollup, sample, ipRollup, event, detection };
    });

    expect(read.rule).toMatchObject({
      cidr: '198.51.100.0/24',
      list: 'deny',
      scope: 'api',
      label: null,
      removedAt: null,
      cfRuleId: null,
      syncedAt: null,
      approvalId: null,
      detectionId: null,
    });
    expect(read.rule?.createdAt).toBeInstanceOf(Date);
    expect(read.rollup).toMatchObject({
      platform: 'unknown',
      country: 'ZZ',
      requests: 3,
      errors: 0,
      rateLimited: 0,
      p95Ms: null,
      bytesIn: 0,
      bytesOut: 0,
    });
    expect(read.sample).toMatchObject({ status: 503, userHash: null, asn: null, country: null });
    expect(typeof read.sample?.id).toBe('number');
    expect(read.sample?.at).toBeInstanceOf(Date);
    expect(read.ipRollup).toMatchObject({
      ipPrefix: '2001:db8:1::/48',
      asn: 0,
      country: 'ZZ',
      userAgentFamily: 'unknown',
      errors: 0,
      rateLimited: 0,
      status4xx: 0,
      status5xx: 0,
      bytesOut: 0,
    });
    expect(read.event).toMatchObject({ ruleId: 'synthetic-rule', action: 'log', ipPrefix: null });
    expect(typeof read.event?.id).toBe('number');
    expect(read.event?.importedAt).toBeInstanceOf(Date);
    expect(read.detection).toMatchObject({
      status: 'open',
      evidence: {},
      responseApprovalId: null,
      incidentId: null,
      resolvedAt: null,
    });
  });
});
