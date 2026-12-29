import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SANCTION_CATEGORIES } from '@1minitman/contracts';
import { adminSanctionsLadderPutRoute } from '@1minitman/contracts/routes';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { withRemoteConfigForTest, withSharedTablesLock } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { expectContract } from '../../surfaces/contract-response.test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { LADDER_KEY, ladderExecutor, priorSanctions } from './index';

// MOD-09-API-08 (P-0494) on PostgreSQL: the sanctions ladder's read and its change under
// approval (rule 27; TRX-284). The ladder is a shared key: every change here runs inside
// `withRemoteConfigForTest`, which puts the stored value back afterwards.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; sessionId: string; cookie: string };

describe.skipIf(!url)('the sanctions ladder on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  let lead: Who;
  let second: Who;
  /** P-0613: an admin without `sanctions.manage`, and the app with no ladder wired. */
  let bare: Who;
  let unwiredApp: ReturnType<typeof createApp>;

  const makeAdmin = async (
    label: string,
    permissions: readonly string[] = ['sanctions.manage', 'approvals.decide'],
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_lad_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'Sanctions ladder test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      if (permissions.length > 0) {
        await tx
          .insert(adminRolePermissions)
          .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      }
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Lead',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx
        .insert(adminUserRoles)
        .values({ adminId: user!.id, roleId: role!.id, scopeKind: 'global' });
      await tx.insert(adminMfaFactors).values({
        adminId: user!.id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user!.id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    // `sanctions.manage` needs a fresh step-up.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    return {
      adminId,
      sessionId: issued.sessionId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    access.approvalRegistry.register(ladderExecutor);
    lead = await makeAdmin('lead');
    second = await makeAdmin('second');
    bare = await makeAdmin('bare', []);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        safetyLadder: { database },
      },
    });
    unwiredApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx
            .delete(adminRolePermissions)
            .where(inArray(adminRolePermissions.roleId, roleIds));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
          await tx
            .update(adminSessions)
            .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
            .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
        }),
      url,
    );
    await database.close();
  });

  const call = (who: Who, method: string, body?: unknown, ifMatch?: string) =>
    app.request('/admin/v1/sanctions/ladder', {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(ifMatch ? { 'if-match': ifMatch } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const stored = async () =>
    (
      await database.db.execute<{ value: Record<string, unknown> }>(sql`
        SELECT value FROM remote_config WHERE key = ${LADDER_KEY}`)
    )[0]!.value;
  const ladder = (version: number, minor = [{ action: 'ban' }]) => ({
    version,
    categories: Object.fromEntries(
      SANCTION_CATEGORIES.map((category) => [
        category,
        {
          lookback_days: 180,
          steps: category === 'minor' ? minor : [{ action: 'warn' }, { action: 'ban' }],
        },
      ]),
    ),
  });
  const reason = 'the T&S lead’s quarterly review';

  test('rule 27: read with its version, change only through an approval, version up by one', async () => {
    // The seed as shipped, with its documentation members, for the length of this test.
    const seed = {
      ...ladder(1, [{ action: 'ban' }]),
      step_shape: { action: 'warn | restrict | suspend | ban' },
      reason_codes: 'decision_reasons (domain sanction)',
    };
    await withRemoteConfigForTest({ [LADDER_KEY]: seed }, async () => {
      const read = await call(lead, 'GET');
      expect(read.status).toBe(200);
      expect(read.headers.get('etag')).toBe('"1"');
      const body = (await read.json()) as Record<string, unknown>;
      expect(body.version).toBe(1);
      expect(body).not.toHaveProperty('step_shape');
      // P-1204 (GAP-MOD09-93): nothing waiting yet.
      expect(body.pending_approval_id).toBeNull();

      // No If-Match: 428; a stale one: 412; a ladder that breaks rule 27: 422.
      expect((await call(lead, 'PUT', { ladder: ladder(1), reason })).status).toBe(428);
      expect((await call(lead, 'PUT', { ladder: ladder(1), reason }, '"7"')).status).toBe(412);
      expect(
        (await call(lead, 'PUT', { ladder: ladder(1, [{ action: 'warn' }]), reason }, '"1"'))
          .status,
      ).toBe(422);
      // Nothing was written by any of those.
      expect((await stored()).version).toBe(1);

      const asked = await call(lead, 'PUT', { ladder: ladder(1), reason }, '"1"');
      expect(asked.status).toBe(202);
      const { approval_id: approvalId } = (await asked.json()) as { approval_id: string };
      // Asked, not done.
      expect((await stored()).version).toBe(1);
      // P-1204 (GAP-MOD09-93): the read names the change waiting, so A16 sends no second one.
      const waiting = async () =>
        ((await (await call(lead, 'GET')).json()) as { pending_approval_id: string | null })
          .pending_approval_id;
      expect(await waiting()).toBe(approvalId);
      const actor = (who: Who) => ({
        caller: { ip: '203.0.113.9', userAgent: 'ladder-test' },
        adminId: who.adminId,
        sessionId: who.sessionId,
      });
      // Rule 32: never the requester; a second lead approves.
      expect((await access.approvals.approve(actor(lead), approvalId, null)).ok).toBe(false);
      expect((await access.approvals.approve(actor(second), approvalId, null)).ok).toBe(true);
      const after = await stored();
      expect(after.version).toBe(2);
      // GAP-MOD09-58: the approved write stores the ladder alone.
      expect(after).not.toHaveProperty('step_shape');
      expect(after).not.toHaveProperty('reason_codes');
      expect((after.categories as Record<string, { steps: unknown[] }>).harass!.steps).toEqual([
        { action: 'warn' },
        { action: 'ban' },
      ]);
      expect((await call(lead, 'GET')).headers.get('etag')).toBe('"2"');
      // Approved and done: nothing waits.
      expect(await waiting()).toBeNull();
      const audit = await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${LADDER_KEY}
           AND admin_id IN (${lead.adminId}::uuid, ${second.adminId}::uuid) ORDER BY id`);
      expect(audit.map((row) => row.action)).toEqual([
        'sanctions.ladder.update.request',
        'sanctions.ladder.update',
      ]);
      // One past its expiry can no longer be approved, so it does not count as waiting.
      const late = await call(lead, 'PUT', { ladder: ladder(2), reason }, '"2"');
      expect(late.status).toBe(202);
      const lateId = ((await late.json()) as { approval_id: string }).approval_id;
      expect(await waiting()).toBe(lateId);
      await database.db.execute(sql`
        UPDATE admin_approvals SET expires_at = now() - interval '1 second'
         WHERE id = ${lateId}::uuid`);
      expect(await waiting()).toBeNull();
    });
  });

  // MOD-19-QA-followup-route-coverage-2 (P-0613; TRX-398; GAP-MOD19-10): the PUT against its
  // contract (#596's expectContract), each request naming its method and whole path.
  test('PUT /sanctions/ladder against its contract: 202, 428, 412, 422, 400, 401, 403, 503', async () => {
    const put = (
      who: Who | null,
      body: unknown,
      headers: Record<string, string> = {},
      target = app,
    ) =>
      target.request('/admin/v1/sanctions/ladder', {
        method: 'PUT',
        headers: {
          'cf-connecting-ip': '203.0.113.9',
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
          ...(who ? { cookie: who.cookie } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const route = adminSanctionsLadderPutRoute;
    await withRemoteConfigForTest({ [LADDER_KEY]: ladder(1) }, async () => {
      const ok = { ladder: ladder(1), reason };
      await expectContract(route, await put(lead, ok), 428);
      await expectContract(route, await put(lead, ok, { 'if-match': '"7"' }), 412);
      await expectContract(
        route,
        await put(lead, { ladder: ladder(1, [{ action: 'warn' }]), reason }, { 'if-match': '"1"' }),
        422,
      );
      const noKey = await app.request('/admin/v1/sanctions/ladder', {
        method: 'PUT',
        headers: {
          cookie: lead.cookie,
          'cf-connecting-ip': '203.0.113.9',
          'content-type': 'application/json',
          'if-match': '"1"',
        },
        body: JSON.stringify(ok),
      });
      await expectContract(route, noKey, 400);
      await expectContract(route, await put(null, ok, { 'if-match': '"1"' }), 401);
      await expectContract(route, await put(bare, ok, { 'if-match': '"1"' }), 403);
      await expectContract(route, await put(lead, ok, { 'if-match': '"1"' }, unwiredApp), 503);
      // Nothing was written by any of those.
      expect((await stored()).version).toBe(1);
      const asked = (await expectContract(
        route,
        await put(lead, ok, { 'if-match': '"1"' }),
        202,
      )) as { approval_id: string };
      expect(asked.approval_id).toEqual(expect.any(String));
      // A request, not a change.
      expect((await stored()).version).toBe(1);
    });
  });

  test('rule 26: earlier sanctions count in their category, inside the look-back, unless reversed', async () => {
    // The ledger is append-only, so this member and its rows stay, synthetic and unread.
    const [user] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`prior.${run}@example.test`}) RETURNING id::text AS id`);
    const memberId = user!.id;
    const add = async (
      action: string,
      reason: string,
      daysAgo: number,
      reverses: string | null = null,
    ) => {
      const [made] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type,
                                        target_id, action, reason_code, reverses_action_id,
                                        created_at)
        VALUES ('admin', ${lead.adminId}::uuid, ${memberId}::uuid, 'users', ${memberId}::uuid,
                ${action}::moderation_action_t, ${reason}, ${reverses}::uuid,
                now() - make_interval(days => ${daysAgo}))
        RETURNING id::text AS id`);
      return made!.id;
    };
    const count = (category: string, lookback: number | null) =>
      withAdminTx(database, (tx) => priorSanctions(tx, memberId, category, lookback));
    await add('warn', 'harassment', 10); // counts
    await add('restrict', 'harassment', 200); // outside a 180-day look-back
    const overturned = await add('suspend', 'harassment', 20);
    await add('dismiss', 'harassment', 5, overturned); // the overturn reverses it
    await add('warn', 'fake_identity', 3); // another category
    expect(await count('harass', 180)).toBe(1);
    // All time takes the old one too; still not the reversed one or the other category.
    expect(await count('harass', null)).toBe(2);
    expect(await count('fake', 180)).toBe(1);
    expect(await count('money', null)).toBe(0);
  });

  test('a request against a version that moved on is not approved', async () => {
    await withRemoteConfigForTest({ [LADDER_KEY]: ladder(4) }, async () => {
      const asked = await call(lead, 'PUT', { ladder: ladder(4), reason }, '"4"');
      expect(asked.status).toBe(202);
      const { approval_id: approvalId } = (await asked.json()) as { approval_id: string };
      // Someone else's change lands first.
      await withAdminTx(database, (tx) =>
        tx.execute(sql`
          UPDATE remote_config SET value = jsonb_set(value, '{version}', '5')
           WHERE key = ${LADDER_KEY}`),
      );
      const decided = await access.approvals.approve(
        {
          caller: { ip: '203.0.113.9', userAgent: 'ladder-test' },
          adminId: second.adminId,
          sessionId: second.sessionId,
        },
        approvalId,
        null,
      );
      expect(decided.ok).toBe(false);
      expect((await stored()).version).toBe(5);
    });
  });
});
