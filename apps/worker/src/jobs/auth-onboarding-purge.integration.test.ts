import { holdFixture } from '../platform/test-holds';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import {
  databaseTestsReady,
  LOCK_WAIT_MS,
  locked,
  locking,
  migrationUrl,
  workerUrl,
} from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  authOnboardingPurge,
  ONBOARDING_PURGE_ACTION,
  ONBOARDING_PURGE_TARGET,
  parsePurgeDays,
  PURGE_DAYS_KEY,
  purgeOnboardingAccounts,
} from './auth-onboarding-purge';

describe('parsePurgeDays', () => {
  test('an empty value purges nothing; whole days from 7 to 365 are taken', () => {
    expect(parsePurgeDays(null)).toBeNull();
    expect(parsePurgeDays(7)).toBe(7);
    expect(parsePurgeDays(30)).toBe(30);
    expect(parsePurgeDays(365)).toBe(365);
  });

  test('anything else is refused, so a bad edit never purges a sign-up in progress', () => {
    for (const value of [0, 6, 366, 30.5, '30', undefined, {}]) {
      expect(() => parsePurgeDays(value)).toThrow(PURGE_DAYS_KEY);
    }
  });
});

// auth.onboarding.purge as app_worker (MOD-03-WRK-01; TRX-131 (2), GAP-MOD03-21). Every run is
// limited to this file's own accounts (`onlyUsers`): the suites share one database in CI. The
// remote_config value is changed only inside a test and always put back, as the owner: the worker
// only reads config (migration 0095).
describe.skipIf(!databaseTestsReady || !migrationUrl)('auth.onboarding.purge', () => {
  let worker: Database;
  let owner: Database;
  const made: string[] = [];

  const digest = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32)));

  /** An account created `days` ago, with a device, a session, a sign-in attempt and consents. */
  const account = async (
    days: number,
    { status = 'onboarding', consents = ['age_18', 'terms'] } = {},
  ) => {
    const id = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step, created_at)
      VALUES (${id}, ${`purge-${id}@example.invalid`}, 'Test', ${status}::account_status_t,
              ${status === 'onboarding' ? 6 : 8}, now() - make_interval(days => ${days}))`;
    made.push(id);
    const [device] = await worker.sql<{ id: string }[]>`
      INSERT INTO devices (user_id, fingerprint_hash, platform)
      VALUES (${id}, ${digest()}, 'android') RETURNING id`;
    await worker.sql`
      INSERT INTO sessions (user_id, device_id, auth_method, absolute_expires_at, client_kind)
      VALUES (${id}, ${device!.id}, 'password', now() + interval '90 days', 'app')`;
    await worker.sql`
      INSERT INTO otp_challenges (purpose, channel, user_id, destination_hash, code_hash,
                                  expires_at, max_attempts)
      VALUES ('signup_email', 'email', ${id}, ${digest()}, 'not-a-real-hash', now(), 5)`;
    await worker.sql`
      INSERT INTO login_attempts (user_id, identifier_hash, method, success)
      VALUES (${id}, ${digest()}, 'password', true)`;
    for (const kind of consents) {
      await worker.sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${id}, ${kind}::consent_kind_t, 'granted', 'v0.9', 'C5')`;
    }
    return id;
  };

  const exists = async (id: string) =>
    (await worker.sql`SELECT 1 FROM users WHERE id = ${id}`).length === 1;

  /** Rows in any table whose foreign key to `users` still names this id. */
  const orphans = async (id: string) => {
    const columns = await worker.sql<{ tbl: string; col: string }[]>`
      SELECT c.conrelid::regclass::text AS tbl, a.attname::text AS col
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
       WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass
         AND NOT c.conrelid::regclass::text LIKE '%\\_p20%'`;
    const found: string[] = [];
    for (const { tbl, col } of columns) {
      const rows = await worker.sql.unsafe(`SELECT 1 FROM ${tbl} WHERE ${col} = $1 LIMIT 1`, [id]);
      if (rows.length > 0) found.push(`${tbl}.${col}`);
    }
    return found;
  };

  const auditOf = async (id: string) => [
    ...(await worker.sql<
      {
        actor_kind: string;
        admin_id: string | null;
        action: string;
        target_type: string;
        target_id: string;
        before: unknown;
        after: unknown;
        ip: string | null;
        user_agent: string | null;
      }[]
    >`
      SELECT actor_kind::text AS actor_kind, admin_id, action, target_type, target_id, before,
             after, ip, user_agent
        FROM admin_audit_log WHERE action = ${ONBOARDING_PURGE_ACTION} AND target_id = ${id}`),
  ];

  const withPurgeDays = async (value: string, run: () => Promise<void>) => {
    const [row] = await worker.sql<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = ${PURGE_DAYS_KEY}`;
    await owner.sql`UPDATE remote_config SET value = ${value}::jsonb WHERE key = ${PURGE_DAYS_KEY}`;
    try {
      await run();
    } finally {
      await owner.sql`
        UPDATE remote_config SET value = ${JSON.stringify(row!.value)}::jsonb
         WHERE key = ${PURGE_DAYS_KEY}`;
    }
  };

  // Every purge deletes users, which cascades into partitioned `messages`, and two tests change the
  // shared `auth.onboarding_purge_days` row: each test holds the shared-tables lock for its own run
  // (`locking`), so it waits for partition DDL instead of deadlocking (40P01), and another suite
  // waits for one test, not for this file.
  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    owner = createDatabase({ url: migrationUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
  });

  afterAll(async () => {
    // Accounts the tests left alone; their consents are pseudonymised first, as only the purge
    // may detach a consent from its account.
    await locked(async () => {
      for (const id of made) {
        if (!(await exists(id))) continue;
        await worker.sql`UPDATE users SET status = 'onboarding' WHERE id = ${id}`;
        await worker.sql`SELECT purge_onboarding_user(${id})`;
      }
    });
    await Promise.all([worker.close(), owner.close()]);
  }, LOCK_WAIT_MS);

  test(
    'P-1058: an account under a legal hold is never purged, by the job or the function',
    locking(async () => {
      const holds = holdFixture();
      try {
        const held = await account(31);
        const free = await account(31);
        await holds.hold('user', held);
        const outcome = await purgeOnboardingAccounts(worker, { onlyUsers: [held, free] });
        // The job never offers a held member (no refused call is counted as skipped).
        expect(outcome).toMatchObject({ purged: 1, skipped: 0 });
        expect(await exists(held)).toBe(true);
        expect(await exists(free)).toBe(false);
        // The function refuses a held member even when called directly.
        await expect(worker.sql`SELECT purge_onboarding_user(${held})`).rejects.toThrow(
          'under a legal hold',
        );
        expect(await exists(held)).toBe(true);
      } finally {
        await holds.cleanup();
      }
    }),
    LOCK_WAIT_MS,
  );

  test(
    'an account in onboarding for 30 days is deleted with no orphan rows; consents stay pseudonymised',
    locking(async () => {
      const id = await account(31);
      const consents = await worker.sql<{ id: string }[]>`
      SELECT id FROM consent_records WHERE user_id = ${id}`;
      const outcome = await purgeOnboardingAccounts(worker, { onlyUsers: [id] });
      expect(outcome).toEqual({ days: 30, purged: 1, consentsKept: 2, skipped: 0 });
      expect(await exists(id)).toBe(false);
      expect(await orphans(id)).toEqual([]);
      const kept = await worker.sql<{ user_id: string | null; subject_pseudonym: string | null }[]>`
      SELECT user_id, subject_pseudonym FROM consent_records
       WHERE id = ANY(${consents.map((row) => row.id)}::uuid[])`;
      expect(kept).toHaveLength(2);
      expect(kept.every((row) => row.user_id === null && row.subject_pseudonym !== null)).toBe(
        true,
      );
    }),
    LOCK_WAIT_MS,
  );

  test(
    'each purge writes one system audit row: the account id and the count, nothing personal',
    locking(async () => {
      const id = await account(40, { consents: ['terms'] });
      await purgeOnboardingAccounts(worker, { onlyUsers: [id] });
      expect(await auditOf(id)).toEqual([
        {
          actor_kind: 'system',
          admin_id: null,
          action: ONBOARDING_PURGE_ACTION,
          target_type: ONBOARDING_PURGE_TARGET,
          target_id: id,
          before: { status: 'onboarding' },
          after: { consents_kept: 1 },
          ip: null,
          user_agent: null,
        },
      ]);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'left alone: an account in onboarding for less than 30 days, and finished accounts of any age',
    locking(async () => {
      const young = await account(29);
      const active = await account(400, { status: 'active' });
      const outcome = await purgeOnboardingAccounts(worker, { onlyUsers: [young, active] });
      expect(outcome).toEqual({ days: 30, purged: 0, consentsKept: 0, skipped: 0 });
      expect(await exists(young)).toBe(true);
      expect(await exists(active)).toBe(true);
      expect(await auditOf(young)).toEqual([]);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'the age follows auth.onboarding_purge_days; an empty value purges nothing',
    locking(async () => {
      const id = await account(10);
      await withPurgeDays('null', async () => {
        expect(await purgeOnboardingAccounts(worker, { onlyUsers: [id] })).toEqual({
          days: null,
          purged: 0,
          consentsKept: 0,
          skipped: 0,
        });
        expect(await exists(id)).toBe(true);
      });
      await withPurgeDays('7', async () => {
        expect((await purgeOnboardingAccounts(worker, { onlyUsers: [id] })).purged).toBe(1);
      });
      expect(await exists(id)).toBe(false);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'an out-of-bounds value fails the run and purges nothing',
    locking(async () => {
      const id = await account(10);
      await withPurgeDays('1', async () => {
        await expect(purgeOnboardingAccounts(worker, { onlyUsers: [id] })).rejects.toThrow(
          PURGE_DAYS_KEY,
        );
      });
      expect(await exists(id)).toBe(true);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'batches: five due accounts with a batch of two are all purged',
    locking(async () => {
      const ids = [];
      for (const days of [31, 32, 33, 34, 35]) ids.push(await account(days, { consents: [] }));
      expect(await purgeOnboardingAccounts(worker, { batchSize: 2, onlyUsers: ids })).toEqual({
        days: 30,
        purged: 5,
        consentsKept: 0,
        skipped: 0,
      });
      for (const id of ids) expect(await exists(id)).toBe(false);
    }),
    LOCK_WAIT_MS,
  );

  /**
   * Waits until some session is blocked by the backend `pid`, i.e. the run is inside
   * purge_onboarding_user()'s `SELECT … FOR UPDATE` on the row the sign-up holds. A condition, not
   * a timer, so the interleaving is the same at any load (MOD-03-QA-followup-onboarding-purge-race).
   */
  const blockedBy = async (pid: number) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const [row] = await worker.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      if (row!.n > 0) return;
      // A pause between polls only spares the database; the order comes from the condition above.
      await Bun.sleep(10);
    }
    throw new Error(`no session waited on backend ${pid}: the run never reached the held row`);
  };

  // The lock-path proof: the run has scanned the account while it was still in onboarding and is
  // waiting on the sign-up's row lock when the sign-up commits; purge_onboarding_user() then reads
  // the committed 'active' and refuses (55000), so the account is skipped, never deleted.
  test(
    'an account that finishes onboarding during the run is skipped, not deleted',
    locking(async () => {
      const finishing = await account(31);
      const due = await account(31);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let lockTaken!: (pid: number) => void;
      const taken = new Promise<number>((resolve) => {
        lockTaken = resolve;
      });
      const completing = worker.sql.begin(async (tx) => {
        await tx`UPDATE users SET status = 'active', onboarding_step = 8 WHERE id = ${finishing}`;
        const [backend] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        lockTaken(backend!.pid);
        await held;
      });
      const signUpPid = await taken;
      const run = purgeOnboardingAccounts(worker, { onlyUsers: [finishing, due] });
      await blockedBy(signUpPid);
      release();
      await completing;
      expect(await run).toEqual({ days: 30, purged: 1, consentsKept: 2, skipped: 1 });
      expect(await exists(finishing)).toBe(true);
      expect(await exists(due)).toBe(false);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a second run changes nothing',
    locking(async () => {
      const id = await account(31, { consents: [] });
      await purgeOnboardingAccounts(worker, { onlyUsers: [id] });
      expect(await purgeOnboardingAccounts(worker, { onlyUsers: [id] })).toEqual({
        days: 30,
        purged: 0,
        consentsKept: 0,
        skipped: 0,
      });
      expect(await auditOf(id)).toHaveLength(1);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'the handler logs the counts, or that the purge is off, and stops once aborted',
    locking(async () => {
      const controller = new AbortController();
      controller.abort();
      const logger = recordingLogger();
      await authOnboardingPurge.handle({}, { database: worker, logger, signal: controller.signal });
      expect(
        logger.lines.find((line) => line.message === 'onboarding accounts purged')?.fields,
      ).toEqual({ purged: 0, consents_kept: 0, skipped: 0 });
      const off = recordingLogger();
      await withPurgeDays('null', async () => {
        await authOnboardingPurge.handle(
          {},
          { database: worker, logger: off, signal: controller.signal },
        );
      });
      expect(off.lines.map((line) => line.message)).toEqual([
        'onboarding purge off: auth.onboarding_purge_days is empty',
      ]);
    }),
    LOCK_WAIT_MS,
  );
});
