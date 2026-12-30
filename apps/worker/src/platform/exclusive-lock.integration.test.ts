import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import {
  createExclusiveLock,
  ExclusiveBusyError,
  ExclusiveLockLostError,
  exclusiveLockKey,
  type ExclusiveLock,
} from './exclusive-lock';
import { databaseTestsReady, migrationUrl, queueUrl } from './test-database';

// P-1286 (TRX-1060, GAP-MOD16-48): the data-destruction lock on PostgreSQL, through the queue
// login's direct connection as the worker takes it. Another session stands in for another worker.

const ready = databaseTestsReady && Boolean(queueUrl) && Boolean(migrationUrl);
const KEY = exclusiveLockKey('data-destruction');

describe.skipIf(!ready)('the exclusive lock on PostgreSQL (P-1286)', () => {
  let lock: ExclusiveLock;
  let other: postgres.Sql;
  let admin: postgres.Sql;

  beforeAll(() => {
    lock = createExclusiveLock({ url: queueUrl ?? '', applicationName: 'p1286-test' });
    other = postgres(queueUrl ?? '', { max: 1, onnotice: () => {} });
    admin = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await other`SELECT pg_advisory_unlock_all()`;
    await Promise.all([lock.close(), other.end(), admin.end()]);
  });

  /** Whether another session can take the lock now (and lets it go again). */
  const free = async () => {
    const [row] = await other<
      { held: boolean }[]
    >`SELECT pg_try_advisory_lock(hashtext(${KEY})) AS held`;
    if (row?.held) await other`SELECT pg_advisory_unlock(hashtext(${KEY}))`;
    return row?.held ?? false;
  };

  /**
   * Whether some session holds the lock, read from pg_locks without taking it (a bigint advisory
   * key is split into classid and objid; hashtext's int4 is sign-extended).
   */
  const held = async () => {
    const [row] = await other<{ held: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
         WHERE locktype = 'advisory' AND granted AND objsubid = 1
           AND objid = (hashtext(${KEY})::bigint & 4294967295)::oid
      ) AS held`;
    return row?.held ?? false;
  };

  /** Polls `check` every 20 ms until it returns `want`, for at most 5 s; the last value. */
  const until = async (check: () => Promise<boolean>, want: boolean) => {
    let value = await check();
    for (let waited = 0; value !== want && waited < 5000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      value = await check();
    }
    return value;
  };

  test('held for the whole run, across statements, and free after', async () => {
    const during = await lock.run('data-destruction', async () => [await free(), await free()]);
    expect(during).toEqual([false, false]);
    expect(await free()).toBe(true);
  });

  test('released after the work throws, and the error is the work’s', async () => {
    await expect(
      lock.run('data-destruction', () => Promise.reject(new Error('purge failed'))),
    ).rejects.toThrow('purge failed');
    expect(await free()).toBe(true);
  });

  test('while another session holds it: busy, and the work never starts', async () => {
    await other`SELECT pg_advisory_lock(hashtext(${KEY}))`;
    let started = false;
    try {
      await expect(
        lock.run('data-destruction', () => ((started = true), Promise.resolve())),
      ).rejects.toBeInstanceOf(ExclusiveBusyError);
      expect(started).toBe(false);
    } finally {
      await other`SELECT pg_advisory_unlock(hashtext(${KEY}))`;
    }
  });

  test('two runs at once: one runs, the other is busy', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = lock.run('data-destruction', () => gate);
    // The first has taken the lock once pg_locks shows it held (read without taking it).
    expect(await until(held, true)).toBe(true);
    await expect(lock.run('data-destruction', () => Promise.resolve())).rejects.toBeInstanceOf(
      ExclusiveBusyError,
    );
    release();
    await first;
    expect(await free()).toBe(true);
  });

  test('its own connection dropped mid-run: lockAlive says so, the server has freed the lock', async () => {
    const result = await lock.run('data-destruction', async (lockAlive) => {
      await lockAlive();
      // The lock's connection is the one session of this application name holding the lock.
      await admin`
        SELECT pg_terminate_backend(a.pid) FROM pg_stat_activity a
         WHERE a.application_name = 'p1286-test' AND a.pid <> pg_backend_pid()`;
      // The next check fails, also when the driver has reconnected to a new backend meanwhile.
      await expect(lockAlive()).rejects.toBeInstanceOf(ExclusiveLockLostError);
      await expect(lockAlive()).rejects.toBeInstanceOf(ExclusiveLockLostError);
      return 'done';
    });
    expect(result).toBe('done');
    expect(await until(free, true)).toBe(true);
    // The next run opens a fresh connection and works.
    expect(await lock.run('data-destruction', () => Promise.resolve('again'))).toBe('again');
  });

  test('a holder whose session ends (a worker that died) frees the lock', async () => {
    const dying = postgres(queueUrl ?? '', { max: 1, onnotice: () => {} });
    const [pid] = await dying<{ pid: number }[]>`
      SELECT pg_backend_pid() AS pid, pg_advisory_lock(hashtext(${KEY}))`;
    expect(await free()).toBe(false);
    await admin`SELECT pg_terminate_backend(${pid!.pid})`;
    await dying.end({ timeout: 1 }).catch(() => undefined);
    expect(await until(free, true)).toBe(true);
    expect(await lock.run('data-destruction', () => Promise.resolve('ran'))).toBe('ran');
  });
});
