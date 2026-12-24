import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createAdminAccess, withAuditedAdminTx, type AdminAccess } from '../admin-access';
import { createSessionTokens } from '../member-identity';
import { noopBillingPort, registerMemberAdminExecutors } from '../member-administration';
import { appealApprovalLink, mod05Lift } from '../safety-appeals';
import type { CaseActor } from './application/ports';
import { caseApprovalLink } from './infrastructure/approval-link';
import { postgresCaseStore } from './infrastructure/case-store';
import { mod05Restrictions } from './infrastructure/restrictions';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// P-0681 (TRX-461) on PostgreSQL, through the MOD-01 approval engine and MOD-05's executors: a ban
// decided in a case (MOD-09 rule 20) and an overturned ban's unban (rule 25) are filed for a
// second admin in the decision's own transaction; the approval's execution finishes the case or
// the appeal, a rejection frees it, and one ban per member waits at a time (coordinator,
// 20 Dec 2026).

const url = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');

interface Who {
  adminId: string;
  sessionId: string;
}

describe.skipIf(!url)('bans and unbans from cases and appeals (P-0681)', () => {
  let database: Database;
  let access: AdminAccess;
  let lead: Who;
  let decider: Who;
  let reviewer: Who;
  let reasonCode: string;
  let minorCode: string;
  const admins: string[] = [];
  const roles: string[] = [];
  const members: string[] = [];

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [made] = await tx
        .insert(adminRoles)
        .values({ key: `${key}_${letters}`, name: `P-0681 ${key}`, description: 'P-0681 test' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: made!.id, permissionKey });
      }
      return made!.id;
    });
    roles.push(id);
    return id;
  };

  const makeAdmin = async (
    label: string,
    roleId: string,
    scope: { kind: 'global' | 'country'; value: string | null } = { kind: 'global', value: null },
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `p681.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Case Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({
        adminId: user!.id,
        roleId,
        scopeKind: scope.kind,
        scopeValue: scope.value,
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
    admins.push(adminId);
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor!.id,
      idleMinutes: 30,
    });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    return { adminId, sessionId: issued.sessionId };
  };

  const approvalActor = (who: Who) => ({
    caller: { ip: '203.0.113.41', userAgent: 'p0681-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const caseActor = (who: Who): CaseActor => ({
    context: {
      actorKind: 'admin',
      adminId: who.adminId,
      sessionId: who.sessionId,
      permissionKey: 'cases.claim',
      reason: 'P-0681 test',
    },
    adminId: who.adminId,
    scopes: [{ kind: 'global', value: null }],
  });

  let store: ReturnType<typeof postgresCaseStore>;
  let lift: ReturnType<typeof mod05Lift>;

  beforeAll(async () => {
    database = createDatabase({ url: url!, surface: 'admin', appEnv: 'local' });
    access = createAdminAccess({ appEnv: 'local', database });
    const caseSide = caseApprovalLink();
    const appealSide = appealApprovalLink();
    registerMemberAdminExecutors(access.approvalRegistry, {
      sessions: createSessionTokens({ database, redis: {} as never, access: {} as never }),
      deny: { deny: () => Promise.resolve() },
      signal: { changed: () => Promise.resolve(), entitlementsChanged: () => Promise.resolve() },
      billing: noopBillingPort,
      logger: { warn: () => undefined },
      appEnv: 'local',
      caseLink: {
        banExecuted: caseSide.banExecuted,
        unbanExecuted: appealSide.unbanExecuted,
        approvalClosed: (tx, input) =>
          input.appealId
            ? appealSide.approvalClosed(tx, { ...input, appealId: input.appealId })
            : caseSide.approvalClosed(tx, input),
      },
    });
    const restrictions = mod05Restrictions({
      revoker: { revoke: () => Promise.resolve([]) },
      denyList: { deny: () => Promise.resolve() },
      signal: { changed: () => Promise.resolve() } as never,
      billing: { pauseWebSubscription: () => Promise.resolve() },
      durations: () => Promise.resolve({}),
      warn: () => undefined,
      approvals: access.approvals,
    });
    store = postgresCaseStore({
      database,
      restrictions,
      scopesOf: () => Promise.resolve([{ kind: 'global', value: null }]),
    });
    lift = mod05Lift({
      signal: { changed: () => Promise.resolve() } as never,
      billing: { resumeWebSubscription: () => Promise.resolve() },
      warn: () => undefined,
      approvals: access.approvals,
    });
    const leadRole = await role('lead', [
      'cases.claim',
      'users.read',
      'users.ban',
      'approvals.decide',
    ]);
    const reviewerRole = await role('reviewer', ['cases.claim']);
    lead = await makeAdmin('lead', leadRole);
    decider = await makeAdmin('decider', leadRole);
    reviewer = await makeAdmin('reviewer', reviewerRole);
    const [plain] = await database.db.execute<{ code: string }>(sql`
      SELECT code FROM decision_reasons
       WHERE domain = 'sanction' AND is_active AND category IS DISTINCT FROM 'minor'
       ORDER BY code LIMIT 1`);
    const [minor] = await database.db.execute<{ code: string }>(sql`
      SELECT code FROM decision_reasons
       WHERE domain = 'sanction' AND is_active AND category = 'minor' ORDER BY code LIMIT 1`);
    reasonCode = plain!.code;
    minorCode = minor!.code;
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(sql`
            UPDATE admin_approvals SET status = 'cancelled', decided_at = now()
             WHERE status = 'pending' AND requested_by IN ${admins}`);
          if (members.length > 0) {
            await tx.execute(sql`
              DELETE FROM users u WHERE u.id IN ${members}
                 AND NOT EXISTS (SELECT 1 FROM moderation_actions m WHERE m.target_user_id = u.id)`);
          }
          await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
          await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roles));
          await tx.delete(adminRoles).where(inArray(adminRoles.id, roles));
        }),
      url!,
    );
    await database.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  let n = 0;
  /** A member and an open report case about them, claimed by `who`. */
  const memberWithCase = async (who: Who) => {
    n += 1;
    const [user] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`p681.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10)
      RETURNING id::text AS id`);
    const memberId = user!.id;
    members.push(memberId);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${memberId}::uuid, ${`Pban${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(memberId, 'NG');
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    status, sla_due_at, claimed_by, claimed_at)
      VALUES ('report', ${memberId}::uuid, 'reports', uuid_v7(), 'NG', 'claimed',
              now() + interval '24 hours', ${who.adminId}::uuid, now())
      RETURNING id::text AS id`);
    return { memberId, caseId: row!.id };
  };

  const banDecision = (code: string) => ({
    decision: 'ban' as const,
    reason: 'P-0681 test decision',
    reason_code: code,
    member_message_key: 'safety.sanction.banned',
    off_ladder_reason: 'P-0681 test: a ban decided off the ladder',
  });

  const caseOf = async (caseId: string) => {
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT status::text AS status, decision::text AS decision,
             claimed_by::text AS claimed_by, pending_approval_id::text AS pending
        FROM moderation_cases WHERE id = ${caseId}::uuid`);
    return row!;
  };
  const memberStatus = async (memberId: string) => {
    const [row] = await database.db.execute<{ status: string }>(sql`
      SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid`);
    return row!.status;
  };
  const approve = async (approvalId: string) => {
    const done = await access.approvals.approve(approvalActor(decider), approvalId, null);
    if (!done.ok) throw new Error(`approve refused: ${done.code}`);
  };

  test('rule 20: a case ban waits for a second admin, audited under users.ban; approved, it bans and decides the case', async () => {
    const { memberId, caseId } = await memberWithCase(lead);
    const answer = await store.decide(caseActor(lead), caseId, banDecision(reasonCode));
    expect(answer.kind).toBe('pending_approval');
    const approvalId = (answer as { approvalId: string }).approvalId;
    expect(await caseOf(caseId)).toEqual({
      status: 'claimed',
      decision: null,
      claimed_by: lead.adminId,
      pending: approvalId,
    });
    expect(await memberStatus(memberId)).toBe('active');
    const [stored] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT action, permission_key, target_id, payload->'after'->>'case_id' AS case_id,
             requested_by::text AS requested_by
        FROM admin_approvals WHERE id = ${approvalId}::uuid`);
    expect(stored).toEqual({
      action: 'member.ban',
      permission_key: 'users.ban',
      target_id: memberId,
      case_id: caseId,
      requested_by: lead.adminId,
    });
    const [requested] = await database.db.execute<{ permission_key: string }>(sql`
      SELECT permission_key FROM admin_audit_log
       WHERE approval_id = ${approvalId}::uuid AND action = 'member.ban.request'`);
    expect(requested?.permission_key).toBe('users.ban');

    await approve(approvalId);
    expect(await memberStatus(memberId)).toBe('banned');
    expect(await caseOf(caseId)).toMatchObject({
      status: 'decided',
      decision: 'ban',
      pending: null,
    });
    const [action] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT case_id::text AS case_id, approval_id::text AS approval_id
        FROM moderation_actions WHERE target_user_id = ${memberId}::uuid AND action = 'ban'`);
    // The ban's ledger row names the case and its approval (rule 26's ladder columns are filled
    // when the case had a suggestion; this database seeds no ladder).
    expect(action).toEqual({ case_id: caseId, approval_id: approvalId });
    const [decided] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = 'case.decide' AND target_id = ${caseId} AND approval_id = ${approvalId}::uuid`);
    expect(decided?.n).toBe(1);
  });

  test('P-0680: an executed case ban closes the automatic restriction the case held, quietly (no N35), in the ledger and the audit', async () => {
    const { memberId, caseId } = await memberWithCase(lead);
    // As abuse.auto_restrict leaves it: a system restriction, no end, whose ledger row names the case.
    const [auto] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (case_id, actor_kind, target_user_id, target_type, target_id,
                                      action, reason_code, note)
      VALUES (${caseId}::uuid, 'system', ${memberId}::uuid, 'user', ${memberId}::uuid, 'restrict',
              'abuse_rule', 'abuse rule synthetic v1 on message')
      RETURNING id::text AS id`);
    const [restriction] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, action_id, ends_at)
      VALUES (${memberId}::uuid, 'restricted', 'rules_engine', 'abuse_rule', ${auto!.id}::uuid, NULL)
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      UPDATE users SET status = 'restricted' WHERE id = ${memberId}::uuid`);
    const answer = await store.decide(caseActor(lead), caseId, banDecision(reasonCode));
    expect(answer.kind).toBe('pending_approval');
    const approvalId = (answer as { approvalId: string }).approvalId;
    const liftedAt = async () => {
      const [row] = await database.db.execute<{ lifted: boolean; by: string | null }>(sql`
        SELECT lifted_at IS NOT NULL AS lifted, lifted_by::text AS by
          FROM account_restrictions WHERE id = ${restriction!.id}::uuid`);
      return { ...row! };
    };
    // Waiting for the second admin, the restriction still holds.
    expect(await liftedAt()).toEqual({ lifted: false, by: null });

    await approve(approvalId);
    expect(await memberStatus(memberId)).toBe('banned');
    expect(await liftedAt()).toEqual({ lifted: true, by: lead.adminId });
    const ledger = await database.db.execute<{ action: string; reverses: string | null }>(sql`
      SELECT action::text AS action, reverses_action_id::text AS reverses FROM moderation_actions
       WHERE target_user_id = ${memberId}::uuid AND case_id = ${caseId}::uuid
       ORDER BY created_at, id`);
    expect(ledger.map((r) => ({ ...r }))).toContainEqual({
      action: 'lift_restriction',
      reverses: auto!.id,
    });
    const [notices] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM notifications
       WHERE user_id = ${memberId}::uuid AND template_code = 'N35'`);
    expect(notices!.n).toBe(0);
    const [audited] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = 'member.restriction.lift' AND target_id = ${memberId}
         AND approval_id = ${approvalId}::uuid`);
    expect(audited!.n).toBe(1);
  });

  test('a reviewer without users.ban is refused 403 and told to escalate; a lead files the same ban', async () => {
    const { memberId, caseId } = await memberWithCase(reviewer);
    const refused = await store
      .decide(caseActor(reviewer), caseId, banDecision(reasonCode))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProblemError);
    expect((refused as ProblemError).code).toBe('permission');
    expect((refused as ProblemError).message).toContain('users.ban');
    expect((refused as ProblemError).message).toContain('Escalate');
    expect(await caseOf(caseId)).toMatchObject({ status: 'claimed', pending: null });
    const [none] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_approvals
       WHERE action = 'member.ban' AND target_id = ${memberId}`);
    expect(none?.n).toBe(0);

    await database.db.execute(sql`
      UPDATE moderation_cases SET claimed_by = ${lead.adminId}::uuid WHERE id = ${caseId}::uuid`);
    const filed = await store.decide(caseActor(lead), caseId, banDecision(reasonCode));
    expect(filed.kind).toBe('pending_approval');
  });

  test("requestInTx checks the requester's scope: users.ban for another country is 404 and files nothing", async () => {
    // The case is visible (the store's case scope is global here); the ban request is not, as the
    // requester's users.ban covers Ghana and the member is in Nigeria.
    const ghanaRole = await role('ghana_lead', ['cases.claim', 'users.read', 'users.ban']);
    const ghana = await makeAdmin('ghana', ghanaRole, { kind: 'country', value: 'GH' });
    const { memberId, caseId } = await memberWithCase(ghana);
    const refused = await store
      .decide(caseActor(ghana), caseId, banDecision(reasonCode))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProblemError);
    expect((refused as ProblemError).code).toBe('not_found');
    expect((refused as ProblemError).status).toBe(404);
    expect(await caseOf(caseId)).toMatchObject({ status: 'claimed', pending: null });
    const [none] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_approvals
       WHERE action = 'member.ban' AND target_id = ${memberId}`);
    expect(none?.n).toBe(0);
    expect(await memberStatus(memberId)).toBe('active');
  });

  test('rejected, the case stops waiting and stays claimed by its moderator', async () => {
    const { memberId, caseId } = await memberWithCase(lead);
    const answer = await store.decide(caseActor(lead), caseId, banDecision(reasonCode));
    const approvalId = (answer as { approvalId: string }).approvalId;
    const rejected = await access.approvals.reject(approvalActor(decider), approvalId, 'No.');
    expect(rejected.ok).toBe(true);
    expect(await caseOf(caseId)).toEqual({
      status: 'claimed',
      decision: null,
      claimed_by: lead.adminId,
      pending: null,
    });
    expect(await memberStatus(memberId)).toBe('active');
    const [closed] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_audit_log
       WHERE action = 'case.approval_closed' AND target_id = ${caseId}`);
    expect(closed?.n).toBe(1);
  });

  test('one pending ban per member: A11 then a case, and a case then A11, are 409 duplicate', async () => {
    const first = await memberWithCase(lead);
    const viaA11 = await access.approvals.request(approvalActor(lead), {
      action: 'member.ban',
      targetId: first.memberId,
      change: { reason_code: reasonCode },
      reason: 'P-0681 A11 ban',
    });
    expect(viaA11.ok).toBe(true);
    const second = await store
      .decide(caseActor(lead), first.caseId, banDecision(reasonCode))
      .catch((error: unknown) => error);
    expect((second as ProblemError).code).toBe('duplicate');
    expect(await caseOf(first.caseId)).toMatchObject({ status: 'claimed', pending: null });

    const other = await memberWithCase(lead);
    const viaCase = await store.decide(caseActor(lead), other.caseId, banDecision(reasonCode));
    expect(viaCase.kind).toBe('pending_approval');
    // A11's route answers the executor's problem: 409 `duplicate`.
    await expect(
      access.approvals.request(approvalActor(lead), {
        action: 'member.ban',
        targetId: other.memberId,
        change: { reason_code: reasonCode },
        reason: 'P-0681 A11 ban',
      }),
    ).rejects.toMatchObject({ code: 'duplicate' });
  });

  test('rule 15: a ban with a minor-category reason is filed from a case', async () => {
    const { caseId } = await memberWithCase(lead);
    const answer = await store.decide(caseActor(lead), caseId, banDecision(minorCode));
    expect(answer.kind).toBe('pending_approval');
    const [stored] = await database.db.execute<{ code: string }>(sql`
      SELECT payload->'after'->>'reason_code' AS code FROM admin_approvals
       WHERE id = ${(answer as { approvalId: string }).approvalId}::uuid`);
    expect(stored?.code).toBe(minorCode);
  });

  test('rule 25: overturning a ban files its unban; approved, the ban lifts and the appeal is overturned; rejected, it stays in review', async () => {
    const overturn = async () => {
      const { memberId, caseId } = await memberWithCase(lead);
      const asked = await access.approvals.request(approvalActor(lead), {
        action: 'member.ban',
        targetId: memberId,
        change: { reason_code: reasonCode },
        reason: 'P-0681 ban to appeal',
      });
      if (!asked.ok) throw new Error(`ban refused: ${asked.code}`);
      await approve(asked.approvalId);
      const [ban] = await database.db.execute<{ id: string; action_id: string }>(sql`
        SELECT id::text AS id, action_id::text AS action_id FROM account_restrictions
         WHERE user_id = ${memberId}::uuid AND kind = 'banned' AND lifted_at IS NULL`);
      const [appeal] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO appeals (user_id, restriction_id, text, status, case_id, claimed_at)
        VALUES (${memberId}::uuid, ${ban!.id}::uuid, 'I did not do it.', 'in_review',
                ${caseId}::uuid, now())
        RETURNING id::text AS id`);
      let after: (() => Promise<void>) | undefined;
      const result = await withAuditedAdminTx(
        database,
        caseActor(lead).context,
        async (tx, audit) => {
          const lifted = await lift.lift(
            tx,
            caseActor(lead),
            {
              appealId: appeal!.id,
              caseId,
              memberId,
              restrictionId: ban!.id,
              kind: 'banned',
              reversesActionId: ban!.action_id,
              reason: 'P-0681 overturn',
              decisionNote: 'The evidence does not hold.',
              memberMessageKey: 'safety.appeal.overturned',
            },
            audit,
          );
          if (lifted.kind === 'pending_approval') {
            await tx.execute(sql`
              UPDATE moderation_cases SET pending_approval_id = ${lifted.approvalId}::uuid
               WHERE id = ${caseId}::uuid`);
            after = lifted.afterCommit;
          }
          await audit({ action: 'appeal.overturn', targetType: 'appeal', targetId: appeal!.id });
          return lifted;
        },
      );
      await after?.();
      expect(result.kind).toBe('pending_approval');
      return {
        memberId,
        caseId,
        appealId: appeal!.id,
        approvalId: (result as { approvalId: string }).approvalId,
      };
    };
    const appealOf = async (id: string) => {
      const [row] = await database.db.execute<Record<string, unknown>>(sql`
        SELECT status::text AS status, decided_by::text AS decided_by,
               member_message_key FROM appeals WHERE id = ${id}::uuid`);
      return row!;
    };

    const won = await overturn();
    expect(await memberStatus(won.memberId)).toBe('banned');
    await approve(won.approvalId);
    expect(await memberStatus(won.memberId)).not.toBe('banned');
    expect(await appealOf(won.appealId)).toEqual({
      status: 'overturned',
      decided_by: lead.adminId,
      member_message_key: 'safety.appeal.overturned',
    });
    expect(await caseOf(won.caseId)).toMatchObject({ pending: null });

    const lost = await overturn();
    const rejected = await access.approvals.reject(approvalActor(decider), lost.approvalId, 'No.');
    expect(rejected.ok).toBe(true);
    expect(await appealOf(lost.appealId)).toMatchObject({ status: 'in_review' });
    expect(await caseOf(lost.caseId)).toMatchObject({ pending: null });
    expect(await memberStatus(lost.memberId)).toBe('banned');
  });
});
