import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { acquireSharedTablesLock, databaseReady } from './test-env';

// Proves migration 0036_partition_ddl_lock_order.sql (MOD-01-WRK-followup-partition-ddl-deadlock,
// P-0305, TRX-179) on a real database.
//
// The races run on tables of this test's own, shaped like admin_users and admin_audit_log: a
// referenced table, a monthly-partitioned log whose foreign key points at it, and a child whose
// foreign key points at the log. A writer changes the referenced row and writes a log row in one
// transaction while ensure_monthly_partitions() adds a month. Before 0036 the DDL locked the log
// first and the referenced table second, so these races ended in 40P01, and in race C the writer
// was the victim. Now the DDL takes its locks first, in the writers' order, under a lock_timeout
// below the deadlock_timeout, so no writer fails and none waits long.
//
// The lock cover check runs on every partitioned table of the schema, in transactions that are
// rolled back: whatever the DDL locks on an existing table, lock_partitioned_table_for_ddl() has
// already locked at least as strongly, so the DDL never waits while holding the parent. Those are
// the real tables other suites write to at the same time, so the check takes its locks exactly as
// the two functions do: one deadline per try, half the deadlock_timeout (P-0323). With the 2 s it
// once used, it outwaited PostgreSQL's deadlock check against a live audit writer and was the
// victim (40P01 on CI, 11 Dec 2026); race D below reproduces that and shows the real deadline
// releases the writer instead.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const opts = { max: 1, onnotice: () => {} } as const;
const owner = postgres(urls.migration ?? '', opts);
const writer = postgres(urls.migration ?? '', opts);
const reader = postgres(urls.migration ?? '', opts);
const blocker = postgres(urls.migration ?? '', opts);
const blocker2 = postgres(urls.migration ?? '', opts);

const sfx = crypto.randomUUID().slice(0, 8);
const aux = `t0036_aux_${sfx}`; // sorts before ref: the helper locks it first
const ref = `t0036_ref_${sfx}`;
const log = `t0036_log_${sfx}`;
const child = `t0036_child_${sfx}`;
// Race F: a log with three referenced tables, locked by the helper in this order.
const [fa, fb, fc] = ['fa', 'fb', 'fc'].map((t) => `t0036_${t}_${sfx}`) as [string, string, string];
const logF = `t0036_logf_${sfx}`;
const code = (error: unknown) => (error as { code?: string }).code ?? String(error);

class Rollback extends Error {}

/** Lock modes, weakest first: a lock held in a later mode covers a request in an earlier one. */
const MODES = [
  'AccessShareLock',
  'RowShareLock',
  'RowExclusiveLock',
  'ShareUpdateExclusiveLock',
  'ShareLock',
  'ShareRowExclusiveLock',
  'ExclusiveLock',
  'AccessExclusiveLock',
];

/** The table locks this transaction holds, by table, strongest mode only. */
const tableLocks = async (tx: postgres.TransactionSql) => {
  const rows = await tx<{ rel: string; mode: string }[]>`
    SELECT c.oid::regclass::text AS rel, l.mode
      FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
     WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND c.relkind IN ('r', 'p')
       AND c.relnamespace = 'public'::regnamespace`;
  const held = new Map<string, number>();
  for (const { rel, mode } of rows)
    held.set(rel, Math.max(held.get(rel) ?? -1, MODES.indexOf(mode)));
  return held;
};

/** Monthly partition names as ensure_monthly_partitions() gives them. */
const part = (table: string, month: string) => `${table}_p${month.slice(0, 7).replace('-', '')}`;

let release: (() => Promise<void>) | undefined;

/** One try's wait, as ensure_monthly_partitions() and detach_monthly_partition() work it out. */
let tryWaitMs = 500;

/** A deadline `ms` from now, as text for the next statement (no rounding through a JS Date). */
const deadline = async (tx: postgres.TransactionSql, ms: number) => {
  const [row] = await tx<{ at: string }[]>`
      SELECT (clock_timestamp() + ${ms}::int * interval '1 millisecond')::text AS at`;
  return row?.at ?? '';
};

/**
 * detach_monthly_partition()'s tries, run here because it holds tables without a retention
 * period: per try, the helper (detach), then DETACH and DROP, every lock under one deadline `ms`
 * away; a 55P03 or 40P01 ends the try, and the next one starts after a short pause. Each failed
 * try's code goes into `failures`.
 */
const detachTries = async (
  parent: string,
  partition: string,
  ms: number,
  tries: number,
  failures: string[],
) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await owner.begin(async (tx) => {
        const at = await deadline(tx, ms);
        await tx`SELECT lock_partitioned_table_for_ddl(${parent}::regclass, true, ${at}::timestamptz)`;
        await tx`SELECT lock_timeout_until(${at}::timestamptz)`;
        await tx.unsafe(`ALTER TABLE ${parent} DETACH PARTITION ${partition}`);
        await tx`SELECT lock_timeout_until(${at}::timestamptz)`;
        await tx.unsafe(`DROP TABLE ${partition}`);
      });
      return 'ok';
    } catch (error) {
      const failed = code(error);
      failures.push(failed);
      if (attempt >= tries || !['55P03', '40P01'].includes(failed)) return failed;
      await Bun.sleep(50 * attempt + Math.random() * 100);
    }
  }
};

beforeAll(async () => {
  if (!ready) return;
  const [wait] = await owner<{ ms: number }[]>`
      SELECT least(500, extract(epoch FROM current_setting('deadlock_timeout')::interval) * 500)::int AS ms`;
  tryWaitMs = wait?.ms ?? tryWaitMs;
  await owner.unsafe(`
    CREATE TABLE ${aux} (id int PRIMARY KEY, n int NOT NULL DEFAULT 0);
    CREATE TABLE ${ref} (id int PRIMARY KEY, n int NOT NULL DEFAULT 0);
    CREATE TABLE ${log} (id bigint GENERATED ALWAYS AS IDENTITY, ref_id int NOT NULL REFERENCES ${ref},
                         aux_id int REFERENCES ${aux},
                         at timestamptz NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
    CREATE TABLE ${child} (log_id bigint, log_at timestamptz, FOREIGN KEY (log_id, log_at) REFERENCES ${log});
    INSERT INTO ${ref} (id) VALUES (1);
    INSERT INTO ${aux} (id) VALUES (1);
    CREATE TABLE ${fa} (id int PRIMARY KEY, n int NOT NULL DEFAULT 0);
    CREATE TABLE ${fb} (id int PRIMARY KEY, n int NOT NULL DEFAULT 0);
    CREATE TABLE ${fc} (id int PRIMARY KEY, n int NOT NULL DEFAULT 0);
    CREATE TABLE ${logF} (id bigint GENERATED ALWAYS AS IDENTITY, a int REFERENCES ${fa},
                          b int REFERENCES ${fb}, c int REFERENCES ${fc},
                          at timestamptz NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at);
    INSERT INTO ${fa} (id) VALUES (1);
    INSERT INTO ${fb} (id) VALUES (1);
    INSERT INTO ${fc} (id) VALUES (1);`);
  await owner`SELECT ensure_monthly_partitions(${log}, '2039-12-01'::date, 1)`;
  await owner`SELECT ensure_monthly_partitions(${logF}, '2039-12-01'::date, 1)`;
});

afterAll(async () => {
  if (ready)
    await owner.unsafe(
      `DROP TABLE IF EXISTS ${child}, ${log}, ${ref}, ${aux}, ${logF}, ${fa}, ${fb}, ${fc} CASCADE`,
    );
  await release?.();
  await Promise.all([owner.end(), writer.end(), reader.end(), blocker.end(), blocker2.end()]);
});

type Race = 'A' | 'B' | 'C' | 'E' | 'F';

/**
 * One race. A: the writer changes the referenced row, then writes a log row (an admin action and
 * its audit row). B: the other way round. C: as A, with a reader holding the log when the DDL
 * starts, so the writer waits first; before 0036 the writer was the deadlock victim. E: the
 * writer has written its log row; the DDL holds aux while it waits on ref (another writer has
 * it), the writer then waits on aux, and the DDL turns to the log last. The writer waited first,
 * so only the DDL's lock_timeout (shorter than the deadlock_timeout) keeps it from being the victim.
 * F (found in review): on a log with three referenced tables, the DDL holds the first while it
 * waits 450 ms on the second and 900 ms on the third, and the writer waits on the first. Each
 * wait is under 500 ms, so only one deadline for all the locks of a try keeps the writer safe.
 */
const race = async (kind: Race, month: string) => {
  let ddl: Promise<string> = Promise.resolve('not started');
  let readerDone: Promise<unknown> = Promise.resolve();
  let blockerDone: Promise<unknown> = Promise.resolve();
  let writerWaitMs = 0;
  const timed = async (query: () => PromiseLike<unknown>) => {
    const started = performance.now();
    await query();
    writerWaitMs = Math.max(writerWaitMs, performance.now() - started);
  };
  const startDdl = () => {
    ddl =
      owner`SELECT ensure_monthly_partitions(${kind === 'F' ? logF : log}, ${month}::date, 1)`.then(
        () => 'ok',
        (error) => code(error),
      );
  };
  const written = await writer
    .begin(async (tx) => {
      const touch = () => tx.unsafe(`UPDATE ${ref} SET n = n + 1 WHERE id = 1`);
      const write = () => tx.unsafe(`INSERT INTO ${log} (ref_id, at) VALUES (1, '2039-12-15')`);
      if (kind === 'F') {
        await tx.unsafe(`INSERT INTO ${logF} (a, b, c, at) VALUES (1, 1, 1, '2039-12-15')`);
        const hold = (sql: postgres.Sql, table: string, ms: number) =>
          sql.begin(async (b) => {
            await b.unsafe(`UPDATE ${table} SET n = n + 1 WHERE id = 1`);
            await Bun.sleep(ms);
          });
        blockerDone = Promise.all([hold(blocker, fb, 450), hold(blocker2, fc, 900)]);
        await Bun.sleep(50);
        startDdl();
        await Bun.sleep(100);
        await timed(() => tx.unsafe(`UPDATE ${fa} SET n = n + 1 WHERE id = 1`));
        return;
      }
      if (kind === 'E') {
        await write();
        blockerDone = blocker.begin(async (b) => {
          await b.unsafe(`UPDATE ${ref} SET n = n + 1 WHERE id = 1`);
          await Bun.sleep(300);
        });
        await Bun.sleep(50);
        startDdl();
        await Bun.sleep(100);
        await timed(() => tx.unsafe(`UPDATE ${aux} SET n = n + 1 WHERE id = 1`));
        return;
      }
      if (kind === 'B') {
        await timed(write);
        startDdl();
        await Bun.sleep(300);
        await timed(touch);
        return;
      }
      await timed(touch);
      if (kind === 'C') {
        readerDone = reader.begin(async (r) => {
          await r.unsafe(`SELECT count(*) FROM ${log}`);
          await Bun.sleep(700);
        });
        await Bun.sleep(50);
      }
      startDdl();
      await Bun.sleep(kind === 'C' ? 100 : 300);
      await timed(write);
    })
    .then(
      () => 'ok',
      (error) => code(error),
    );
  const made = await ddl;
  await Promise.all([readerDone, blockerDone]);
  return { written, made, writerWaitMs };
};

describe.skipIf(!ready)('migration 0036: partition DDL takes its locks first, in order', () => {
  test('both functions stay SECURITY DEFINER with a pinned search_path; no app role runs the helper', async () => {
    const rows = await owner<{ name: string; definer: boolean; config: string[] | null }[]>`
      SELECT proname AS name, prosecdef AS definer, proconfig AS config FROM pg_proc
       WHERE proname IN ('ensure_monthly_partitions', 'detach_monthly_partition')
       ORDER BY proname`;
    expect([...rows]).toEqual([
      { name: 'detach_monthly_partition', definer: true, config: ['search_path=public, pg_temp'] },
      { name: 'ensure_monthly_partitions', definer: true, config: ['search_path=public, pg_temp'] },
    ]);
    const roles = await owner<{ role: string; allowed: boolean }[]>`
      SELECT r AS role,
             has_function_privilege(r, f, 'EXECUTE') AS allowed
        FROM unnest(ARRAY['app_api', 'app_admin_api', 'app_worker', 'app_queue', 'app_readonly', 'app_backup']) AS r,
             unnest(ARRAY['lock_partitioned_table_for_ddl(regclass, boolean, timestamptz)', 'lock_timeout_until(timestamptz)']) AS f`;
    expect(roles.filter((r) => r.allowed)).toEqual([]);
  });

  test('races A, B, C, E and F: no deadlock, the writer never fails, the month is made', async () => {
    const months = [
      '2040-01',
      '2040-02',
      '2040-03',
      '2040-04',
      '2040-05',
      '2040-06',
      '2040-08',
      '2040-09',
      '2040-10',
      '2040-11',
    ];
    const kinds: Race[] = ['A', 'B', 'C', 'E', 'F', 'A', 'B', 'C', 'E', 'F'];
    for (const [i, kind] of kinds.entries()) {
      const month = `${months[i]}-01`;
      const out = await race(kind, month);
      expect({ kind, ...out, writerWaitMs: undefined }).toEqual({
        kind,
        written: 'ok',
        made: 'ok',
        writerWaitMs: undefined,
      });
      // A writer waits for the DDL at most one try's deadline (500 ms), never the deadlock_timeout.
      expect(out.writerWaitMs).toBeLessThan(1000);
      const [row] = await owner<{ found: boolean }[]>`
          SELECT to_regclass(${part(kind === 'F' ? logF : log, month)}) IS NOT NULL AS found`;
      expect(row?.found).toBe(true);
    }
  }, 60_000);

  test('a table held through every try: 55P03 after 5 tries of 500 ms, and the writer is unharmed', async () => {
    const month = '2040-07-01';
    let failure: { code?: string; message?: string } = {};
    let ddlMs = 0;
    await writer.begin(async (tx) => {
      await tx.unsafe(`UPDATE ${ref} SET n = n + 1 WHERE id = 1`);
      const started = performance.now();
      await owner`SELECT ensure_monthly_partitions(${log}, ${month}::date, 1)`.catch((error) => {
        failure = error as typeof failure;
      });
      ddlMs = performance.now() - started;
      await tx.unsafe(`INSERT INTO ${log} (ref_id, at) VALUES (1, '2039-12-15')`);
    });
    expect(failure.code).toBe('55P03');
    expect(failure.message).toBe(
      `ensure_monthly_partitions: ${part(log, month)} stayed locked through 5 tries of 500ms`,
    );
    // 5 waits of 500 ms and 4 pauses of at most 0.35 s.
    expect(ddlMs).toBeGreaterThan(2_500);
    expect(ddlMs).toBeLessThan(5_000);
    // The caller's own lock_timeout is unchanged after the function returns.
    const [setting] = await owner<{ lock_timeout: string }[]>`SHOW lock_timeout`;
    expect(setting?.lock_timeout).toBe('0');
    // Nothing was made; the next run makes it.
    await owner`SELECT ensure_monthly_partitions(${log}, ${month}::date, 1)`;
    const [row] = await owner<{ found: boolean }[]>`
        SELECT to_regclass(${part(log, month)}) IS NOT NULL AS found`;
    expect(row?.found).toBe(true);
  }, 30_000);

  /**
   * Race D, the shape CI hit on 11 Dec 2026 (P-0323): the writer has written its log row, so it
   * holds the log and the referenced row's key share, but not aux. A detach try then holds aux and
   * child and waits on ref; the writer turns to aux and waits on the try. The try waited first, so
   * PostgreSQL's deadlock check runs in it once it has waited the deadlock_timeout.
   */
  const raceD = async (month: string, ms: number, tries: number) => {
    await owner`SELECT ensure_monthly_partitions(${log}, ${month}::date, 1)`;
    let made: Promise<string> = Promise.resolve('not started');
    let writerWaitMs = 0;
    const failures: string[] = [];
    const written = await writer
      .begin(async (tx) => {
        await tx.unsafe(`INSERT INTO ${log} (ref_id, at) VALUES (1, '2039-12-15')`);
        made = detachTries(log, part(log, month), ms, tries, failures);
        await Bun.sleep(100);
        const started = performance.now();
        await tx.unsafe(`UPDATE ${aux} SET n = n + 1 WHERE id = 1`);
        writerWaitMs = performance.now() - started;
      })
      .then(
        () => 'ok',
        (error) => code(error),
      );
    return { written, made: await made, writerWaitMs, failures };
  };

  test('race D: a detach try that waits past the deadlock_timeout is the 40P01 victim (as on CI)', async () => {
    const out = await raceD('2041-05-01', 2_000, 1);
    expect({ written: out.written, made: out.made }).toEqual({ written: 'ok', made: '40P01' });
    const [row] = await owner<{ found: boolean }[]>`
        SELECT to_regclass(${part(log, '2041-05-01')}) IS NOT NULL AS found`;
    expect(row?.found).toBe(true);
  }, 30_000);

  test('race D with the functions’ deadline: the try gives up first, the writer goes on, the next try detaches', async () => {
    const out = await raceD('2041-06-01', tryWaitMs, 5);
    expect({ written: out.written, made: out.made }).toEqual({ written: 'ok', made: 'ok' });
    // The first try timed out (55P03) before PostgreSQL's deadlock check could run in it: no 40P01.
    expect(out.failures[0]).toBe('55P03');
    expect(out.failures).not.toContain('40P01');
    expect(out.writerWaitMs).toBeLessThan(1000);
    const [row] = await owner<{ found: boolean }[]>`
        SELECT to_regclass(${part(log, '2041-06-01')}) IS NOT NULL AS found`;
    expect(row?.found).toBe(false);
  }, 30_000);

  test('every partitioned table: the helper locks, before the DDL, every table the DDL locks', async () => {
    // Partition DDL on the real tables, rolled back; the db clean-ups wait meanwhile. Other suites'
    // writers do not take that lock, so every lock here keeps the functions' deadline per try.
    release = await acquireSharedTablesLock(urls.migration);
    const parents = await owner<{ parent: string; oldest: string | null }[]>`
        SELECT p.oid::regclass::text AS parent,
               (SELECT min(c.oid::regclass::text) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
                 WHERE i.inhparent = p.oid AND c.relname ~ '_p[0-9]{6}$') AS oldest
          FROM pg_partitioned_table pt JOIN pg_class p ON p.oid = pt.partrelid
         WHERE p.relnamespace = 'public'::regnamespace`;
    expect(parents.length).toBeGreaterThanOrEqual(9);
    const uncovered: string[] = [];
    const check = async (parent: string, detach: boolean, ddl: string[]) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await owner.begin(async (tx) => {
            const at = await deadline(tx, tryWaitMs);
            await tx`SELECT lock_partitioned_table_for_ddl(${parent}::regclass, ${detach}, ${at}::timestamptz)`;
            const before = await tableLocks(tx);
            for (const statement of ddl) {
              await tx`SELECT lock_timeout_until(${at}::timestamptz)`;
              await tx.unsafe(statement);
            }
            for (const [rel, mode] of await tableLocks(tx)) {
              // The parent's own partitions (new, detached, default) are reached through the
              // parent, which the helper locked last and most strongly.
              if (rel.startsWith(`${parent}_`)) continue;
              if ((before.get(rel) ?? -1) < mode) {
                uncovered.push(`${detach ? 'detach' : 'create'} ${parent}: ${rel} ${MODES[mode]}`);
              }
            }
            throw new Rollback();
          });
        } catch (error) {
          if (error instanceof Rollback) return;
          // The real tables are busy on CI: more tries than the functions' 5, each as short.
          if (attempt < 20 && code(error) === '55P03') {
            await Bun.sleep(50 + Math.random() * 100);
            continue;
          }
          throw error;
        }
      }
    };
    for (const { parent, oldest } of parents) {
      const month = '2041-03';
      await check(parent, false, [
        `CREATE TABLE ${parent}_p${month.replace('-', '')} PARTITION OF ${parent}
             FOR VALUES FROM ('${month}-01 00:00+00') TO ('2041-04-01 00:00+00')`,
      ]);
      if (oldest) {
        await check(parent, true, [
          `ALTER TABLE ${parent} DETACH PARTITION ${oldest}`,
          `DROP TABLE ${oldest}`,
        ]);
      }
    }
    expect(uncovered).toEqual([]);
    await release();
    release = undefined;
  }, 60_000);
});
