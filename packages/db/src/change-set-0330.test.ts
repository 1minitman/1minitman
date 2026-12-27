import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0330_edge_events_ray_id.sql (P-1121, TRX-895; MOD-17-WRK-01 `edge.import`) on a
// real database:
//   * `edge_security_events.ray_id` exists, and `(occurred_at, ray_id)` is unique across the
//     partitioned table, so a re-imported event is refused (and `ON CONFLICT DO NOTHING` adds none);
//   * `ip_prefix` holds only a /24 (IPv4) or /48 (IPv6) prefix, or nothing (1MM-DB-06);
//   * the worker login writes it; a second run of the migration changes nothing.
const urls = {
  owner: process.env.DATABASE_MIGRATION_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const owner = connect(urls.owner);
const worker = connect(urls.worker);
afterAll(() => Promise.all([owner, worker].map((sql) => sql.end())));

const MIGRATION = readFileSync(
  new URL('../migrations/0330_edge_events_ray_id.sql', import.meta.url),
  'utf8',
);

const code = async (run: () => PromiseLike<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

/** Inside a transaction that is always rolled back, so the shared database keeps no rows. */
const rolledBack = async (run: (sql: postgres.TransactionSql) => Promise<void>) => {
  await owner
    .begin(async (tx) => {
      await run(tx);
      throw new Error('rollback');
    })
    .catch((error: Error) => {
      if (error.message !== 'rollback') throw error;
    });
};

describe.skipIf(!ready)('0330 · edge events stored once each, as a prefix', () => {
  test('ray_id is unique with occurred_at across the partitions; a re-import adds nothing', async () => {
    await rolledBack(async (tx) => {
      const at = '2026-12-20T10:00:00Z';
      const insert = () => tx`
        INSERT INTO edge_security_events (occurred_at, ray_id, rule_id, action)
        VALUES (${at}::timestamptz, 'ray-0330-a', 'rule-0330', 'block')`;
      expect(await code(insert)).toBe('ok');
      expect(await code(() => tx.savepoint(insert))).toBe('23505');
      const again = await tx`
        INSERT INTO edge_security_events (occurred_at, ray_id, rule_id, action)
        VALUES (${at}::timestamptz, 'ray-0330-a', 'rule-0330', 'block')
        ON CONFLICT (occurred_at, ray_id) DO NOTHING RETURNING 1`;
      expect(again).toHaveLength(0);
      // The same ray id at another instant is another event.
      expect(
        await code(
          () => tx`INSERT INTO edge_security_events (occurred_at, ray_id, rule_id, action)
                  VALUES ('2026-12-20T10:00:01Z', 'ray-0330-a', 'rule-0330', 'block')`,
        ),
      ).toBe('ok');
      const [index] = await tx<{ unique: boolean; columns: string }[]>`
        SELECT i.indisunique AS unique, pg_get_indexdef(i.indexrelid) AS columns
          FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = 'uq_edge_events_ray'`;
      expect(index?.unique).toBe(true);
      expect(index?.columns).toContain('(occurred_at, ray_id)');
    });
  });

  test('ip_prefix holds a /24 or /48 prefix or nothing, never a full address', async () => {
    await rolledBack(async (tx) => {
      const put = (prefix: string | null, n: number) => () =>
        tx.savepoint(
          (sp) => sp`
            INSERT INTO edge_security_events (occurred_at, ray_id, rule_id, action, ip_prefix)
            VALUES ('2026-12-20T11:00:00Z', ${`ray-0330-p${n}`}, 'rule-0330', 'log', ${prefix}::cidr)`,
        );
      expect(await code(put('192.0.2.0/24', 1))).toBe('ok');
      expect(await code(put('2001:db8:1::/48', 2))).toBe('ok');
      expect(await code(put(null, 3))).toBe('ok');
      expect(await code(put('192.0.2.7/32', 4))).toBe('23514');
      expect(await code(put('192.0.0.0/16', 5))).toBe('23514');
      expect(await code(put('2001:db8:1::7/128', 6))).toBe('23514');
    });
  });

  test('the worker writes events, truncating a full address in the INSERT as edge.import does', async () => {
    const ray = `ray-0330-w-${crypto.randomUUID().slice(0, 8)}`;
    try {
      const rows = await worker<{ ip: string }[]>`
        INSERT INTO edge_security_events (occurred_at, ray_id, rule_id, action, ip_prefix)
        SELECT '2026-12-20T12:00:00Z', ${ray}, 'rule-0330', 'challenge',
               network(set_masklen(ip, CASE family(ip) WHEN 4 THEN 24 ELSE 48 END))
          FROM (SELECT '198.51.100.23'::inet AS ip) AS t
        ON CONFLICT (occurred_at, ray_id) DO NOTHING
        RETURNING ip_prefix::text AS ip`;
      expect(rows.map((r) => r.ip)).toEqual(['198.51.100.0/24']);
    } finally {
      await owner`DELETE FROM edge_security_events WHERE ray_id = ${ray}`;
    }
  });

  test('a second run changes nothing', async () => {
    const shape = () => owner<{ what: string }[]>`
      SELECT 'col ' || attname || ' ' || format_type(atttypid, atttypmod) AS what
        FROM pg_attribute
       WHERE attrelid = 'edge_security_events'::regclass AND attnum > 0 AND NOT attisdropped
      UNION ALL
      SELECT 'con ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint
       WHERE conrelid = 'edge_security_events'::regclass
      UNION ALL
      SELECT 'idx ' || indexname FROM pg_indexes WHERE tablename = 'edge_security_events'
      ORDER BY 1`;
    // Run once first, so the snapshot is taken after every redefinition of an earlier run.
    await owner.unsafe(MIGRATION);
    const before = await shape();
    await owner.unsafe(MIGRATION);
    expect(await shape()).toEqual(before);
    expect(before.map((r) => r.what)).toContain('col ray_id text');
  });
});
