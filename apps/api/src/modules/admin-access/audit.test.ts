import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { adminAuditLog, adminUsers } from '@1minitman/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { createRouter } from '../../platform/http/router';
import {
  AUDIT_MASKED,
  AUDIT_SECRET,
  auditContextFrom,
  auditDiff,
  AuditMissingError,
  isPersonalField,
  isSecretField,
  withAuditedAdminTx,
  writeAudit,
  type AuditContext,
} from './index';

describe('audit diff (rule 37: changed fields only, personal masked, secrets never)', () => {
  test('only changed fields are kept, on both sides', () => {
    expect(
      auditDiff(
        { status: 'active', mfa_required: true, failed_logins: 0 },
        { status: 'suspended', mfa_required: true, failed_logins: 0 },
      ),
    ).toEqual({ before: { status: 'active' }, after: { status: 'suspended' } });
  });

  test('a create has no before, a delete no after; nothing at all is null', () => {
    expect(auditDiff(null, { key: 'a.b', value: 3 })).toEqual({
      before: null,
      after: { key: 'a.b', value: 3 },
    });
    expect(auditDiff({ key: 'a.b' }, null)).toEqual({ before: { key: 'a.b' }, after: null });
    expect(auditDiff(undefined, undefined)).toEqual({ before: null, after: null });
  });

  test('a no-op is two empty objects; key order and dates do not count as change', () => {
    const at = new Date('2026-12-07T10:00:00Z');
    expect(auditDiff({ a: { x: 1, y: 2 }, at }, { a: { y: 2, x: 1 }, at: new Date(at) })).toEqual({
      before: {},
      after: {},
    });
  });

  test('personal fields are masked, also nested, unless the action is a reveal', () => {
    const before = {
      email: 'old@example.test',
      full_name: 'A B',
      profile: { phone_e164: '+2340000000000' },
    };
    const after = {
      email: 'new@example.test',
      full_name: 'A C',
      profile: { phone_e164: '+2341111111111' },
    };
    expect(auditDiff(before, after)).toEqual({
      before: {
        email: AUDIT_MASKED,
        full_name: AUDIT_MASKED,
        profile: { phone_e164: AUDIT_MASKED },
      },
      after: {
        email: AUDIT_MASKED,
        full_name: AUDIT_MASKED,
        profile: { phone_e164: AUDIT_MASKED },
      },
    });
    expect(auditDiff(null, { email: 'x@example.test' }, { reveal: true })).toEqual({
      before: null,
      after: { email: 'x@example.test' },
    });
  });

  test('secrets never appear, not even in a reveal, but the change still shows', () => {
    const diff = auditDiff(
      { password_hash: 'h1', invite_token_hash: new Uint8Array([1]), totp_secret_enc: 'e' },
      { password_hash: 'h2', invite_token_hash: new Uint8Array([2]), totp_secret_enc: 'f' },
      { reveal: true },
    );
    expect(diff.after).toEqual({
      password_hash: AUDIT_SECRET,
      invite_token_hash: AUDIT_SECRET,
      totp_secret_enc: AUDIT_SECRET,
    });
    expect(JSON.stringify(diff)).not.toMatch(/h2|"f"/);
  });

  test('field classes: ids, counts and timestamps of a sensitive thing are plain', () => {
    for (const key of [
      'password_hash',
      'apiKey',
      'recovery_codes',
      'webauthn_public_key',
      'session_token',
    ]) {
      expect(isSecretField(key)).toBe(true);
    }
    for (const key of ['email', 'phone', 'full_name', 'displayName', 'birth_date', 'location']) {
      expect(isPersonalField(key)).toBe(true);
    }
    for (const key of [
      'status',
      'mfa_factor_id',
      'password_set_at',
      'failed_logins',
      'token_count',
      'mfa_required',
    ]) {
      expect(isSecretField(key) || isPersonalField(key)).toBe(false);
    }
  });
});

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('audit writer on PostgreSQL (rules 37, 38)', () => {
  let database: Database;
  let adminId: string;
  const runTag = `audit-test-${crypto.randomUUID()}`;
  let context: AuditContext;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 10 });
    const [user] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminUsers)
        .values({
          email: `audit.${runTag.slice(-8)}@1minit.com`,
          fullName: 'Synthetic Audit Admin',
          displayName: 'Synthetic',
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id }),
    );
    adminId = user?.id ?? '';
    context = {
      actorKind: 'admin',
      adminId,
      permissionKey: 'admin.manage',
      reason: 'test',
      ip: '203.0.113.7',
      userAgent: 'bun-test',
      requestId: runTag,
    };
  });

  // Audit rows are permanent by design (rule 38), so the test admin stays: it is synthetic,
  // on a local database, and named by the run.
  afterAll(() => database.close());

  test('the row is written in the transaction of the change, with the request context', async () => {
    await withAuditedAdminTx(database, context, (_tx, audit) =>
      audit({
        action: 'admin.suspend',
        targetType: 'admin_user',
        targetId: adminId,
        before: { status: 'active' },
        after: { status: 'suspended' },
      }),
    );
    const [row] = await database.db
      .select()
      .from(adminAuditLog)
      .where(and(eq(adminAuditLog.requestId, runTag), eq(adminAuditLog.action, 'admin.suspend')));
    expect(row).toMatchObject({
      actorKind: 'admin',
      adminId,
      permissionKey: 'admin.manage',
      reason: 'test',
      targetType: 'admin_user',
      targetId: adminId,
      before: { status: 'active' },
      after: { status: 'suspended' },
      ip: '203.0.113.7',
      userAgent: 'bun-test',
    });
    expect(row?.rowHash).toHaveLength(32);
    expect(row?.chainSeq).toBeGreaterThan(0);
  });

  test('a failed change leaves no audit row, and an unaudited write rolls back', async () => {
    const marker = `${runTag}-rollback`;
    const failing = withAuditedAdminTx(
      database,
      { ...context, requestId: marker },
      async (_tx, audit) => {
        await audit({ action: 'config.update', targetType: 'remote_config', targetId: 'x' });
        throw new Error('change failed');
      },
    );
    await expect(failing).rejects.toThrow('change failed');
    const silent = withAuditedAdminTx(database, context, async () => 'no audit');
    await expect(silent).rejects.toBeInstanceOf(AuditMissingError);
    const rows = await database.db
      .select({ id: adminAuditLog.id })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.requestId, marker));
    expect(rows).toHaveLength(0);
  });

  test('the log cannot be updated or deleted (trigger and grants)', async () => {
    const refused = (statement: Promise<unknown>) =>
      statement.then(
        () => 'accepted',
        () => 'refused',
      );
    expect(
      await refused(
        withAdminTx(database, (tx) =>
          tx
            .update(adminAuditLog)
            .set({ reason: 'edited' })
            .where(eq(adminAuditLog.requestId, runTag)),
        ),
      ),
    ).toBe('refused');
    expect(
      await refused(
        withAdminTx(database, (tx) =>
          tx.delete(adminAuditLog).where(eq(adminAuditLog.requestId, runTag)),
        ),
      ),
    ).toBe('refused');
  });

  test('a system actor needs no admin', async () => {
    const row = await withAdminTx(database, (tx) =>
      writeAudit(
        tx,
        { actorKind: 'system', requestId: runTag },
        { action: 'approvals.expire', targetType: 'admin_approval' },
      ),
    );
    expect(row.chainSeq).toBeGreaterThan(0);
  });

  test('the chain verifies after 1,000 concurrent writes', async () => {
    const tag = `${runTag}-load`;
    await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        withAuditedAdminTx(database, { ...context, requestId: tag }, (_tx, audit) =>
          audit({ action: 'load.write', targetType: 'test', targetId: i, after: { i } }),
        ),
      ),
    );
    // Each row's hash recomputes from the row and the previous row's hash, and links to the row
    // before it in chain order, over every row written since this run began.
    const [check] = await database.db.execute<{
      rows: number;
      bad_hash: number;
      bad_link: number;
      mine: number;
    }>(sql`
      WITH since AS (
        SELECT min(chain_seq) AS first FROM admin_audit_log WHERE request_id = ${runTag}
      ), walk AS (
        SELECT l.*, lag(l.row_hash) OVER (ORDER BY l.chain_seq) AS expected_prev
        FROM admin_audit_log l, since WHERE l.chain_seq >= since.first
      )
      SELECT count(*)::int AS rows,
             count(*) FILTER (WHERE row_hash <> admin_audit_row_hash(prev_hash, to_jsonb(walk) - 'expected_prev'))::int AS bad_hash,
             count(*) FILTER (WHERE expected_prev IS NOT NULL AND prev_hash IS DISTINCT FROM expected_prev)::int AS bad_link,
             count(*) FILTER (WHERE request_id = ${tag})::int AS mine
      FROM walk`);
    expect(check).toMatchObject({ bad_hash: 0, bad_link: 0, mine: 1000 });
    expect(check?.rows).toBeGreaterThanOrEqual(1000);
  }, 120_000);
});

describe('auditContextFrom (rule 37 request fields)', () => {
  const appWith = (ip: string, userAgent: string) => {
    const app = createRouter();
    app.use('*', async (c, next) => {
      c.set('requestId', 'req-1');
      c.set('admin', { adminId: 'a1', sessionId: 's1' });
      c.set('clientIp', ip);
      await next();
    });
    app.get('/x', (c) =>
      c.json(auditContextFrom(c, { permissionKey: 'audit.read', reason: 'why' })),
    );
    return app.request('/x', { headers: { 'user-agent': userAgent } });
  };

  test('takes the admin, session, address, user agent and request id', async () => {
    const res = await appWith('203.0.113.7', 'ua');
    expect(await res.json()).toEqual({
      actorKind: 'admin',
      adminId: 'a1',
      sessionId: 's1',
      permissionKey: 'audit.read',
      reason: 'why',
      ip: '203.0.113.7',
      userAgent: 'ua',
      requestId: 'req-1',
    });
  });

  test('drops an address inet would refuse and cuts a long user agent', async () => {
    const body = (await (await appWith('unknown', 'u'.repeat(2000))).json()) as Record<
      string,
      unknown
    >;
    expect(body.ip).toBeUndefined();
    expect(body.userAgent).toHaveLength(512);
  });
});
