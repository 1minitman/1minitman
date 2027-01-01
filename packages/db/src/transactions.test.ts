import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDatabase, STATEMENT_TIMEOUT_MS, type Database } from './client';
import { databaseReady, withSharedTablesLock } from './test-env';
import {
  allowIdle,
  IDLE_MARGIN_MS,
  idleAllowanceMs,
  TransactionContextError,
  type Tx,
  withAdminTx,
  withMemberTx,
  withWorkerTx,
} from './transactions';
import { VENDOR_TIMEOUTS, vendorIdleMs } from './vendor-timeouts';

// Unit checks: no query is sent, so an unreachable URL is enough (postgres.js connects lazily).
const offline = (surface: Database['surface']) =>
  createDatabase({ url: 'postgres://nobody@127.0.0.1:1/none', surface, appEnv: 'local', max: 1 });

describe('transaction helpers refuse the wrong pool or a bad member id', () => {
  const pools = { member: offline('member'), admin: offline('admin'), worker: offline('worker') };
  afterAll(() => Promise.all(Object.values(pools).map((p) => p.close())));
  const id = '0190a3c4-0000-7000-8000-000000000001';
  const noop = () => Promise.resolve(1);

  test('withMemberTx runs only on the member pool', async () => {
    for (const pool of [pools.admin, pools.worker]) {
      await expect(withMemberTx(pool, id, noop)).rejects.toBeInstanceOf(TransactionContextError);
    }
  });

  test('withAdminTx runs only on the admin pool', async () => {
    for (const pool of [pools.member, pools.worker]) {
      await expect(withAdminTx(pool, noop)).rejects.toBeInstanceOf(TransactionContextError);
    }
  });

  test('withWorkerTx runs only on the worker pool', async () => {
    for (const pool of [pools.member, pools.admin]) {
      await expect(withWorkerTx(pool, noop)).rejects.toBeInstanceOf(TransactionContextError);
    }
  });

  test('withMemberTx refuses a member id that is not a UUID', async () => {
    for (const bad of ['', 'abc', `${id}'; --`, ` ${id}`, '00000000-0000-0000-0000-00000000000g']) {
      await expect(withMemberTx(pools.member, bad, noop)).rejects.toBeInstanceOf(
        TransactionContextError,
      );
    }
  });

  test('P-1144: each pool carries its surface statement limit, and refuses a bad one', () => {
    expect(pools.member.statementTimeoutMs).toBe(5_000);
    expect(pools.admin.statementTimeoutMs).toBe(15_000);
    expect(pools.worker.statementTimeoutMs).toBe(120_000);
    expect(STATEMENT_TIMEOUT_MS).toEqual({ member: 5_000, admin: 15_000, worker: 120_000 });
    for (const bad of [0, -1, 1.5]) {
      expect(() =>
        createDatabase({
          url: 'postgres://x@127.0.0.1:1/none',
          surface: 'member',
          appEnv: 'local',
          statementTimeoutMs: bad,
        }),
      ).toThrow(/statementTimeoutMs/);
    }
  });

  test('createDatabase requires the environment name', () => {
    expect(() =>
      createDatabase({ url: 'postgres://x@127.0.0.1:1/none', surface: 'member', appEnv: '' }),
    ).toThrow(/appEnv/);
  });
});

// Behaviour on PostgreSQL 16 (`pnpm services:up && pnpm db:migrate && pnpm db:roles`).
const urls = {
  member: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);

const rows = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

describe.skipIf(!ready)('row-level security context on PostgreSQL', () => {
  let member: Database;
  let admin: Database;
  let worker: Database;
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();

  beforeAll(async () => {
    member = createDatabase({
      url: urls.member ?? '',
      surface: 'member',
      appEnv: 'staging',
      max: 2,
    });
    admin = createDatabase({ url: urls.admin ?? '', surface: 'admin', appEnv: 'staging', max: 1 });
    worker = createDatabase({ url: urls.worker ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    await withAdminTx(admin, async (tx) => {
      for (const id of [a, b]) {
        await tx.execute(
          sql`INSERT INTO users (id, email, first_name) VALUES (${id}, ${`rls-${id}@example.test`}, 'Test')`,
        );
      }
      await tx.execute(
        sql`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${a}, ${b}, 'chat_actions'), (${b}, ${a}, 'chat_actions')`,
      );
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(() =>
      withAdminTx(admin, (tx) => tx.execute(sql`DELETE FROM users WHERE id IN (${a}, ${b})`)),
    );
    await Promise.all([member.close(), admin.close(), worker.close()]);
  }, 120_000);

  const ownBlocks = (tx: Tx) =>
    rows<{ blocker_id: string }>(
      tx,
      sql`SELECT blocker_id FROM blocks WHERE blocker_id IN (${a}, ${b}) OR blocked_id IN (${a}, ${b})`,
    );

  test('two members on parallel connections each see only their own rows', async () => {
    // Both transactions are open at once: each waits until the other has set its context.
    let arrived = 0;
    let release: () => void = () => {};
    const bothOpen = new Promise<void>((resolve) => (release = resolve));
    const meet = async () => {
      arrived += 1;
      if (arrived === 2) release();
      await bothOpen;
    };
    const run = (me: string, other: string) =>
      withMemberTx(member, me, async (tx) => {
        await meet();
        const [ctx] = await rows<{ pid: number; me: string }>(
          tx,
          sql`SELECT pg_backend_pid() AS pid, app_current_user_id()::text AS me`,
        );
        const visible = await ownBlocks(tx);
        const theirs = await rows(tx, sql`SELECT 1 FROM blocks WHERE blocker_id = ${other}`);
        return { pid: ctx?.pid, me: ctx?.me, visible, theirs };
      });

    const [ra, rb] = await Promise.all([run(a, b), run(b, a)]);
    expect(ra.pid).not.toBe(rb.pid);
    expect(ra.me).toBe(a);
    expect(rb.me).toBe(b);
    expect(ra.visible.map((r) => r.blocker_id)).toEqual([a]);
    expect(rb.visible.map((r) => r.blocker_id)).toEqual([b]);
    expect(ra.theirs).toHaveLength(0);
    expect(rb.theirs).toHaveLength(0);
  });

  test('without a member context the member login sees none of the owner-only rows', async () => {
    const found = await member.sql`SELECT 1 FROM blocks WHERE blocker_id IN (${a}, ${b})`;
    expect(found).toHaveLength(0);
  });

  test('the member context ends with the transaction and does not leak to the next query', async () => {
    const single = createDatabase({
      url: urls.member ?? '',
      surface: 'member',
      appEnv: 'staging',
      max: 1,
    });
    try {
      await withMemberTx(single, a, (tx) => ownBlocks(tx));
      const [after] =
        await single.sql`SELECT coalesce(current_setting('app.user_id', true), '') AS v`;
      expect(after?.v).toBe('');
      expect(await single.sql`SELECT 1 FROM blocks WHERE blocker_id = ${a}`).toHaveLength(0);
    } finally {
      await single.close();
    }
  });

  test('a member cannot write a row in another member’s name', async () => {
    // Refused by the blocks_own WITH CHECK policy (42501), not by any other constraint.
    const error = await withMemberTx(member, a, (tx) =>
      tx.execute(
        sql`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${b}, ${a}, 'report')`,
      ),
    ).then(
      () => null,
      (e: unknown) => e as { cause?: { code?: string; message?: string } },
    );
    expect(error?.cause?.code).toBe('42501');
    expect(error?.cause?.message).toMatch(/row-level security/);
  });

  test('an error inside the callback rolls the whole transaction back', async () => {
    const boom = new Error('rollback');
    await expect(
      withMemberTx(member, a, async (tx) => {
        await tx.execute(
          sql`UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list' WHERE blocker_id = ${a}`,
        );
        throw boom;
      }),
    ).rejects.toBe(boom);
    const still = await withAdminTx(admin, (tx) =>
      rows<{ n: number }>(
        tx,
        sql`SELECT count(*)::int AS n FROM blocks WHERE blocker_id = ${a} AND unblocked_at IS NULL`,
      ),
    );
    expect(still[0]?.n).toBe(1);
  });

  test('admin and worker transactions bypass row-level security and carry no member context', async () => {
    for (const run of [
      (fn: (tx: Tx) => Promise<unknown>) => withAdminTx(admin, fn),
      (fn: (tx: Tx) => Promise<unknown>) => withWorkerTx(worker, fn),
    ]) {
      const result = (await run(async (tx) => {
        const [ctx] = await rows<{ me: string | null }>(
          tx,
          sql`SELECT app_current_user_id() AS me`,
        );
        return { me: ctx?.me, visible: await ownBlocks(tx) };
      })) as { me: string | null; visible: unknown[] };
      expect(result.me).toBeNull();
      expect(result.visible).toHaveLength(2);
    }
  });

  test('an admin transaction clears a stray member id the connection was left with', async () => {
    // The admin pool has one connection: a session-level value set here is on the connection the
    // next transaction gets.
    await admin.db.execute(sql`SELECT set_config('app.user_id', ${a}, false)`);
    try {
      const me = await withAdminTx(admin, (tx) =>
        rows<{ me: string | null }>(tx, sql`SELECT app_current_user_id() AS me`),
      );
      expect(me[0]?.me).toBeNull();
    } finally {
      await admin.db.execute(sql`SELECT set_config('app.user_id', '', false)`);
    }
  });

  test('app.env comes from the login, with APP_ENV only as the in-transaction fallback', async () => {
    // No startup parameter: outside a transaction the session shows the role setting, which is
    // unset on the local roles, so app_env() reports its default.
    const [outside] = await member.sql`SELECT app_env() AS e`;
    expect(outside?.e).toBe('development');
    const inside = await withWorkerTx(worker, (tx) =>
      rows<{ e: string }>(tx, sql`SELECT app_env() AS e`),
    );
    expect(inside[0]?.e).toBe('local');
  });

  test('a session value (as from ALTER ROLE … SET app.env) wins over APP_ENV', async () => {
    const pinned = createDatabase({
      url: urls.admin ?? '',
      surface: 'admin',
      appEnv: 'production',
      max: 1,
    });
    try {
      await pinned.sql`SET app.env = 'staging'`;
      const inside = await withAdminTx(pinned, (tx) =>
        rows<{ e: string }>(tx, sql`SELECT app_env() AS e`),
      );
      expect(inside[0]?.e).toBe('staging');
    } finally {
      await pinned.close();
    }
  });

  describe('four-eyes on config writes follows app.env', () => {
    // Keys come from migrations and the admin API only updates a row (0095): the write is a
    // version bump on a seeded key, which the trigger counts as a change, never as bookkeeping.
    const key = 'intro.seconds';
    const insert = (tx: Tx) =>
      tx.execute(sql`UPDATE remote_config SET version = version + 1 WHERE key = ${key}`);
    const versionOf = async () =>
      Number(
        (
          await admin.sql<
            { v: number }[]
          >`SELECT version AS v FROM remote_config WHERE key = ${key}`
        )[0]?.v,
      );
    const sentinel = new Error('roll back the test row');

    test('production refuses a config change without an approval', async () => {
      const prod = createDatabase({
        url: urls.admin ?? '',
        surface: 'admin',
        appEnv: 'production',
        max: 1,
      });
      try {
        const error = await withAdminTx(prod, insert).then(
          () => null,
          (e: unknown) => e as { cause?: { code?: string; message?: string } },
        );
        expect(error?.cause?.code).toBe('42501');
        expect(error?.cause?.message).toMatch(/four-eyes/);
      } finally {
        await prod.close();
      }
    });

    test('staging allows the same change', async () => {
      const before = await versionOf();
      await expect(
        withAdminTx(admin, async (tx) => {
          await insert(tx);
          throw sentinel;
        }),
      ).rejects.toBe(sentinel);
      expect(await versionOf()).toBe(before);
    });
  });

  // P-1144 (TRX-918): the helpers set the pool's statement limit for their own transaction only.
  describe.skipIf(!ready)('statement limit inside the transaction helpers (P-1144)', () => {
    const pool = (
      surface: Database['surface'],
      url: string | undefined,
      statementTimeoutMs?: number,
    ) =>
      createDatabase({
        url: url ?? '',
        surface,
        appEnv: 'local',
        max: 1,
        ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
      });
    const setting = async (tx: Tx) =>
      (await rows<{ v: string }>(tx, sql`SELECT current_setting('statement_timeout') AS v`))[0]?.v;
    const id = crypto.randomUUID();

    test('each helper runs with its pool limit, and the limit ends with the transaction', async () => {
      const member = pool('member', urls.member, 250);
      const admin = pool('admin', urls.admin, 300);
      const worker = pool('worker', urls.worker, 350);
      try {
        expect(await withMemberTx(member, id, setting)).toBe('250ms');
        expect(await withAdminTx(admin, setting)).toBe('300ms');
        expect(await withWorkerTx(worker, setting)).toBe('350ms');
        // Outside a helper the connection is back to its login's default, not the helper's value.
        const [after] = await member.sql`SELECT current_setting('statement_timeout') AS v`;
        expect(after?.v).not.toBe('250ms');
      } finally {
        await Promise.all([member.close(), admin.close(), worker.close()]);
      }
    });

    test('a statement past the limit is cancelled with SQLSTATE 57014; one within it is not', async () => {
      const member = pool('member', urls.member, 200);
      try {
        // Control: well inside the limit.
        await withMemberTx(member, id, (tx) => tx.execute(sql`SELECT pg_sleep(0.01)`));
        let code: unknown;
        try {
          await withMemberTx(member, id, (tx) => tx.execute(sql`SELECT pg_sleep(2)`));
        } catch (error) {
          let e: unknown = error;
          while (e && typeof e === 'object' && !('code' in e) && 'cause' in e) e = e.cause;
          code = (e as { code?: unknown } | undefined)?.code;
        }
        expect(code).toBe('57014');
      } finally {
        await member.close();
      }
    });
  });

  // P-1390 (TRX-1165; coordinator, 1 Jan 2027): a transaction the app leaves idle is ended by the
  // server after the pool's limit, so the locks it holds are freed for whoever waits behind it. The
  // control is the cascade a full api run hit on 31 Dec 2026: a transaction opened without the
  // guard stalls in the app while holding a lock (here an advisory lock, as admin_audit_chain()
  // takes, held to commit), and the next transaction that needs it waits until its own statement
  // limit cancels it (57014) — for as long as the stalled one lives.
  describe.skipIf(!ready)('idle transaction limit inside the transaction helpers (P-1390)', () => {
    const LIMIT_MS = 400;
    const pool = () =>
      createDatabase({
        url: urls.admin ?? '',
        surface: 'admin',
        appEnv: 'local',
        max: 2,
        statementTimeoutMs: LIMIT_MS,
      });
    const key = () => Math.floor(Math.random() * 2 ** 40);
    const codeOf = (error: unknown) => {
      let e: unknown = error;
      while (e && typeof e === 'object' && !('code' in e) && 'cause' in e) e = e.cause;
      return (e as { code?: unknown } | undefined)?.code;
    };
    const stall = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** Whether a second transaction on the same pool gets the lock within the pool's limit. */
    const takes = async (database: Database, lock: number) => {
      try {
        await withAdminTx(database, (tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(${lock})`));
        return 'taken';
      } catch (error) {
        return codeOf(error);
      }
    };

    test('each helper sets the limit for its own transaction only', async () => {
      const database = pool();
      try {
        const value = await withAdminTx(
          database,
          async (tx) =>
            (
              await rows<{ v: string }>(
                tx,
                sql`SELECT current_setting('idle_in_transaction_session_timeout') AS v`,
              )
            )[0]?.v,
        );
        expect(value).toBe(`${LIMIT_MS}ms`);
        const [after] =
          await database.sql`SELECT current_setting('idle_in_transaction_session_timeout') AS v`;
        expect(after?.v).not.toBe(`${LIMIT_MS}ms`);
      } finally {
        await database.close();
      }
    });

    test('a helper transaction stalled in the app is ended and its lock freed; the next one proceeds', async () => {
      const database = pool();
      const lock = key();
      try {
        // The holder takes the lock, then waits on the app far past the limit.
        const holder = withAdminTx(database, async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${lock})`);
          await stall(LIMIT_MS * 4);
          await tx.execute(sql`SELECT 1`);
        });
        const holderOutcome = holder.then(
          () => 'committed',
          (error: unknown) => codeOf(error) ?? 'ended',
        );
        await stall(LIMIT_MS * 2);
        // The server has ended the idle holder: the lock is free.
        expect(await takes(database, lock)).toBe('taken');
        // And the holder learns it: its next statement fails; nothing it did committed.
        expect(await holderOutcome).not.toBe('committed');
      } finally {
        await database.close();
      }
    });

    test('allowIdle: one transaction may wait longer on named outside work; the next is back to the limit', async () => {
      const database = pool();
      try {
        const lock = key();
        // Allowed well past the stall: the holder commits, and keeps its lock until then.
        const holder = withAdminTx(database, async (tx) => {
          await allowIdle(tx, LIMIT_MS * 10, 'test: outside work');
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${lock})`);
          await stall(LIMIT_MS * 3);
          await tx.execute(sql`SELECT 1`);
          return 'committed';
        });
        expect(await holder).toBe('committed');
        const value = await withAdminTx(
          database,
          async (tx) =>
            (
              await rows<{ v: string }>(
                tx,
                sql`SELECT current_setting('idle_in_transaction_session_timeout') AS v`,
              )
            )[0]?.v,
        );
        expect(value).toBe(`${LIMIT_MS}ms`);
      } finally {
        await database.close();
      }
    });

    test('allowIdle refuses a missing reason or a bad number; the allowance adds its margin', async () => {
      const database = pool();
      try {
        await withAdminTx(database, async (tx) => {
          await expect(allowIdle(tx, 1000, '  ')).rejects.toBeInstanceOf(TransactionContextError);
          await expect(allowIdle(tx, 0, 'why')).rejects.toBeInstanceOf(TransactionContextError);
          await expect(allowIdle(tx, 1.5, 'why')).rejects.toBeInstanceOf(TransactionContextError);
        });
      } finally {
        await database.close();
      }
      expect(idleAllowanceMs(1000)).toBe(1000 + IDLE_MARGIN_MS);
      expect(idleAllowanceMs(1000, 3)).toBe(3000 + IDLE_MARGIN_MS);
      expect(idleAllowanceMs(1000, 0)).toBe(1000 + IDLE_MARGIN_MS);
      expect(vendorIdleMs('vendors.r2.timeout_ms', 2)).toBe(
        VENDOR_TIMEOUTS['vendors.r2.timeout_ms'].max * 2 + IDLE_MARGIN_MS,
      );
    });

    test('control: without the guard the stalled holder keeps the lock and the next one fails 57014', async () => {
      const database = pool();
      const lock = key();
      let release = () => {};
      const stalled = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        // A raw transaction: no helper, so no idle limit (the connection's default is none).
        const holder = database.db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('idle_in_transaction_session_timeout', '0', true)`,
          );
          await tx.execute(sql`SELECT pg_advisory_xact_lock(${lock})`);
          await stalled;
        });
        await stall(LIMIT_MS * 2);
        // The waiter's own statement limit cancels it: the cascade's error.
        expect(await takes(database, lock)).toBe('57014');
        release();
        await holder;
        // Once the holder ends, the lock is free again.
        expect(await takes(database, lock)).toBe('taken');
      } finally {
        release();
        await database.close();
      }
    });
  });
});
