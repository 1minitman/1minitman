import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { adminAuditLog, adminUsers } from '@1minitman/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { createRouter } from '../../platform/http/router';
import {
  AUDIT_MASKED,
  AUDIT_SECRET,
  auditContextFrom,
  auditDiff,
  AuditEntryError,
  AuditMissingError,
  isSecretField,
  PLAIN_FIELDS,
  revealRecord,
  withAuditedAdminTx,
  writeAudit,
  type AuditContext,
} from './index';

const UUID_A = '01a24ea5-7cc7-7b3e-a447-17daef0e6f98';

describe('audit diff (rule 37, DEC-054: changed fields only, masked unless known plain)', () => {
  test('only changed fields are kept; known plain fields keep their values', () => {
    expect(
      auditDiff(
        { status: 'active', mfa_required: true, failed_logins: 0 },
        { status: 'suspended', mfa_required: true, failed_logins: 0 },
      ),
    ).toEqual({ before: { status: 'active' }, after: { status: 'suspended' } });
  });

  test('a create has no before, a delete no after; nothing at all is null', () => {
    expect(auditDiff(null, { status: 'invited' })).toEqual({
      before: null,
      after: { status: 'invited' },
    });
    expect(auditDiff({ status: 'active' }, null)).toEqual({
      before: { status: 'active' },
      after: null,
    });
    expect(auditDiff(undefined, undefined)).toEqual({ before: null, after: null });
  });

  test('a no-op is two empty objects; key order and equal dates are not a change', () => {
    const at = new Date('2026-12-07T10:00:00Z');
    expect(auditDiff({ a: { x: 1, y: 2 }, at }, { a: { y: 2, x: 1 }, at: new Date(at) })).toEqual({
      before: {},
      after: {},
    });
  });

  // Real column names of the schema that hold personal data; every one must be masked by default.
  test.each([
    [
      'profiles',
      {
        bio: 'x',
        nickname: 'x',
        gender: 'x',
        interested_in: ['x'],
        relationship_history: 'x',
        employer: 'x',
      },
    ],
    ['devices', { last_ip: '203.0.113.7' }],
    ['reports', { details: 'x' }],
    ['safety_escalations', { notes: 'x' }],
    ['profile_answers', { option_id: 'text-not-a-ref' }],
    ['users', { name: 'x', email: 'x', phone_e164: 'x', birth_date: 'x', address: 'x' }],
    [
      'verification',
      { nin: 'x', passport_number: 'x', national_id: 'A123', religion: 'x', genotype: 'x' },
    ],
    ['nested', { profile: { status: 'x' }, tags: [{ k: 1 }] }],
    ['flags', { has_condition: true, age: 31 }],
  ])('%s: every personal value is masked by default', (_table, row) => {
    const changedTo = Object.fromEntries(Object.keys(row).map((k) => [k, `${k}-changed`]));
    const diff = auditDiff(row, changedTo);
    for (const side of [diff.before, diff.after]) {
      expect(Object.values(side ?? {}).every((v) => v === AUDIT_MASKED)).toBe(true);
    }
  });

  test('every PLAIN_FIELDS member is written as it is, even when it contains a secret word', () => {
    const before = Object.fromEntries([...PLAIN_FIELDS].map((f) => [f, 'old']));
    const after = Object.fromEntries([...PLAIN_FIELDS].map((f) => [f, 'new']));
    expect(auditDiff(before, after).after).toEqual(after);
    expect(auditDiff({ role_key: 'support' }, { role_key: 'super_admin' }).after).toEqual({
      role_key: 'super_admin',
    });
  });

  test('an integer id and an address state are masked unless the caller names them', () => {
    expect(auditDiff({ national_id: 1 }, { national_id: 2 }).after).toEqual({
      national_id: AUDIT_MASKED,
    });
    expect(auditDiff({ state: 'Lagos' }, { state: 'Oyo' }).after).toEqual({ state: AUDIT_MASKED });
    expect(auditDiff({ queue_id: 1 }, { queue_id: 2 }, { plain: ['queue_id'] }).after).toEqual({
      queue_id: 2,
    });
  });

  test('a caller can name its own plain fields', () => {
    expect(
      auditDiff(
        { value: 30, key: 'admin.session_idle_minutes' },
        { value: 20, key: 'admin.session_idle_minutes' },
        { plain: ['value'] },
      ),
    ).toEqual({
      before: { value: 30 },
      after: { value: 20 },
    });
  });

  test('ids, times and counts are plain only when the value has that shape', () => {
    const diff = auditDiff(
      {
        role_id: null,
        locked_at: null,
        failed_logins_count: 0,
        national_id: 'A1',
        reviewed_at: 'yesterday',
      },
      {
        role_id: UUID_A,
        locked_at: new Date('2026-12-07T10:00:00Z'),
        failed_logins_count: 3,
        national_id: 'A2',
        reviewed_at: 'today',
      },
    );
    expect(diff.after).toEqual({
      role_id: UUID_A,
      locked_at: '2026-12-07T10:00:00.000Z',
      failed_logins_count: 3,
      national_id: AUDIT_MASKED,
      reviewed_at: AUDIT_MASKED,
    });
  });

  test('credentials are [secret] even when the caller calls them plain', () => {
    const fields = [
      'password_hash',
      'invite_token_hash',
      'totp_secret_enc',
      'signing_key',
      'encryption_key',
      'salt',
      'signature',
      'credential',
      'webauthn_public_key',
      'api_key',
      'recovery_codes',
    ];
    const before = Object.fromEntries(fields.map((f) => [f, 'old']));
    const after = Object.fromEntries(fields.map((f) => [f, 'new']));
    const diff = auditDiff(before, after, { plain: fields });
    expect(Object.values(diff.after ?? {}).every((v) => v === AUDIT_SECRET)).toBe(true);
    expect(JSON.stringify(diff)).not.toMatch(/old|new/);
    expect(isSecretField('key')).toBe(false);
    expect(isSecretField('role_key')).toBe(true);
    expect(isSecretField('status')).toBe(false);
  });

  test('bigint values compare and store as decimal strings', () => {
    expect(
      auditDiff({ chain_seq_count: 1n, amount: 5n }, { chain_seq_count: 2n, amount: 6n }).after,
    ).toEqual({
      chain_seq_count: '2',
      amount: AUDIT_MASKED,
    });
    expect(auditDiff({ chain_seq_count: 2n }, { chain_seq_count: 2n })).toEqual({
      before: {},
      after: {},
    });
  });

  test('a reveal records the field names only, never the values (DEC-054)', () => {
    expect(revealRecord(['phone', 'email', 'phoneE164', 'email'])).toEqual({
      revealed: ['email', 'phone', 'phone_e164'],
    });
  });
});

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('audit writer on PostgreSQL (rules 37, 38)', () => {
  let database: Database;
  let adminId: string;
  const runTag = `audit-test-${crypto.randomUUID()}`;
  let context: Extract<AuditContext, { actorKind: 'admin' }>;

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
      permissionKey: 'admins.manage',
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
      permissionKey: 'admins.manage',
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

  test("an approval's id and reason come from the context unless the entry names its own", async () => {
    const tag = `${runTag}-approval`;
    const fromContext = crypto.randomUUID();
    const fromEntry = crypto.randomUUID();
    await withAuditedAdminTx(
      database,
      { ...context, requestId: tag, approvalId: fromContext },
      async (_tx, audit) => {
        await audit({ action: 'approval.execute', targetType: 'admin_user', targetId: adminId });
        await audit({
          action: 'approval.decide',
          targetType: 'admin_user',
          targetId: adminId,
          approvalId: fromEntry,
          reason: 'the entry reason',
        });
      },
    );
    const rows = await database.db
      .select({
        action: adminAuditLog.action,
        approvalId: adminAuditLog.approvalId,
        reason: adminAuditLog.reason,
      })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.requestId, tag));
    expect(rows.find((row) => row.action === 'approval.execute')).toEqual({
      action: 'approval.execute',
      approvalId: fromContext,
      reason: 'test',
    });
    expect(rows.find((row) => row.action === 'approval.decide')).toEqual({
      action: 'approval.decide',
      approvalId: fromEntry,
      reason: 'the entry reason',
    });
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

  test('a reveal row carries the field names and no value', async () => {
    const tag = `${runTag}-reveal`;
    await withAuditedAdminTx(database, { ...context, requestId: tag }, (_tx, audit) =>
      audit({
        action: 'member.pii.reveal',
        targetType: 'user',
        targetId: UUID_A,
        revealed: ['email'],
        after: { email: 'x@example.test' },
      }),
    );
    const [row] = await database.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.requestId, tag));
    expect(row).toMatchObject({ before: null, after: { revealed: ['email'] } });
  });

  test('the permanent log refuses an unknown permission key or a malformed action', async () => {
    const tag = `${runTag}-bad`;
    await expect(
      withAuditedAdminTx(
        database,
        { ...context, permissionKey: 'admin.manage', requestId: tag },
        (_tx, audit) => audit({ action: 'admin.suspend', targetType: 'admin_user' }),
      ),
    ).rejects.toBeInstanceOf(AuditEntryError);
    await expect(
      withAuditedAdminTx(database, { ...context, requestId: tag }, (_tx, audit) =>
        audit({ action: 'Suspend Admin', targetType: 'admin_user' }),
      ),
    ).rejects.toBeInstanceOf(AuditEntryError);
    const rows = await database.db
      .select({ id: adminAuditLog.id })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.requestId, tag));
    expect(rows).toHaveLength(0);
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
    // before it in chain order, over every row written since this run began. The worker's chain
    // tests break a row for a moment under the shared lock and mend it before letting go: walk
    // under the same lock.
    const [check] = await withSharedTablesLock(
      () =>
        database.db.execute<{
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
      FROM walk`),
      url,
    );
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
