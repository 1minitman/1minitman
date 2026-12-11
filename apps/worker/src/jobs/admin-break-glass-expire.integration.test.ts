import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { acquireSharedTablesLock } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { adminBreakGlassExpire } from './admin-break-glass-expire';

// admin.break_glass.expire as app_worker (MOD-01-API-09 (c), TRX-123): a grant past expires_at is
// closed as the API closes it, with no admin; a live grant and a closed one are left alone. There
// is one `is_break_glass` row per database: the test takes the one there, or makes it, and leaves
// it suspended with no open grant.
const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('admin.break_glass.expire', () => {
  let worker: Database;
  let owner: postgres.Sql;
  let account = '';
  let superRole = '';

  const seal = () =>
    owner.begin(async (tx) => {
      await tx`UPDATE admin_user_roles SET revoked_at = now()
             WHERE admin_id = ${account} AND revoked_at IS NULL`;
      await tx`UPDATE admin_sessions SET revoked_at = now(), revoke_reason = 'test_cleanup'
             WHERE admin_id = ${account} AND revoked_at IS NULL`;
      await tx`UPDATE admin_users SET status = 'suspended', locked_at = NULL, locked_by = NULL,
               lock_reason = NULL, lock_incident_id = NULL, password_change_required = false
             WHERE id = ${account}`;
    });

  /** An open break-glass grant ending `endsInMinutes` from now (negative: already ended). */
  const grant = async (endsInMinutes: number) => {
    await owner`UPDATE admin_users SET status = 'active' WHERE id = ${account}`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_user_roles
        (admin_id, role_id, scope_kind, granted_at, expires_at, is_break_glass)
      VALUES (${account}, ${superRole}, 'global',
              now() + make_interval(mins => ${endsInMinutes - 240}),
              now() + make_interval(mins => ${endsInMinutes}), true)
      RETURNING id`;
    return row!.id;
  };

  const state = async (grantId: string) => {
    const [row] = await owner<
      { status: string; lock_reason: string | null; revoked: boolean; incident: string | null }[]
    >`
      SELECT u.status::text AS status, u.lock_reason, g.revoked_at IS NOT NULL AS revoked,
             u.lock_incident_id::text AS incident
      FROM admin_users u JOIN admin_user_roles g ON g.admin_id = u.id
      WHERE u.id = ${account} AND g.id = ${grantId}`;
    return row!;
  };

  const run = async () => {
    const logger = recordingLogger();
    await adminBreakGlassExpire.handle({}, { database: worker, logger });
    return logger.lines;
  };

  let releaseLock: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    // There is one break-glass account per database, and the worker's expiry suite and this one
    // both drive it: each holds the shared lock for its whole run (MOD-00-QA-followup-shared-db-sweep).
    releaseLock = await acquireSharedTablesLock(workerUrl);
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const [role] = await owner<
      { id: string }[]
    >`SELECT id FROM admin_roles WHERE key = 'super_admin'`;
    superRole = role!.id;
    const [existing] = await owner<{ id: string }[]>`
      SELECT id FROM admin_users WHERE is_break_glass`;
    if (existing) {
      account = existing.id;
    } else {
      const [made] = await owner<{ id: string }[]>`
        INSERT INTO admin_users
          (email, full_name, display_name, status, password_hash, is_break_glass)
        VALUES (${`break-glass.${crypto.randomUUID().slice(0, 8)}@example.test`},
                'Synthetic Break Glass Account', 'Break glass', 'suspended',
                'synthetic-not-a-real-hash', true)
        RETURNING id`;
      account = made!.id;
    }
  }, 120_000);
  beforeEach(seal);
  afterAll(async () => {
    await seal();
    await Promise.all([owner.end(), worker.close()]);
    await releaseLock?.();
  });

  test('the catalogue row of migration 0016 runs every minute and may run on demand', async () => {
    const [row] = await owner<
      { cron: string; run_now_allowed: boolean; is_destructive: boolean; module: string }[]
    >`SELECT cron, run_now_allowed, is_destructive, module FROM worker_jobs
      WHERE name = 'admin.break_glass.expire'`;
    expect(row).toEqual({
      cron: '* * * * *',
      run_now_allowed: true,
      is_destructive: false,
      module: 'A03',
    });
  });

  test('an ended grant is closed as the API closes it, by the system', async () => {
    const id = await grant(-1);
    const lines = await run();
    const after = await state(id);
    expect(after).toMatchObject({
      status: 'suspended',
      lock_reason: 'break_glass_close',
      revoked: true,
    });
    expect(after.incident).not.toBeNull();
    expect(lines).toEqual([
      expect.objectContaining({
        level: 'info',
        message: 'break-glass closed at the end of its grant',
        fields: expect.objectContaining({ grant_id: id, incident_id: after.incident }),
      }),
    ]);
    const [row] = await owner<{ actor_kind: string; admin_id: string | null; after: unknown }[]>`
      SELECT actor_kind::text AS actor_kind, admin_id, after FROM admin_audit_log
      WHERE action = 'breakglass.close' AND target_id = ${account} ORDER BY id DESC LIMIT 1`;
    expect(row).toMatchObject({ actor_kind: 'system', admin_id: null });
    expect(row!.after).toMatchObject({ cause: 'expired', grant_id: id, status: 'suspended' });
    // A second run finds nothing to do.
    expect(await run()).toEqual([]);
  });

  test('a live grant is left alone', async () => {
    const id = await grant(30);
    expect(await run()).toEqual([]);
    expect(await state(id)).toMatchObject({ status: 'active', revoked: false });
  });
});
