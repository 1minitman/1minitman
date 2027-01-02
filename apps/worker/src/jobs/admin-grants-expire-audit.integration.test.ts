import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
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
  createAdminGrantsExpireAudit,
  GRANT_EXPIRE_ACTION,
  GRANT_TARGET,
  recordExpiredGrants,
} from './admin-grants-expire-audit';
import { verifyChain } from './audit-verify-chain';

// admin.grants.expire_audit as app_worker (TRX-198, GAP-MOD01-62): one system audit row when a
// time-limited role grant reaches expires_at, once per end time, through the audit log's insert
// path, so the A07 chain still verifies. The grants, the admin and the chain runs made here are
// removed afterwards; the audit rows stay (append-only). The job sees every expired grant of the
// database, so each test holds the shared-tables lock while it runs it and reads the rows.
const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('admin.grants.expire_audit', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const admin = crypto.randomUUID();
  // One live grant per admin, role and scope (uq_admin_user_role_live): each grant has its own.
  const admins: string[] = [admin];
  const grants: string[] = [];
  const runs: string[] = [];
  let roleId = '';

  /** A grant of the `admin` role to the test admin, ending `endsInMinutes` from now. */
  const newAdmin = async () => {
    const id = crypto.randomUUID();
    await owner`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${id}, ${`wrk-grant-${id}@example.test`}, 'Synthetic Grantee', 'Grantee',
              'active', 'synthetic-not-a-real-hash')`;
    admins.push(id);
    return id;
  };

  /** A grant of the `admin` role to a new admin, ending `endsInMinutes` from now. */
  const grant = async (
    endsInMinutes: number,
    extra: { revoked?: boolean; breakGlass?: boolean } = {},
  ) => {
    const grantee = await newAdmin();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_user_roles
        (admin_id, role_id, scope_kind, granted_at, expires_at, revoked_at, is_break_glass)
      VALUES (${grantee}, ${roleId}, 'global', now() - interval '2 hours',
              now() + make_interval(mins => ${endsInMinutes}),
              ${extra.revoked ? owner`now()` : null}, ${extra.breakGlass ?? false})
      RETURNING id::text AS id`;
    grants.push(row!.id);
    return row!.id;
  };

  const rowsOf = async (grantId: string) => [
    ...(await owner<
      {
        actor_kind: string;
        admin_id: string | null;
        before: Record<string, unknown>;
        after: Record<string, unknown>;
        chained: boolean;
      }[]
    >`
      SELECT actor_kind::text AS actor_kind, admin_id::text AS admin_id, before, after,
             (chain_seq IS NOT NULL AND row_hash IS NOT NULL) AS chained
        FROM admin_audit_log
       WHERE action = ${GRANT_EXPIRE_ACTION} AND target_type = ${GRANT_TARGET}
         AND target_id = ${grantId}
       ORDER BY chain_seq`),
  ];

  const endOf = async (grantId: string) => {
    const [row] = await owner<{ at: string }[]>`
      SELECT to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
        FROM admin_user_roles WHERE id = ${grantId}`;
    return row!.at;
  };

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 4 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const [role] = await owner<{ id: string }[]>`SELECT id FROM admin_roles WHERE key = 'admin'`;
    roleId = role!.id;
    await owner`
      INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
      VALUES (${admin}, ${`wrk-grant-${admin}@example.test`}, 'Synthetic Grantee', 'Grantee',
              'active', 'synthetic-not-a-real-hash')`;
  });

  // Deleting the admin can meet partition DDL (P-0305), so the clean-up holds the lock.
  afterAll(async () => {
    await locked(async () => {
      await owner`DELETE FROM admin_audit_chain_runs WHERE id = ANY(${runs}::uuid[])`;
      await owner`DELETE FROM admin_user_roles WHERE id = ANY(${grants}::uuid[])`;
      await owner`DELETE FROM admin_users WHERE id = ANY(${admins}::uuid[])`;
    });
    await Promise.all([owner.end(), worker.close()]);
  }, LOCK_WAIT_MS);

  test('the catalogue row of migration 0047 runs every minute and may run on demand', async () => {
    const [row] = await owner<
      { cron: string; run_now_allowed: boolean; is_destructive: boolean; module: string }[]
    >`SELECT cron, run_now_allowed, is_destructive, module FROM worker_jobs
      WHERE name = 'admin.grants.expire_audit'`;
    expect(row).toEqual({
      cron: '* * * * *',
      run_now_allowed: true,
      is_destructive: false,
      module: 'A03',
    });
  });

  test(
    'an ended grant gets one system row, chained, and a second run writes none',
    locking(async () => {
      const id = await grant(-1);
      const ends = await endOf(id);
      const first = await recordExpiredGrants(worker);
      expect(first.recorded).toBeGreaterThanOrEqual(1);
      expect(await rowsOf(id)).toEqual([
        {
          actor_kind: 'system',
          admin_id: null,
          before: { expires_at: ends, revoked_at: null },
          after: { expires_at: ends, ended: 'time_limit' },
          chained: true,
        },
      ]);
      await recordExpiredGrants(worker);
      expect(await rowsOf(id)).toHaveLength(1);
      // The grant itself is unchanged: still not revoked, still ended by its own time.
      const [stored] = await owner<{ revoked: boolean }[]>`
        SELECT revoked_at IS NOT NULL AS revoked FROM admin_user_roles WHERE id = ${id}`;
      expect(stored).toEqual({ revoked: false });
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a live grant, a revoked one and an ended break-glass grant get no row',
    locking(async () => {
      const live = await grant(30);
      const revoked = await grant(-5, { revoked: true });
      // admin.break_glass.expire closes and audits that one itself.
      const breakGlass = await grant(-1, { breakGlass: true });
      const ended = await grant(-1);
      await recordExpiredGrants(worker);
      expect(await rowsOf(live)).toEqual([]);
      expect(await rowsOf(revoked)).toEqual([]);
      expect(await rowsOf(breakGlass)).toEqual([]);
      expect(await rowsOf(ended)).toHaveLength(1);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a grant another transaction holds is skipped, not waited on, and recorded once it is free',
    locking(async () => {
      const held = await grant(-2);
      const free = await grant(-1);
      const holder = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let taken!: () => void;
      const locked = new Promise<void>((resolve) => {
        taken = resolve;
      });
      const holding = holder.begin(async (tx) => {
        await tx`SELECT id FROM admin_user_roles WHERE id = ${held} FOR UPDATE`;
        taken();
        await released;
      });
      try {
        await locked;
        // SKIP LOCKED: the run neither waits for the held grant nor writes it.
        await recordExpiredGrants(worker);
        expect(await rowsOf(held)).toEqual([]);
        expect(await rowsOf(free)).toHaveLength(1);
      } finally {
        release();
        await holding;
        await holder.end();
      }
      await recordExpiredGrants(worker);
      expect(await rowsOf(held)).toHaveLength(1);
      expect(await rowsOf(free)).toHaveLength(1);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'two workers at once write each row exactly once',
    locking(async () => {
      const ids = [await grant(-3), await grant(-2), await grant(-1)];
      await Promise.all([
        recordExpiredGrants(worker, { batchSize: 1 }),
        recordExpiredGrants(worker, { batchSize: 1 }),
      ]);
      for (const id of ids) expect(await rowsOf(id)).toHaveLength(1);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'batches: four due grants with a batch of one are all recorded',
    locking(async () => {
      const ids = [await grant(-4), await grant(-3), await grant(-2), await grant(-1)];
      const outcome = await recordExpiredGrants(worker, { batchSize: 1 });
      expect(outcome.batches).toBeGreaterThanOrEqual(5);
      for (const id of ids) expect(await rowsOf(id)).toHaveLength(1);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'a grant extended after it ended, which ends again, gets a second row for the new time',
    locking(async () => {
      const id = await grant(-10);
      await recordExpiredGrants(worker);
      await owner`UPDATE admin_user_roles SET expires_at = now() - interval '1 minute' WHERE id = ${id}`;
      const later = await endOf(id);
      await recordExpiredGrants(worker);
      const rows = await rowsOf(id);
      expect(rows).toHaveLength(2);
      expect(rows[1]?.after).toEqual({ expires_at: later, ended: 'time_limit' });
    }),
    LOCK_WAIT_MS,
  );

  test(
    'the chain verifies after expiry rows, in full and over a range that holds them (A07)',
    locking(async () => {
      const from = new Date(Date.now() - 1000).toISOString();
      const id = await grant(-1);
      await recordExpiredGrants(worker);
      expect(await rowsOf(id)).toHaveLength(1);
      const full = await verifyChain(worker);
      runs.push(full.runId);
      expect(full.result).toBe('ok');
      const range = await verifyChain(worker, {
        range: { from, to: new Date(Date.now() + 1000).toISOString(), runBy: admin },
      });
      runs.push(range.runId);
      expect(range).toMatchObject({ result: 'ok', firstBad: null });
      expect(range.rowsChecked).toBeGreaterThanOrEqual(1);
    }),
    LOCK_WAIT_MS,
  );

  test(
    'the job handler logs what it recorded, and nothing when nothing is due',
    locking(async () => {
      const id = await grant(-1);
      // This grant only (P-1462): an expired grant another suite leaves meanwhile (the API's admin
      // tests do not take the lock) would be logged by the quiet run.
      const job = createAdminGrantsExpireAudit({ onlyIds: [id] });
      const logger = recordingLogger();
      await job.handle({}, { database: worker, logger });
      expect(logger.lines).toContainEqual(
        expect.objectContaining({
          level: 'info',
          message: 'expired grants recorded in the audit log',
        }),
      );
      const quiet = recordingLogger();
      await job.handle({}, { database: worker, logger: quiet });
      expect(quiet.lines).toEqual([]);
    }),
    LOCK_WAIT_MS,
  );
});
