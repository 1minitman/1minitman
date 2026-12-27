import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createQueueRegistry } from '../review-queue';
import { billingCreditPort } from '../billing-adapters';
import { createSafetyAppealsModule, pendingCredits, type CreditPort, type LiftPort } from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-09-API-08 (P-0494) on PostgreSQL: A16 appeals, rules 21–25 (TRX-284). Every row is
// synthetic and this run's own, removed after (the append-only ledger's rows stay, unread).

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('A16 appeals on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  /** The same routes with MOD-05's lift and a credit port that books, as stubs. */
  let liftApp: ReturnType<typeof createApp>;
  let billingApp: typeof liftApp;
  /** MOD-05's unban as a stub: it files a real approval row and answers pending (rule 25). */
  let pendingApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  const lifted: string[] = [];
  /** The life of each evidence link signed (P-0995: `storage.download_url_seconds`, set to 150). */
  const linkSeconds: (number | undefined)[] = [];
  /** P-1063: the links the evidence store signed, with their options. */
  const evidenceLinks: { ref: { bucket: string; key: string }; options: object }[] = [];
  const credited: { days: number; restrictionId: string }[] = [];
  let owed = 0;
  // P-1007: the detail's history length, set by the test that reads it.
  let historyItems = 50;
  let creditFails = false;
  let original: Who;
  let decider: Who;
  let other: Who;
  let ghana: Who;
  let queue: Who;
  let n = 0;

  const makeAdmin = async (
    label: string,
    scope: { kind: string; value?: string },
    permissions = ['appeals.decide', 'conversations.read_reported'],
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_app_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A16 appeals test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Appeals',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId: role!.id,
        scopeKind: scope.kind as 'global',
        ...(scope.value ? { scopeValue: scope.value } : {}),
      });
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
    // Both permissions need a fresh step-up.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  const member = async (country = 'NG') => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email) VALUES (${`app.${run}.${n}@example.test`})
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`App${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country);
    members.push(row!.id);
    return row!.id;
  };

  /** A sanction by `original` and the member's appeal against it. */
  const appealed = async (
    target: 'warning' | 'restricted' | 'suspended' | 'banned',
    country = 'NG',
  ) => {
    const userId = await member(country);
    const action = target === 'warning' ? 'warn' : target === 'banned' ? 'ban' : 'restrict';
    const [act] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type, target_id,
                                      action, reason_code)
      VALUES ('admin', ${original.adminId}::uuid, ${userId}::uuid, 'users', ${userId}::uuid,
              ${action}::moderation_action_t, 'harassment')
      RETURNING id::text AS id`);
    let restrictionId: string | null = null;
    if (target !== 'warning') {
      const [restriction] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO account_restrictions (user_id, kind, source, reason_code, action_id,
                                          starts_at, ends_at)
        VALUES (${userId}::uuid, ${target}::restriction_kind_t, 'moderator', 'harassment',
                ${act!.id}::uuid, now() - interval '2 days',
                ${target === 'banned' ? null : sql`now() + interval '5 days'`})
        RETURNING id::text AS id`);
      restrictionId = restriction!.id;
    }
    const [appeal] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO appeals (user_id, restriction_id, moderation_action_id, text)
      VALUES (${userId}::uuid, ${restrictionId}::uuid,
              ${restrictionId ? null : act!.id}::uuid, 'I did not send those messages.')
      RETURNING id::text AS id`);
    return { appealId: appeal!.id, userId, actionId: act!.id, restrictionId };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    access = createAdminAccess({ appEnv: 'local', database });
    original = await makeAdmin('original', { kind: 'global' });
    decider = await makeAdmin('decider', { kind: 'global' });
    other = await makeAdmin('other', { kind: 'global' });
    ghana = await makeAdmin('ghana', { kind: 'country', value: 'GH' });
    queue = await makeAdmin('queue', { kind: 'queue', value: 'appeal' });
    const base = testAppDeps();
    const config = {
      getOr: (key: string, fallback: unknown) =>
        Promise.resolve(key === 'storage.download_url_seconds' ? 150 : fallback),
    };
    const scopesOf = (adminId: string, permission: string) =>
      adminScopes(database, adminId, permission);
    const storage = {
      presignDownload: (
        ref: { bucket: string; key: string },
        options?: { expiresInSeconds?: number },
      ) => {
        linkSeconds.push(options?.expiresInSeconds);
        return {
          url: `https://signed.example.test/${ref.bucket}/${ref.key}`,
          expiresAt: new Date(Date.now() + 300_000),
        };
      },
    };
    // P-1055 (TRX-831): evidence is signed with the evidence token's store, apart from media.
    const evidenceStorage = {
      presignDownload: (
        ref: { bucket: string; key: string },
        options?: { expiresInSeconds?: number },
      ) => {
        linkSeconds.push(options?.expiresInSeconds);
        evidenceLinks.push({ ref, options: options ?? {} });
        return {
          url: `https://evidence.example.test/${ref.bucket}/${ref.key}`,
          expiresAt: new Date(Date.now() + 300_000),
        };
      },
    };
    const lift: LiftPort = {
      lift: (_tx, _actor, request) => {
        lifted.push(request.restrictionId);
        return Promise.resolve({ kind: 'lifted', actionId: crypto.randomUUID() });
      },
    };
    const credits: CreditPort = {
      owedDays: () => Promise.resolve(owed),
      credit: (_tx, window) => {
        if (creditFails) return Promise.reject(new Error('credit refused'));
        credited.push({ days: window.days, restrictionId: window.restrictionId });
        return Promise.resolve();
      },
    };
    const build = (ports: { lift?: LiftPort; credits?: CreditPort } = {}) =>
      createApp({
        ...base,
        surfaces: {
          ...base.surfaces,
          auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
          adminAccess: { readMe: access.readMe },
          safetyAppeals: {
            appeals: createSafetyAppealsModule({
              database,
              config: config as never,
              registry: createQueueRegistry(),
              storage,
              evidenceStorage,
              historyItems: () => historyItems,
              ...ports,
            }),
            scopesOf,
          },
        },
      });
    app = build();
    liftApp = build({ lift, credits });
    const unban: LiftPort = {
      lift: async (tx, actor) => {
        const [approval] = await tx.execute<{ id: string; expires_at: string }>(sql`
          INSERT INTO admin_approvals (permission_key, action, target_type, reason, requested_by)
          VALUES ('users.ban', 'member.unban', 'users', 'an unban from an appeal, for review',
                  ${actor.adminId}::uuid)
          RETURNING id::text AS id,
                    to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                      AS expires_at`);
        return {
          kind: 'pending_approval',
          approvalId: approval!.id,
          expiresAt: approval!.expires_at,
        };
      },
    };
    pendingApp = build({ lift: unban, credits });
    // P-0739 (GAP-MOD09-57): the credit as production wires it, MOD-10's billing adapter.
    billingApp = build({ lift, credits: billingCreditPort() });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM notifications WHERE user_id = ANY(${ids})`);
          await tx.execute(sql`DELETE FROM appeals WHERE user_id = ANY(${ids})`);
          await tx.execute(sql`
            DELETE FROM moderation_cases c WHERE c.subject_user_id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
          await tx.execute(sql`
            DELETE FROM account_restrictions r WHERE r.user_id = ANY(${ids})`);
          await tx.execute(sql`
            DELETE FROM users u WHERE u.id = ANY(${ids})
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)
               AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)`);
          const adminIds = sql`${`{${admins.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM admin_approvals WHERE requested_by = ANY(${adminIds})`);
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
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (who: Who, method: string, path: string, body?: unknown, on = app) =>
    on.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'reviewed the appeal against the evidence';
  const claim = (who: Who, id: string, on = app) =>
    call(who, 'POST', `/appeals/${id}/claim`, { reason }, on);
  const decide = (who: Who, id: string, decision: 'uphold' | 'overturn', on = app) =>
    call(
      who,
      'POST',
      `/appeals/${id}/decide`,
      {
        decision,
        member_message_key: 'sanction.harassment',
        decision_note: 'Checked the frozen messages.',
        reason,
      },
      on,
    );
  const appealOf = async (id: string) =>
    (
      await database.db.execute<Json>(sql`
        SELECT a.status::text AS status, a.decided_by::text AS decided_by,
               c.status::text AS case_status, c.decision::text AS case_decision,
               c.claimed_by::text AS claimed_by
          FROM appeals a LEFT JOIN moderation_cases c ON c.id = a.case_id
         WHERE a.id = ${id}::uuid`)
    )[0]!;
  const auditOf = async (id: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${id} ORDER BY id`)
    ).map((row) => row.action);
  const n28Of = async (userId: string) =>
    (
      await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM notifications
         WHERE user_id = ${userId}::uuid AND template_code = 'N28'`)
    )[0]!.n;
  const ids = async (who: Who, query = '') => {
    const res = await call(who, 'GET', `/appeals?limit=100${query}`);
    expect(res.status).toBe(200);
    return (await json(res)).items as Json[];
  };

  test('the list: in scope only, with the original decision and can_decide (rule 24)', async () => {
    const ng = await appealed('suspended');
    const gh = await appealed('warning', 'GH');
    const all = await ids(decider);
    const mine = all.find((item) => item.id === ng.appealId)!;
    expect(mine).toMatchObject({
      status: 'submitted',
      target: { type: 'restriction', kind: 'suspended', restriction_id: ng.restrictionId },
      original: { action: 'restrict', reason_code: 'harassment' },
      can_decide: true,
      overdue: false,
    });
    expect((all.find((item) => item.id === gh.appealId)!.target as Json).type).toBe('warning');
    // The original decider sees it, but may not decide it.
    expect((await ids(original)).find((item) => item.id === ng.appealId)!.can_decide).toBe(false);
    // A country scope sees its country only; the queue sees the unclaimed ones.
    const seenByGhana = (await ids(ghana)).map((item) => item.id);
    expect(seenByGhana).toContain(gh.appealId);
    expect(seenByGhana).not.toContain(ng.appealId);
    expect((await ids(queue)).map((item) => item.id)).toContain(ng.appealId);
    // Filters.
    expect((await ids(decider, '&sanction_kind=warning')).map((i) => i.id)).not.toContain(
      ng.appealId,
    );
    expect((await ids(decider, '&status=upheld')).map((i) => i.id)).not.toContain(ng.appealId);
    expect((await call(ghana, 'GET', `/appeals/${ng.appealId}`)).status).toBe(404);
    const detail = await json(await call(decider, 'GET', `/appeals/${ng.appealId}`));
    expect(detail).toMatchObject({
      text: 'I did not send those messages.',
      evidence_count: 0,
      decided_by: null,
    });
    expect((detail.history as Json[]).map((h) => h.id)).toContain(ng.actionId);
  });

  test('the detail shows cases.history_items of the member’s newest actions, read per request (P-1007)', async () => {
    const appeal = await appealed('warning');
    const [later] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (actor_kind, admin_id, target_user_id, target_type, target_id,
                                      action, reason_code, created_at)
      VALUES ('admin', ${original.adminId}::uuid, ${appeal.userId}::uuid, 'users',
              ${appeal.userId}::uuid, 'warn', 'harassment', now() + interval '1 second')
      RETURNING id::text AS id`);
    const history = async () =>
      (
        (await json(await call(decider, 'GET', `/appeals/${appeal.appealId}`))).history as Json[]
      ).map((h) => h.id);
    try {
      historyItems = 1;
      expect(await history()).toEqual([later!.id]);
      historyItems = 2;
      expect(await history()).toEqual([later!.id, appeal.actionId]);
    } finally {
      historyItems = 50;
    }
  });

  test('P-1042 (TRX-818) M4: each detail open writes member.view for the member; the list and a 404 write none', async () => {
    const ng = await appealed('warning');
    await ids(decider);
    expect((await call(ghana, 'GET', `/appeals/${ng.appealId}`)).status).toBe(404);
    expect(await auditOf(ng.userId)).toEqual([]);
    for (let open = 0; open < 2; open += 1) {
      expect((await call(decider, 'GET', `/appeals/${ng.appealId}`)).status).toBe(200);
    }
    const rows = await database.db.execute<{
      action: string;
      permission_key: string | null;
      admin_id: string | null;
    }>(sql`
      SELECT action, permission_key, admin_id::text AS admin_id FROM admin_audit_log
       WHERE target_id = ${ng.userId} ORDER BY id`);
    expect([...rows]).toEqual([
      { action: 'member.view', permission_key: 'appeals.decide', admin_id: decider.adminId },
      { action: 'member.view', permission_key: 'appeals.decide', admin_id: decider.adminId },
    ]);
    // The appeal is not the target: the member is.
    expect(await auditOf(ng.appealId)).toEqual([]);
  });

  test('claim: never the original decider; it makes and claims the appeal case', async () => {
    const one = await appealed('restricted');
    const refused = await claim(original, one.appealId);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await json(refused))).toContain('original_decider');
    expect((await claim(decider, one.appealId)).status).toBe(200);
    expect(await appealOf(one.appealId)).toMatchObject({
      status: 'in_review',
      case_status: 'claimed',
      claimed_by: decider.adminId,
    });
    expect((await claim(other, one.appealId)).status).toBe(409);
    // The queue scope no longer sees someone else's claim, in the list or by id, nor claims it.
    expect((await call(queue, 'GET', `/appeals/${one.appealId}`)).status).toBe(404);
    expect((await ids(queue)).map((item) => item.id)).not.toContain(one.appealId);
    expect((await claim(queue, one.appealId)).status).toBe(404);
    expect(await auditOf(one.appealId)).toEqual(['appeal.claim']);
  });

  test('rule 24 at decide: the original decider is refused even holding the claim', async () => {
    const one = await appealed('suspended');
    expect((await claim(decider, one.appealId)).status).toBe(200);
    // Claim refuses the original decider, so the claim is moved to them directly.
    await database.db.execute(sql`
      UPDATE moderation_cases SET claimed_by = ${original.adminId}::uuid
       WHERE id = (SELECT case_id FROM appeals WHERE id = ${one.appealId}::uuid)`);
    const refused = await decide(original, one.appealId, 'uphold');
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await json(refused))).toContain('original_decider');
    expect(await appealOf(one.appealId)).toMatchObject({ status: 'in_review' });
  });

  test('uphold: closes the appeal and its case (dismiss) and sends N28', async () => {
    const one = await appealed('suspended');
    // Not claimed yet.
    expect((await decide(decider, one.appealId, 'uphold')).status).toBe(409);
    expect((await claim(decider, one.appealId)).status).toBe(200);
    expect((await decide(other, one.appealId, 'uphold')).status).toBe(409);
    const res = await decide(decider, one.appealId, 'uphold');
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      status: 'upheld',
      member_message_key: 'sanction.harassment',
    });
    expect(await appealOf(one.appealId)).toMatchObject({
      status: 'upheld',
      decided_by: decider.adminId,
      case_status: 'decided',
      case_decision: 'dismiss',
    });
    expect(await n28Of(one.userId)).toBeGreaterThanOrEqual(1);
    expect(await auditOf(one.appealId)).toEqual(['appeal.claim', 'appeal.uphold']);
    expect((await decide(decider, one.appealId, 'overturn')).status).toBe(409);
  });

  test('rule 21: overturning a warning writes a reversing row; the original stays', async () => {
    const one = await appealed('warning');
    expect((await claim(decider, one.appealId)).status).toBe(200);
    expect((await decide(decider, one.appealId, 'overturn')).status).toBe(200);
    expect(await appealOf(one.appealId)).toMatchObject({
      status: 'overturned',
      case_decision: 'dismiss',
    });
    const ledger = await database.db.execute<Json>(sql`
      SELECT action::text AS action, reverses_action_id::text AS reverses
        FROM moderation_actions WHERE target_user_id = ${one.userId}::uuid ORDER BY created_at, id`);
    expect([...ledger]).toEqual([
      { action: 'warn', reverses: null },
      { action: 'dismiss', reverses: one.actionId },
    ]);
    expect(await n28Of(one.userId)).toBeGreaterThanOrEqual(1);
  });

  test('GAP-MOD09-56: overturning a restriction answers 503 without MOD-05, and changes nothing', async () => {
    const one = await appealed('restricted');
    expect((await claim(decider, one.appealId)).status).toBe(200);
    const res = await decide(decider, one.appealId, 'overturn');
    expect(res.status).toBe(503);
    expect((await json(res)).type).toContain('dependency_unavailable');
    expect(await appealOf(one.appealId)).toMatchObject({ status: 'in_review' });
    expect(await n28Of(one.userId)).toBe(0);
  });

  test('rule 25: an overturn lifts the sanction, credits owed paid days first, and records the lift', async () => {
    const none = await appealed('suspended');
    owed = 0;
    expect((await claim(decider, none.appealId, liftApp)).status).toBe(200);
    expect((await decide(decider, none.appealId, 'overturn', liftApp)).status).toBe(200);
    expect(lifted).toContain(none.restrictionId!);
    expect(await appealOf(none.appealId)).toMatchObject({
      status: 'overturned',
      case_decision: 'lift_restriction',
    });
    expect(await auditOf(none.appealId)).toEqual(['appeal.claim', 'appeal.overturn']);

    const paid = await appealed('restricted');
    owed = 3;
    expect((await claim(decider, paid.appealId, liftApp)).status).toBe(200);
    expect((await decide(decider, paid.appealId, 'overturn', liftApp)).status).toBe(200);
    expect(credited).toContainEqual({ days: 3, restrictionId: paid.restrictionId! });
    expect(await auditOf(paid.userId)).toContain('member.credit.create');

    const ban = await appealed('banned');
    owed = 0;
    expect((await claim(decider, ban.appealId, liftApp)).status).toBe(200);
    expect((await decide(decider, ban.appealId, 'overturn', liftApp)).status).toBe(200);
    expect(await appealOf(ban.appealId)).toMatchObject({ case_decision: 'unban' });
  });

  test('rule 25 with billing (P-0739, GAP-MOD09-57): an overturn that owes paid days books them, applied, once; no 503', async () => {
    const paid = await appealed('suspended');
    const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
      max: 1,
      onnotice: () => {},
    });
    try {
      // Suspended five days ago, on a paid plan the whole time.
      await owner`
        UPDATE account_restrictions SET starts_at = now() - interval '5 days'
         WHERE id = ${paid.restrictionId!}::uuid`;
      await owner`
        INSERT INTO entitlement_grants (user_id, source, plan_code, starts_at, ends_at)
        VALUES (${paid.userId}::uuid, 'subscription', 'premium', now() - interval '30 days', NULL)`;
      // The live plan the credit is applied to (GAP-MOD10-74: without one it waits unapplied).
      await owner`
        INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                   status, current_period_start, current_period_end)
        SELECT ${paid.userId}::uuid, 'premium', p.id, 'flutterwave', ${`s.${crypto.randomUUID()}`},
               'active', now() - interval '30 days', now() + interval '5 days'
          FROM prices p JOIN products pd ON pd.id = p.product_id
         WHERE pd.code = 'premium_monthly' AND p.provider = 'flutterwave'
         ORDER BY p.version DESC LIMIT 1`;
    } finally {
      await owner.end();
    }
    const creditsOf = async () =>
      (
        await database.db.execute<{ days: number; applied: boolean; reason: string }>(sql`
          SELECT days, applied_at IS NOT NULL AS applied, reason FROM billing_credits
           WHERE restriction_id = ${paid.restrictionId!}::uuid ORDER BY part`)
      ).map((row) => ({ ...row }));
    expect((await claim(decider, paid.appealId, billingApp)).status).toBe(200);
    expect((await decide(decider, paid.appealId, 'overturn', billingApp)).status).toBe(200);
    const booked = await creditsOf();
    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({ applied: true, reason: 'suspension_overturned' });
    expect(booked[0]!.days).toBeGreaterThanOrEqual(5);
    expect(booked[0]!.days).toBeLessThanOrEqual(6);
    expect(await appealOf(paid.appealId)).toMatchObject({ status: 'overturned' });
    // A second decision on the decided appeal is refused and books nothing more.
    expect((await decide(decider, paid.appealId, 'overturn', billingApp)).status).not.toBe(200);
    expect(await creditsOf()).toEqual(booked);
  });

  test('rule 25: a ban overturn waits for its unban; while it waits, no second decision', async () => {
    const ban = await appealed('banned');
    owed = 0;
    expect((await claim(decider, ban.appealId, pendingApp)).status).toBe(200);
    const asked = await decide(decider, ban.appealId, 'overturn', pendingApp);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    const [kase] = await database.db.execute<{ pending: string | null }>(sql`
      SELECT c.pending_approval_id::text AS pending FROM appeals a
        JOIN moderation_cases c ON c.id = a.case_id WHERE a.id = ${ban.appealId}::uuid`);
    expect(kase!.pending).toBe(approvalId);
    expect(await appealOf(ban.appealId)).toMatchObject({ status: 'in_review' });
    expect(await n28Of(ban.userId)).toBe(0);
    // A second decision would file a second unban (and credit twice): refused.
    const again = await decide(decider, ban.appealId, 'overturn', pendingApp);
    expect(again.status).toBe(409);
    expect(JSON.stringify(await json(again))).toContain('approval_pending');
    expect((await decide(decider, ban.appealId, 'uphold', pendingApp)).status).toBe(409);
  });

  test('rule 25: a ban overturn that owes paid days is refused until the unban can carry them', async () => {
    const ban = await appealed('banned');
    owed = 4;
    const before = credited.length;
    expect((await claim(decider, ban.appealId, pendingApp)).status).toBe(200);
    const res = await decide(decider, ban.appealId, 'overturn', pendingApp);
    expect(res.status).toBe(503);
    expect(credited.length).toBe(before);
    // Rolled back: no approval was left pending and the appeal waits as it was.
    const [kase] = await database.db.execute<{ pending: string | null }>(sql`
      SELECT c.pending_approval_id::text AS pending FROM appeals a
        JOIN moderation_cases c ON c.id = a.case_id WHERE a.id = ${ban.appealId}::uuid`);
    expect(kase!.pending).toBeNull();
    expect(await appealOf(ban.appealId)).toMatchObject({ status: 'in_review' });
    owed = 0;
  });

  test('rule 25: a lift and its credit commit together; a credit that fails undoes the overturn', async () => {
    const one = await appealed('suspended');
    owed = 2;
    creditFails = true;
    try {
      expect((await claim(decider, one.appealId, liftApp)).status).toBe(200);
      expect((await decide(decider, one.appealId, 'overturn', liftApp)).status).toBe(500);
    } finally {
      creditFails = false;
      owed = 0;
    }
    expect(await appealOf(one.appealId)).toMatchObject({ status: 'in_review' });
    expect(await auditOf(one.userId)).not.toContain('member.credit.create');
  });

  test('GAP-MOD09-57: the placeholder owes nothing without a subscription and never books', async () => {
    const userId = await member();
    const window = {
      memberId: userId,
      restrictionId: crypto.randomUUID(),
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date().toISOString(),
    };
    expect(await withAdminTx(database, (tx) => pendingCredits.owedDays(tx, window))).toBe(0);
    const refused = await withAdminTx(database, (tx) =>
      pendingCredits.credit(tx, { ...window, days: 2, reason: 'suspension_overturned' }),
    ).catch((error: unknown) => error);
    expect((refused as { code?: string }).code).toBe('dependency_unavailable');
  });

  test('rule 16 for appeals: evidence needs a fresh step-up; a stale one is 403 reauth_required and audits nothing', async () => {
    const one = await appealed('suspended');
    const stepUp = (at: SQL) =>
      database.db.execute(sql`
        UPDATE admin_sessions SET reauth_at = ${at} WHERE admin_id = ${decider.adminId}::uuid`);
    await stepUp(sql`now() - interval '1 hour'`);
    try {
      const res = await call(decider, 'POST', `/appeals/${one.appealId}/evidence`, { reason });
      expect(res.status).toBe(403);
      expect((await json(res)).reason).toBe('reauth_required');
      expect(await auditOf(one.appealId)).toEqual([]);
    } finally {
      await stepUp(sql`now()`);
    }
  });

  test('evidence: frozen screenshots, signed, watermarked, no-store, one audit row per open', async () => {
    const one = await appealed('suspended');
    // Evidence as media.process leaves it (P-0760): active, the clean copy in `originals` at its
    // `u/<member>/<media>` key, no renditions. One more is still processing: no link yet.
    // A third is still `active` but erased: the erasure step sets `deleted_at` and leaves the
    // status, so only `deleted_at` keeps a link from being signed.
    const evidence = async (status: string, deleted = false) => {
      const id = crypto.randomUUID();
      await database.db.execute(sql`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                  deleted_at)
        VALUES (${id}::uuid, ${one.userId}::uuid, 'evidence', ${`u/${one.userId}/${id}`},
                'image/jpeg', 1000, ${status}::media_status_t,
                ${deleted ? sql`now()` : sql`NULL`})`);
      return { id };
    };
    const media = await evidence('active');
    const pending = await evidence('processing');
    const erased = await evidence('active', true);
    // The admin API may only read evidence (0097's grants): the member's upload is the owner's.
    const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
      max: 1,
      onnotice: () => {},
    });
    try {
      await owner`
        INSERT INTO appeal_evidence (appeal_id, media_id, caption, created_at)
        VALUES (${one.appealId}::uuid, ${media.id}::uuid, 'The chat', now() - interval '1 second'),
               (${one.appealId}::uuid, ${pending.id}::uuid, 'Later', now()),
               (${one.appealId}::uuid, ${erased.id}::uuid, 'Erased', now() + interval '1 second')`;
    } finally {
      await owner.end();
    }
    linkSeconds.length = 0;
    const res = await call(decider, 'POST', `/appeals/${one.appealId}/evidence`, { reason });
    // Each evidence link lives `storage.download_url_seconds` (P-0995).
    expect(linkSeconds.length).toBeGreaterThan(0);
    expect(new Set(linkSeconds)).toEqual(new Set([150]));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await json(res);
    expect(body).toMatchObject({
      appeal_id: one.appealId,
      idle_close_minutes: 10,
      watermark: { display_name: 'decider' },
      items: [
        {
          caption: 'The chat',
          media: {
            media_id: media.id,
            url: `https://evidence.example.test/originals/u/${one.userId}/${media.id}`,
          },
        },
        { caption: 'Later', media: { media_id: pending.id, url: null, url_expires_at: null } },
        { caption: 'Erased', media: { media_id: erased.id, url: null, url_expires_at: null } },
      ],
    });
    expect(await auditOf(one.appealId)).toEqual(['appeal.evidence.view']);
    expect(
      (await call(ghana, 'POST', `/appeals/${one.appealId}/evidence`, { reason })).status,
    ).toBe(404);
  });

  test('P-1063: a frozen copy is signed first, in originals with the evidence store and its own type; else the live upload', async () => {
    const one = await appealed('suspended');
    const evidence = async (deleted: boolean) => {
      const id = crypto.randomUUID();
      await database.db.execute(sql`
        INSERT INTO media_assets (id, user_id, kind, storage_key, mime_type, bytes, status,
                                  deleted_at)
        VALUES (${id}::uuid, ${one.userId}::uuid, 'evidence', ${`e/${one.userId}/${id}`},
                'image/png', 1000, 'active', ${deleted ? sql`now()` : sql`NULL`})`);
      return id;
    };
    // The frozen one's upload is erased: only the copy can still be opened.
    const erased = await evidence(true);
    const live = await evidence(false);
    const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
      max: 1,
      onnotice: () => {},
    });
    let copyKey: string;
    try {
      const [frozen] = await owner<{ id: string }[]>`
        INSERT INTO appeal_evidence (appeal_id, media_id, caption, created_at)
        VALUES (${one.appealId}::uuid, ${erased}::uuid, 'Frozen', now() - interval '1 second')
        RETURNING id::text AS id`;
      copyKey = `e/frozen/a/${one.appealId}/${frozen!.id}`;
      await owner`UPDATE appeal_evidence
                     SET frozen_key = ${copyKey}, frozen_mime = 'application/pdf', frozen_at = now(),
                         frozen_state = 'copied'
                   WHERE id = ${frozen!.id}::uuid`;
      await owner`
        INSERT INTO appeal_evidence (appeal_id, media_id, caption, created_at)
        VALUES (${one.appealId}::uuid, ${live}::uuid, 'Live', now())`;
    } finally {
      await owner.end();
    }
    evidenceLinks.length = 0;
    const res = await call(decider, 'POST', `/appeals/${one.appealId}/evidence`, { reason });
    expect(res.status).toBe(200);
    const items = (await json(res)).items as Json[];
    expect(items.map((item) => item.media)).toEqual([
      {
        media_id: erased,
        url: `https://evidence.example.test/originals/${copyKey}`,
        url_expires_at: expect.any(String),
        frozen: true,
      },
      {
        media_id: live,
        url: `https://evidence.example.test/originals/e/${one.userId}/${live}`,
        url_expires_at: expect.any(String),
        frozen: false,
      },
    ]);
    expect(evidenceLinks[0]).toEqual({
      ref: { bucket: 'originals', key: copyKey },
      options: {
        expiresInSeconds: 150,
        responseContentType: 'application/pdf',
        responseContentDisposition: 'attachment',
      },
    });
  });
});
