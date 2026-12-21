import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AdminCaseListQuerySchema } from '@1minitman/contracts';
import { createDatabase, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { AccountSignal, BillingPort, MemberSessionRevoker } from '../member-administration';
import type { CaseActor, CaseDecideInput, RestrictionPort } from './application/ports';
import { postgresCaseStore } from './infrastructure/case-store';
import { mod05Restrictions } from './infrastructure/restrictions';

// P-0680 (TRX-460; GAP-MOD09-30) on PostgreSQL: the case `abuse.auto_restrict` opens holds the
// automatic restriction (no end, pending review), and every decision on it lifts or replaces it,
// so none outlives its case (coordinator, 20 Dec 2026): a dismissal lifts it (MOD-05's lift: N35,
// its audit row, the moderator as lifter); a restriction or a suspension replaces it, both in the
// ledger; a warning is refused (422); without the lift wired, a dismissal is refused (503). The
// worker's own rows are made here as `abuse.auto_restrict` writes them (apps/worker
// `abuse-auto-restrict.integration.test.ts` proves that write).

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('cases holding an automatic restriction (P-0680)', () => {
  let database: Database;
  const run = crypto.randomUUID().slice(0, 8);
  let adminId: string;
  let n = 0;
  const signals: string[] = [];

  const revoker: MemberSessionRevoker = {
    revoke: async (tx: Tx, input) =>
      (
        await tx.execute<{ id: string }>(sql`
          UPDATE sessions SET revoked_at = now(), revoke_reason = ${input.reason}
           WHERE user_id = ${input.memberId}::uuid AND revoked_at IS NULL
          RETURNING id::text AS id`)
      ).map((row) => row.id),
  };
  const signal = {
    changed: (memberId: string, status: string) => {
      signals.push(`${memberId}:${status}`);
      return Promise.resolve();
    },
  } as AccountSignal;
  const billing: Pick<BillingPort, 'pauseWebSubscription'> = {
    pauseWebSubscription: () => Promise.resolve(),
  };
  const port = mod05Restrictions({
    revoker,
    denyList: { deny: () => Promise.resolve() },
    signal,
    billing,
    durations: () => Promise.resolve({}),
    warn: () => {},
  });

  const actor = (): CaseActor => ({
    context: { actorKind: 'admin', adminId, permissionKey: 'cases.claim', reason: 'P-0680 test' },
    adminId,
    scopes: [{ kind: 'global', value: null }],
  });
  const storeWith = (restrictions: RestrictionPort) =>
    postgresCaseStore({
      database,
      restrictions,
      scopesOf: () => Promise.resolve([{ kind: 'global', value: null }]),
    });

  /**
   * A member restricted by an abuse rule, as `abuse.auto_restrict` leaves them: the restriction
   * (no end, source `rules_engine`), its system ledger row naming the case, and the
   * `abuse_rule_hit` case on the restriction, claimed by this run's admin.
   */
  const autoRestricted = async () => {
    n += 1;
    const [user] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, country, status)
      VALUES (${`p680.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'NG', 'restricted')
      RETURNING id::text AS id`);
    const memberId = user!.id;
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${memberId}::uuid, ${`Auto${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    const [ids] = await database.db.execute<{ id: string }>(sql`SELECT uuid_v7()::text AS id`);
    const restrictionId = ids!.id;
    const [opened] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority, country,
                                    status, sla_due_at, claimed_by, claimed_at)
      VALUES ('abuse_rule_hit', ${memberId}::uuid, 'account_restrictions', ${restrictionId}::uuid, 4,
              'NG', 'claimed', now() + interval '24 hours', ${adminId}::uuid, now())
      RETURNING id::text AS id`);
    const caseId = opened!.id;
    const [action] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (case_id, actor_kind, target_user_id, target_type, target_id,
                                      action, reason_code, note)
      VALUES (${caseId}::uuid, 'system', ${memberId}::uuid, 'user', ${memberId}::uuid, 'restrict',
              'abuse_rule', 'abuse rule synthetic v1 on message')
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO account_restrictions (id, user_id, kind, source, reason_code, member_message_key,
                                        action_id, ends_at)
      VALUES (${restrictionId}::uuid, ${memberId}::uuid, 'restricted', 'rules_engine', 'abuse_rule',
              'sanction.abuse_rule', ${action!.id}::uuid, NULL)`);
    return { memberId, caseId, restrictionId, autoActionId: action!.id };
  };

  const restrictionsOf = (memberId: string) =>
    database.db.execute<{
      id: string;
      kind: string;
      source: string;
      live: boolean;
      ends: boolean;
      lifted_by: string | null;
    }>(sql`
      SELECT id::text AS id, kind::text AS kind, source, lifted_at IS NULL AS live,
             ends_at IS NOT NULL AS ends, lifted_by::text AS lifted_by
        FROM account_restrictions WHERE user_id = ${memberId}::uuid ORDER BY created_at, id`);
  const ledgerOf = (memberId: string) =>
    database.db.execute<{
      action: string;
      actor_kind: string;
      case_id: string | null;
      reverses: string | null;
    }>(sql`
      SELECT action::text AS action, actor_kind::text AS actor_kind, case_id::text AS case_id,
             reverses_action_id::text AS reverses
        FROM moderation_actions WHERE target_user_id = ${memberId}::uuid ORDER BY created_at, id`);
  const caseOf = async (caseId: string) => {
    const [row] = await database.db.execute<{ status: string; decision: string | null }>(sql`
      SELECT status::text AS status, decision::text AS decision
        FROM moderation_cases WHERE id = ${caseId}::uuid`);
    return { ...row! };
  };
  const statusOf = async (memberId: string) => {
    const [row] = await database.db.execute<{ status: string }>(sql`
      SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid`);
    return row!.status;
  };
  const noticesOf = async (memberId: string) =>
    (
      await database.db.execute<{ template_code: string }>(sql`
        SELECT DISTINCT template_code FROM notifications WHERE user_id = ${memberId}::uuid
         ORDER BY template_code`)
    ).map((row) => row.template_code);
  const auditOf = async (memberId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${memberId} ORDER BY id`)
    ).map((row) => row.action);

  const decision = (over: Partial<CaseDecideInput>): CaseDecideInput =>
    ({
      decision: 'dismiss',
      reason_code: 'abuse_rule',
      reason: 'P-0680 review',
      ...over,
    }) as CaseDecideInput;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    const [admin] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`p680.${run}@1minit.com`}, 'Synthetic Review Admin', 'p680', 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id::text AS id`);
    adminId = admin!.id;
  });

  afterAll(async () => {
    await database.close();
  });

  test('the case is on the safety desk, due, and holds the restriction', async () => {
    const { caseId, memberId } = await autoRestricted();
    const store = storeWith(port);
    const page = await store.list(
      actor(),
      AdminCaseListQuerySchema.parse({ kind: 'abuse_rule_hit', claimed_by: 'me' }),
    );
    const listed = page.items.find((item) => item.id === caseId);
    expect(listed?.kind).toBe('abuse_rule_hit');
    expect((await restrictionsOf(memberId)).map((r) => ({ ...r }))).toEqual([
      expect.objectContaining({
        kind: 'restricted',
        source: 'rules_engine',
        live: true,
        ends: false,
      }),
    ]);
  });

  test('dismiss lifts the automatic restriction: lifted by the moderator, N35, the lift audited, the case decided', async () => {
    const { memberId, caseId, restrictionId, autoActionId } = await autoRestricted();
    const answer = await storeWith(port).decide(
      actor(),
      caseId,
      decision({ note: 'false positive' }),
    );
    expect(answer.kind).toBe('decided');
    expect((await restrictionsOf(memberId)).map((r) => ({ ...r }))).toEqual([
      {
        id: restrictionId,
        kind: 'restricted',
        source: 'rules_engine',
        live: false,
        ends: false,
        lifted_by: adminId,
      },
    ]);
    expect(await statusOf(memberId)).toBe('active');
    const ledger = (await ledgerOf(memberId)).map((r) => ({ ...r }));
    expect(ledger).toContainEqual({
      action: 'lift_restriction',
      actor_kind: 'admin',
      case_id: caseId,
      reverses: autoActionId,
    });
    expect(await noticesOf(memberId)).toEqual(['N35']);
    expect(await auditOf(memberId)).toEqual(['member.restriction.lift']);
    expect(await caseOf(caseId)).toEqual({ status: 'decided', decision: 'dismiss' });
    // After the commit: the member's sockets hear the lift.
    expect(signals).toContain(`${memberId}:active`);
  });

  test("restrict replaces it with the moderator's restriction; both stay in the ledger", async () => {
    const { memberId, caseId, restrictionId } = await autoRestricted();
    const answer = await storeWith(port).decide(
      actor(),
      caseId,
      decision({
        decision: 'restrict',
        reason_code: 'harassment',
        member_message_key: 'sanction.harassment',
        duration_hours: 168,
        off_ladder_reason: 'confirmed on review',
      }),
    );
    expect(answer.kind).toBe('decided');
    const rows = (await restrictionsOf(memberId)).map((r) => ({ ...r }));
    expect(rows).toEqual([
      expect.objectContaining({ id: restrictionId, source: 'rules_engine', live: false }),
      expect.objectContaining({ kind: 'restricted', source: 'moderator', live: true, ends: true }),
    ]);
    expect(await statusOf(memberId)).toBe('restricted');
    // One transaction: the same created_at, so compared as sets.
    expect((await ledgerOf(memberId)).map((r) => r.action).sort()).toEqual([
      'lift_restriction',
      'restrict',
      'restrict',
    ]);
    expect((await noticesOf(memberId)).sort()).toEqual(['N21', 'N35']);
    expect(await caseOf(caseId)).toEqual({ status: 'decided', decision: 'restrict' });
  });

  test('suspend lifts it too, so it cannot outlive the suspension', async () => {
    const { memberId, caseId, restrictionId } = await autoRestricted();
    await storeWith(port).decide(
      actor(),
      caseId,
      decision({
        decision: 'suspend',
        reason_code: 'harassment',
        member_message_key: 'sanction.harassment',
        duration_hours: 168,
        off_ladder_reason: 'confirmed on review',
      }),
    );
    const rows = (await restrictionsOf(memberId)).map((r) => ({ ...r }));
    expect(rows).toEqual([
      expect.objectContaining({ id: restrictionId, live: false }),
      expect.objectContaining({ kind: 'suspended', live: true, ends: true }),
    ]);
    expect(await statusOf(memberId)).toBe('suspended');
    expect(await caseOf(caseId)).toEqual({ status: 'decided', decision: 'suspend' });
  });

  test('warn is refused (422 not_allowed) and changes nothing', async () => {
    const { memberId, caseId } = await autoRestricted();
    await expect(
      storeWith(port).decide(
        actor(),
        caseId,
        decision({
          decision: 'warn',
          reason_code: 'harassment',
          member_message_key: 'sanction.harassment',
          off_ladder_reason: 'trying a warning',
        }),
      ),
    ).rejects.toMatchObject({
      code: 'validation',
      details: { errors: [expect.objectContaining({ path: 'decision', code: 'not_allowed' })] },
    });
    expect((await restrictionsOf(memberId)).map((r) => r.live)).toEqual([true]);
    expect(await caseOf(caseId)).toEqual({ status: 'claimed', decision: null });
  });

  test('without the lift wired, a dismissal is refused (503) and the restriction and case stay', async () => {
    const { memberId, caseId } = await autoRestricted();
    const bare: RestrictionPort = { apply: port.apply };
    await expect(storeWith(bare).decide(actor(), caseId, decision({}))).rejects.toMatchObject({
      code: 'dependency_unavailable',
    });
    expect((await restrictionsOf(memberId)).map((r) => r.live)).toEqual([true]);
    expect(await caseOf(caseId)).toEqual({ status: 'claimed', decision: null });
  });
});
