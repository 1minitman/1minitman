import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { withAuditedAdminTx } from '../admin-access';
import type {
  AccountSignal,
  BillingPort,
  MemberSessionRevoker,
  SessionDenyList,
} from '../member-administration';
import { mod05Lift } from '../safety-appeals';
import type { CaseActor } from './application/ports';
import { mod05Restrictions } from './infrastructure/restrictions';

// P-0650 (TRX-431) on PostgreSQL: MOD-05's commands for a MOD-09 case decision and an appeal
// overturn, run in the caller's own transaction. A rollback leaves nothing behind and the
// follow-ups (sessions denied, the account signal, billing) run only after a commit.

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('MOD-05 sanctions from MOD-09 cases and appeals (P-0650)', () => {
  let database: Database;
  const run = crypto.randomUUID().slice(0, 8);
  let adminId: string;
  let n = 0;
  const denied: string[] = [];
  const signals: string[] = [];
  const billing: string[] = [];

  const revoker: MemberSessionRevoker = {
    revoke: async (tx: Tx, input) =>
      (
        await tx.execute<{ id: string }>(sql`
          UPDATE sessions SET revoked_at = now(), revoke_reason = ${input.reason}
           WHERE user_id = ${input.memberId}::uuid AND revoked_at IS NULL
          RETURNING id::text AS id`)
      ).map((row) => row.id),
  };
  const denyList: SessionDenyList = {
    deny: (ids) => {
      denied.push(...ids);
      return Promise.resolve();
    },
  };
  const signal: AccountSignal = {
    changed: (memberId, status) => {
      signals.push(`${memberId}:${status}`);
      return Promise.resolve();
    },
  } as AccountSignal;
  const fakeBilling: Pick<BillingPort, 'pauseWebSubscription' | 'resumeWebSubscription'> = {
    pauseWebSubscription: (id) => {
      billing.push(`pause:${id}`);
      return Promise.resolve();
    },
    resumeWebSubscription: (id) => {
      billing.push(`resume:${id}`);
      return Promise.resolve();
    },
  };
  const warnings: string[] = [];
  const port = mod05Restrictions({
    revoker,
    denyList,
    signal,
    billing: fakeBilling,
    durations: () => Promise.resolve({}),
    warn: (message) => warnings.push(message),
  });
  const lift = mod05Lift({ signal, billing: fakeBilling, warn: (m) => warnings.push(m) });

  const actor = (): CaseActor => ({
    context: {
      actorKind: 'admin',
      adminId,
      permissionKey: 'cases.claim',
      reason: 'P-0650 test',
    },
    adminId,
    scopes: [{ kind: 'global', value: null }],
  });

  /** A member with a profile and two live sessions, and an open report case about them. */
  const memberWithCase = async () => {
    n += 1;
    const [user] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, country, status)
      VALUES (${`p650.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'NG', 'active')
      RETURNING id::text AS id`);
    const memberId = user!.id;
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${memberId}::uuid, ${`Case${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    for (let s = 0; s < 2; s += 1) {
      await database.db.execute(sql`
        INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind)
        VALUES (${memberId}::uuid, 'password', now() + interval '30 days', 'app')`);
    }
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    status, sla_due_at, claimed_by, claimed_at)
      VALUES ('report', ${memberId}::uuid, 'reports', uuid_v7(), 'NG', 'claimed',
              now() + interval '24 hours', ${adminId}::uuid, now())
      RETURNING id::text AS id`);
    return { memberId, caseId: row!.id };
  };

  const stateOf = async (memberId: string) => {
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT u.status::text AS status,
             (SELECT count(*)::int FROM account_restrictions r WHERE r.user_id = u.id) AS restrictions,
             (SELECT count(*)::int FROM moderation_actions m WHERE m.target_user_id = u.id) AS actions,
             (SELECT count(DISTINCT nt.template_code)::int FROM notifications nt WHERE nt.user_id = u.id)
               AS notices,
             (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL)
               AS live_sessions
        FROM users u WHERE u.id = ${memberId}::uuid`);
    return row!;
  };

  /** Decides in one audited admin transaction, as the case store does; runs afterCommit after it. */
  const decide = async (
    request: Parameters<typeof port.apply>[2],
    rollback = false,
  ): Promise<Awaited<ReturnType<typeof port.apply>>> => {
    let after: (() => Promise<void>) | undefined;
    const result = await withAuditedAdminTx(database, actor().context, async (tx, audit) => {
      const applied = await port.apply(tx, actor(), request, audit);
      if (applied.kind === 'applied') after = applied.afterCommit;
      await audit({
        action: 'case.decide',
        targetType: 'moderation_case',
        targetId: request.caseId,
      });
      if (rollback) throw new Error('the case write failed after the sanction');
      return applied;
    });
    await after?.();
    return result;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    const [admin] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`p650.${run}@1minit.com`}, 'Synthetic Case Admin', 'p650', 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id::text AS id`);
    adminId = admin!.id;
  });

  afterAll(async () => {
    await database.close();
  });

  test('a case restriction is MOD-05’s write in the case transaction: the row names the case and the ladder; follow-ups after commit', async () => {
    const { memberId, caseId } = await memberWithCase();
    const result = await decide({
      caseId,
      memberId,
      action: 'restrict',
      reasonCode: 'harassment',
      durationHours: 24,
      scope: ['new_conversations'],
      note: 'abusive messages',
      ladderSuggestion: { step: { action: 'restrict', duration_hours: 24 } },
    });
    expect(result.kind).toBe('applied');
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT r.kind::text AS kind, r.source, r.scope, m.case_id::text AS case_id,
             m.action::text AS action, m.ladder_suggestion
        FROM account_restrictions r JOIN moderation_actions m ON m.id = r.action_id
       WHERE r.user_id = ${memberId}::uuid`);
    expect(row).toEqual({
      kind: 'restricted',
      source: 'moderator',
      scope: ['new_conversations'],
      case_id: caseId,
      action: 'restrict',
      ladder_suggestion: { step: { action: 'restrict', duration_hours: 24 } },
    });
    expect(await stateOf(memberId)).toMatchObject({ status: 'restricted', notices: 1 });
    expect(signals).toContain(`${memberId}:restricted`);
  });

  test('rule 23 (P-0870): a restriction confirmed on a chargeback review case is sourced chargeback; a suspension there stays the moderator’s', async () => {
    const restricted = await memberWithCase();
    expect(
      (
        await decide({
          caseId: restricted.caseId,
          memberId: restricted.memberId,
          action: 'restrict',
          reasonCode: 'chargeback',
          memberMessageKey: 'sanction.chargeback',
          durationHours: 24,
          restrictionSource: 'chargeback',
        })
      ).kind,
    ).toBe('applied');
    const sourceOf = async (memberId: string) =>
      (
        await database.db.execute<{ kind: string; source: string; reason_code: string }>(sql`
          SELECT kind::text AS kind, source, reason_code FROM account_restrictions
           WHERE user_id = ${memberId}::uuid`)
      ).map((row) => ({ ...row }));
    expect(await sourceOf(restricted.memberId)).toEqual([
      { kind: 'restricted', source: 'chargeback', reason_code: 'chargeback' },
    ]);

    const suspended = await memberWithCase();
    await decide({
      caseId: suspended.caseId,
      memberId: suspended.memberId,
      action: 'suspend',
      reasonCode: 'chargeback',
      memberMessageKey: 'sanction.chargeback',
      durationHours: 168,
      restrictionSource: 'chargeback',
    });
    expect(await sourceOf(suspended.memberId)).toEqual([
      { kind: 'suspended', source: 'moderator', reason_code: 'chargeback' },
    ]);
  });

  test('a case transaction that rolls back after the sanction leaves no restriction, no N21, no ledger row and no deny-list entry; afterCommit never runs', async () => {
    const { memberId, caseId } = await memberWithCase();
    const before = { denied: denied.length, signals: signals.length, billing: billing.length };
    for (const action of ['restrict', 'suspend'] as const) {
      await expect(
        decide(
          {
            caseId,
            memberId,
            action,
            reasonCode: 'harassment',
            durationHours: action === 'suspend' ? 168 : 24,
            note: 'rolled back',
          },
          true,
        ),
      ).rejects.toThrow('the case write failed after the sanction');
    }
    expect(await stateOf(memberId)).toEqual({
      status: 'active',
      restrictions: 0,
      actions: 0,
      notices: 0,
      live_sessions: 2,
    });
    expect({ denied: denied.length, signals: signals.length, billing: billing.length }).toEqual(
      before,
    );
  });

  test('a case suspension ends the sessions in the transaction and denies them only after commit, with billing paused', async () => {
    const { memberId, caseId } = await memberWithCase();
    const result = await decide({
      caseId,
      memberId,
      action: 'suspend',
      reasonCode: 'harassment',
      durationHours: 168,
      note: 'a week',
    });
    expect(result.kind).toBe('applied');
    expect(await stateOf(memberId)).toMatchObject({ status: 'suspended', live_sessions: 0 });
    const ended = await database.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM sessions WHERE user_id = ${memberId}::uuid`);
    expect(denied).toEqual(expect.arrayContaining(ended.map((row) => row.id)));
    expect(billing).toContain(`pause:${memberId}`);
    expect(signals).toContain(`${memberId}:suspended`);
    // A suspension is offered in whole days: 36 hours is refused and nothing is written.
    const other = await memberWithCase();
    await expect(
      decide({
        caseId: other.caseId,
        memberId: other.memberId,
        action: 'suspend',
        reasonCode: 'harassment',
        durationHours: 36,
      }),
    ).rejects.toMatchObject({ code: 'validation' });
  });

  test('rule 15 on the case path: an under-18 reason warns, restricts or suspends nobody (422 reason_code); a ban waits for P-0681 (503)', async () => {
    const { memberId, caseId } = await memberWithCase();
    for (const [action, reasonCode] of [
      ['restrict', 'minor'],
      ['suspend', 'permanent_minor'],
      ['warn', 'minor'],
      ['warn', 'permanent_minor'],
    ] as const) {
      const refused = decide({ caseId, memberId, action, reasonCode });
      await expect(refused).rejects.toMatchObject({
        code: 'validation',
        details: {
          errors: [expect.objectContaining({ path: 'reason_code', code: 'not_allowed' })],
        },
      });
    }
    const ban = decide({ caseId, memberId, action: 'ban', reasonCode: 'minor' });
    await expect(ban).rejects.toMatchObject({ code: 'dependency_unavailable' });
    expect(await stateOf(memberId)).toMatchObject({
      status: 'active',
      restrictions: 0,
      actions: 0,
    });
  });

  test('a warning is a ledger row only: no restriction, no status change, no follow-up', async () => {
    const { memberId, caseId } = await memberWithCase();
    const before = signals.length;
    const result = await decide({
      caseId,
      memberId,
      action: 'warn',
      reasonCode: 'harassment',
      note: 'first warning',
    });
    expect(result.kind).toBe('applied');
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT action::text AS action, case_id::text AS case_id, note FROM moderation_actions
       WHERE target_user_id = ${memberId}::uuid`);
    expect(row).toEqual({ action: 'warn', case_id: caseId, note: 'first warning' });
    expect(await stateOf(memberId)).toMatchObject({
      status: 'active',
      restrictions: 0,
      notices: 0,
    });
    expect(signals.length).toBe(before);
  });

  test('an appeal overturn lifts through MOD-05 in the appeal transaction: reversing row, N35, signal after commit; a ban waits for P-0681', async () => {
    const { memberId, caseId } = await memberWithCase();
    await decide({
      caseId,
      memberId,
      action: 'restrict',
      reasonCode: 'harassment',
      durationHours: 24,
    });
    const [restriction] = await database.db.execute<{ id: string; action_id: string }>(sql`
      SELECT id::text AS id, action_id::text AS action_id FROM account_restrictions
       WHERE user_id = ${memberId}::uuid`);
    let after: (() => Promise<void>) | undefined;
    const lifted = await withAuditedAdminTx(database, actor().context, async (tx, audit) => {
      const result = await lift.lift(
        tx,
        actor(),
        {
          appealId: crypto.randomUUID(),
          caseId,
          memberId,
          restrictionId: restriction!.id,
          kind: 'restricted',
          reversesActionId: restriction!.action_id,
          reason: 'overturned on appeal',
        },
        audit,
      );
      if (result.kind === 'lifted') after = result.afterCommit;
      return result;
    });
    expect(lifted.kind).toBe('lifted');
    expect(signals).not.toContain(`${memberId}:active`);
    await after?.();
    expect(signals).toContain(`${memberId}:active`);
    const [reversal] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT action::text AS action, reverses_action_id::text AS reverses, case_id::text AS case_id
        FROM moderation_actions WHERE target_user_id = ${memberId}::uuid
         AND action = 'lift_restriction'`);
    expect(reversal).toEqual({
      action: 'lift_restriction',
      reverses: restriction!.action_id,
      case_id: caseId,
    });
    const notices = await database.db.execute<{ template_code: string }>(sql`
      SELECT DISTINCT template_code FROM notifications WHERE user_id = ${memberId}::uuid ORDER BY template_code`);
    expect(notices.map((row) => row.template_code)).toEqual(['N21', 'N35']);
    const ban = withAuditedAdminTx(database, actor().context, async (tx, audit) =>
      lift.lift(
        tx,
        actor(),
        {
          appealId: crypto.randomUUID(),
          caseId,
          memberId,
          restrictionId: restriction!.id,
          kind: 'banned',
          reversesActionId: null,
          reason: 'a ban overturn',
        },
        audit,
      ),
    );
    await expect(ban).rejects.toMatchObject({ code: 'dependency_unavailable' });
  });
});
