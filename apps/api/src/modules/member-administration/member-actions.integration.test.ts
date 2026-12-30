import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { adminRolePermissions, adminRoles, adminUserRoles, adminUsers } from '@1minitman/db/schema';
import { inArray, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { billingPort } from '../billing-adapters';
import { createSessionTokens } from '../member-identity';
import { createMemberActions, type MemberActions } from './application/member-actions';
import type { Actor } from './application/member-actions-ports';
import { postgresMemberScope } from './infrastructure/action-scope';
import { noopBillingPort } from './infrastructure/billing-port';
import { postgresMemberActionStore } from './infrastructure/member-actions-store';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-05-API-04 (P-0399) on PostgreSQL: each action with its audit row in one transaction
// (rule 7), rule 8 (content is only cleared), rule 17 (a comp grant ends and leaves no role
// drift), scope per permission (rule 2), and member-identity's real session revocation.

const url = process.env.ADMIN_DATABASE_URL;
/** P-1284: the owner, for the web plan the billing test needs (fixtures and clean-up only). */
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
const PERMISSIONS = ['users.update', 'users.restrict', 'sessions.revoke', 'entitlements.grant'];

describe.skipIf(!url || !ownerUrl)('member actions on PostgreSQL (MOD-05-API-04)', () => {
  let database: Database;
  let owner: postgres.Sql;
  let actions: MemberActions;
  /** P-1284: the same actions with MOD-10's BillingPort, as main.ts wires them. */
  let realActions: MemberActions;
  const admins: string[] = [];
  const roles: string[] = [];
  const members: string[] = [];
  const denied: string[][] = [];
  const signals: string[] = [];
  let globalAdmin = '';
  let ghanaAdmin = '';

  const makeAdmin = async (
    label: string,
    scope: { kind: 'global' } | { kind: 'country'; value: string },
  ) =>
    withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `ma_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'member actions test',
        })
        .returning({ id: adminRoles.id });
      roles.push(role!.id);
      for (const permissionKey of PERMISSIONS) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      const [admin] = await tx
        .insert(adminUsers)
        .values({
          email: `ma.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Member Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      admins.push(admin!.id);
      await tx.insert(adminUserRoles).values({
        adminId: admin!.id,
        roleId: role!.id,
        scopeKind: scope.kind,
        ...(scope.kind === 'country' ? { scopeValue: scope.value } : {}),
      });
      return admin!.id;
    });

  beforeAll(async () => {
    database = createDatabase({ url: url!, surface: 'admin', appEnv: 'local' });
    globalAdmin = await makeAdmin('global', { kind: 'global' });
    ghanaAdmin = await makeAdmin('ghana', { kind: 'country', value: 'GH' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const sessions = createSessionTokens({ database, redis: {} as never, access: {} as never });
    realActions = createMemberActions({
      store: postgresMemberActionStore({ database, sessions }),
      scope: postgresMemberScope(database),
      sessions: { deny: (ids) => (denied.push(ids), Promise.resolve()) },
      signal: {
        changed: () => Promise.resolve(),
        entitlementsChanged: (id) => (signals.push(id), Promise.resolve()),
      },
      billing: billingPort(database, { requestedBy: 'MOD-05' }),
      logger: { warn: () => undefined },
    });
    actions = createMemberActions({
      store: postgresMemberActionStore({ database, sessions }),
      scope: postgresMemberScope(database),
      sessions: { deny: (ids) => (denied.push(ids), Promise.resolve()) },
      signal: {
        changed: () => Promise.resolve(),
        entitlementsChanged: (id) => (signals.push(id), Promise.resolve()),
      },
      billing: noopBillingPort,
      logger: { warn: () => undefined },
    });
  });
  afterAll(async () => {
    // P-1284's web plan, its grants and credits (the owner's rows), before the members.
    await owner`DELETE FROM billing_credits WHERE user_id = ANY(${members}::uuid[])`;
    await owner`DELETE FROM entitlement_grants WHERE user_id = ANY(${members}::uuid[])`;
    await owner`DELETE FROM subscriptions WHERE user_id = ANY(${members}::uuid[])`;
    await owner.end();
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (members.length > 0) {
            // `moderation_actions` is append-only, so a member with one (content clear) stays:
            // synthetic and tagged with this run.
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

  const as = (adminId: string, permissionKey: string): Actor => ({
    actorKind: 'admin',
    adminId,
    permissionKey,
    reason: 'Synthetic test reason',
  });
  let n = 0;
  const newMember = async (firstName = 'Adaeze', withProfile = true) => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`ma.${run}.${n}@example.test`}, ${firstName}, 'Member', 'active', 10)
      RETURNING id::text AS id`);
    const id = row!.id;
    members.push(id);
    if (withProfile) {
      await database.db.execute(sql`
        INSERT INTO profiles (user_id, nickname, nickname_is_default, birth_date, gender,
                              interested_in, intention, bio, job_title, employer, status_note,
                              status_note_expires_at)
        VALUES (${id}::uuid, ${`Syn${n}x`}, false, DATE '1995-01-01', 'woman', 'men', 'long_term',
                'Bio text', 'Engineer', 'Acme', 'Busy', now() + interval '1 day')`);
    }
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(id, 'NG');
    return id;
  };
  const auditOf = async (action: string, targetId: string) => {
    const rows = await database.db.execute<Record<string, unknown>>(sql`
      SELECT admin_id::text AS admin_id, permission_key, reason, target_type, before, after
        FROM admin_audit_log WHERE action = ${action} AND target_id = ${targetId}
       ORDER BY created_at DESC, id DESC`);
    return rows;
  };
  const problemOf = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ProblemError) return error;
      throw error;
    }
    throw new Error('expected a problem');
  };

  test('rectify changes only account fields, audited with names masked', async () => {
    const id = await newMember();
    const done = await actions.rectify(as(globalAdmin, 'users.update'), id, {
      first_name: 'Ada',
      locale: 'fr',
      country: 'NG',
    });
    expect(done.changed).toEqual(['first_name', 'locale']);
    const [user] = await database.db.execute<Record<string, unknown>>(
      sql`SELECT first_name, locale::text AS locale FROM users WHERE id = ${id}::uuid`,
    );
    expect(user).toEqual({ first_name: 'Ada', locale: 'fr' });
    const [row] = await auditOf('member.update', id);
    expect(row).toMatchObject({
      admin_id: globalAdmin,
      permission_key: 'users.update',
      reason: 'Synthetic test reason',
      before: { first_name: '[masked]', locale: 'en' },
      after: { first_name: '[masked]', locale: 'fr' },
    });
  });

  test('nickname reset: first name as nickname, old one held for nickname.hold_days', async () => {
    const id = await newMember('Chiamaka');
    expect((await actions.resetNickname(as(globalAdmin, 'users.update'), id)).changed).toEqual([
      'nickname',
    ]);
    const [profile] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT nickname, nickname_is_default FROM profiles WHERE user_id = ${id}::uuid`);
    expect(profile).toEqual({ nickname: 'Chiamaka', nickname_is_default: true });
    const [held] = await database.db.execute<{ nickname: string; days: number }>(sql`
      SELECT nickname, round(extract(epoch FROM held_until - used_to) / 86400)::int AS days
        FROM nickname_history WHERE user_id = ${id}::uuid`);
    expect(held).toEqual({ nickname: `Syn${n}x`, days: 90 });
    expect(await auditOf('member.nickname.reset', id)).toHaveLength(1);
    const short = await newMember('A');
    expect(
      (await problemOf(actions.resetNickname(as(globalAdmin, 'users.update'), short))).code,
    ).toBe('illegal_state');
    expect(await auditOf('member.nickname.reset', short)).toHaveLength(0);
  });

  test('a first name cut at 20 characters loses the space it ends on', async () => {
    const id = await newMember('Abcdefghijklmnopqrs tuv');
    await actions.resetNickname(as(globalAdmin, 'users.update'), id);
    const [profile] = await database.db.execute<{ nickname: string }>(
      sql`SELECT nickname FROM profiles WHERE user_id = ${id}::uuid`,
    );
    expect(profile!.nickname).toBe('Abcdefghijklmnopqrs');
  });

  test('rule 8: content clear only empties fields, with a remove_content action', async () => {
    const id = await newMember();
    const done = await actions.clearContent(
      as(globalAdmin, 'users.update'),
      id,
      ['bio', 'status_note'],
      'harassment',
    );
    expect(done.changed).toEqual(['bio', 'status_note']);
    const [profile] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT bio, status_note, status_note_expires_at, job_title FROM profiles WHERE user_id = ${id}::uuid`);
    expect(profile).toEqual({
      bio: null,
      status_note: null,
      status_note_expires_at: null,
      job_title: 'Engineer',
    });
    const [action] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT action::text AS action, reason_code, actor_kind::text AS actor, admin_id::text AS admin_id
        FROM moderation_actions WHERE target_user_id = ${id}::uuid`);
    expect(action).toEqual({
      action: 'remove_content',
      reason_code: 'harassment',
      actor: 'admin',
      admin_id: globalAdmin,
    });
    const [row] = await auditOf('member.content.clear', id);
    // The audit keeps which fields changed; their values are personal and masked (rule 7).
    expect(Object.keys(row!.after as object).sort()).toEqual(['bio', 'status_note']);
    const bad = await problemOf(
      actions.clearContent(as(globalAdmin, 'users.update'), id, ['job_title'], 'not_a_reason'),
    );
    expect(bad.code).toBe('validation');
    const [kept] = await database.db.execute<{ job_title: string }>(
      sql`SELECT job_title FROM profiles WHERE user_id = ${id}::uuid`,
    );
    expect(kept!.job_title).toBe('Engineer');
  });

  test('hide sets restricted once; an already hidden profile keeps its reason', async () => {
    const id = await newMember();
    expect((await actions.hideProfile(as(globalAdmin, 'users.restrict'), id)).changed).toEqual([
      'is_hidden',
      'hidden_reason',
    ]);
    const other = await newMember();
    await database.db.execute(
      sql`UPDATE profiles SET is_hidden = true, hidden_reason = 'suspended' WHERE user_id = ${other}::uuid`,
    );
    expect((await actions.hideProfile(as(globalAdmin, 'users.restrict'), other)).changed).toEqual(
      [],
    );
    const rows = await database.db.execute<{ hidden_reason: string }>(sql`
      SELECT hidden_reason FROM profiles WHERE user_id IN (${id}::uuid, ${other}::uuid) ORDER BY user_id = ${id}::uuid DESC`);
    expect(rows.map((row) => row.hidden_reason)).toEqual(['restricted', 'suspended']);
    // One audit row per call, the unchanged one included (its before equals its after).
    expect(await auditOf('member.profile.hide', id)).toHaveLength(1);
    expect(await auditOf('member.profile.hide', other)).toHaveLength(1);
  });

  test('sessions revoke ends every live session with reason admin and denies them after commit', async () => {
    const id = await newMember();
    await database.db.execute(sql`
      INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind)
      VALUES (${id}::uuid, 'password', now() + interval '30 days', 'app'),
             (${id}::uuid, 'google', now() + interval '30 days', 'app')`);
    const done = await actions.revokeSessions(as(globalAdmin, 'sessions.revoke'), id);
    expect(done.revoked).toBe(2);
    const live = await database.db.execute<{ reason: string | null }>(
      sql`SELECT revoke_reason AS reason FROM sessions WHERE user_id = ${id}::uuid`,
    );
    expect(live.map((row) => row.reason)).toEqual(['admin', 'admin']);
    expect(denied.at(-1)).toHaveLength(2);
    const [row] = await auditOf('member.sessions.revoke', id);
    expect(row!.after).toEqual({ live_sessions: 0 });
  });

  test('rule 17: a comp grant ends, recomputes the role and leaves no drift', async () => {
    const id = await newMember();
    // compute_member_role gives a plan to a verified member only.
    await database.db.execute(
      sql`UPDATE users SET is_verified = true, verified_at = now() WHERE id = ${id}::uuid`,
    );
    const endsAt = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const grant = await actions.grant(as(globalAdmin, 'entitlements.grant'), id, 'premium', endsAt);
    const [user] = await database.db.execute<{ plan: string; role: string }>(
      sql`SELECT plan::text AS plan, role::text AS role FROM users WHERE id = ${id}::uuid`,
    );
    expect(user!.plan).toBe('premium');
    expect(grant.role).toBe(user!.role);
    const drift = await database.db.execute(
      sql`SELECT 1 FROM v_role_drift WHERE user_id = ${id}::uuid`,
    );
    expect(drift).toHaveLength(0);
    const [stored] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT source::text AS source, plan_code::text AS plan, ends_at IS NOT NULL AS ends,
             admin_id::text AS admin_id FROM entitlement_grants WHERE id = ${grant.grant_id}::uuid`);
    expect(stored).toEqual({
      source: 'admin_comp',
      plan: 'premium',
      ends: true,
      admin_id: globalAdmin,
    });
    const [history] = await database.db.execute<{ to_plan: string; actor: string }>(sql`
      SELECT to_plan::text AS to_plan, actor_kind::text AS actor FROM role_history WHERE user_id = ${id}::uuid`);
    expect(history).toEqual({ to_plan: 'premium', actor: 'admin' });
    expect(signals).toContain(id);
    expect(await auditOf('member.entitlement.grant', grant.grant_id)).toHaveLength(1);
  });

  test('rule 17 for an unverified member: the grant is kept, the plan waits, no drift', async () => {
    const id = await newMember();
    const endsAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const grant = await actions.grant(as(globalAdmin, 'entitlements.grant'), id, 'gold', endsAt);
    const [user] = await database.db.execute<{ plan: string }>(
      sql`SELECT plan::text AS plan FROM users WHERE id = ${id}::uuid`,
    );
    expect(user!.plan).toBe('free');
    expect(grant.role).toBe('BASIC');
    expect(
      await database.db.execute(sql`SELECT 1 FROM v_role_drift WHERE user_id = ${id}::uuid`),
    ).toHaveLength(0);
  });

  test('a credit is recorded unapplied', async () => {
    const id = await newMember();
    const credit = await actions.credit(as(globalAdmin, 'entitlements.grant'), id, 7, 'goodwill');
    expect(credit.applied).toBe(false);
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT days, reason, applied_at FROM billing_credits WHERE id = ${credit.credit_id}::uuid`);
    expect(row).toEqual({ days: 7, reason: 'goodwill', applied_at: null });
    expect(await auditOf('member.credit.create', credit.credit_id)).toHaveLength(1);
  });

  test('P-1284 (GAP-MOD05-10): with MOD-10’s port a credit to a member with a paid plan is applied as a restriction_credit grant', async () => {
    const id = await newMember();
    const [price] = await owner<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave'
       ORDER BY pr.version DESC LIMIT 1`;
    await owner`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${id}, 'premium', ${price!.id}, 'flutterwave', ${`p1284.${crypto.randomUUID()}`},
              'active', now() - interval '5 days', now() + interval '25 days')`;
    const credit = await realActions.credit(
      as(globalAdmin, 'entitlements.grant'),
      id,
      7,
      'goodwill',
    );
    expect(credit.applied).toBe(true);
    const [row] = await owner<{ applied: boolean }[]>`
      SELECT applied_at IS NOT NULL AS applied FROM billing_credits WHERE id = ${credit.credit_id}::uuid`;
    expect(row!.applied).toBe(true);
    const [grant] = await owner<{ plan: string; days: number }[]>`
      SELECT plan_code::text AS plan,
             round(extract(epoch FROM ends_at - starts_at) / 86400)::int AS days
        FROM entitlement_grants
       WHERE user_id = ${id}::uuid AND source = 'restriction_credit' AND source_id = ${credit.credit_id}::uuid`;
    expect(grant).toEqual({ plan: 'premium', days: 7 });
    // Without a paid plan the credit still waits, as with the no-op.
    const free = await newMember();
    expect(
      (await realActions.credit(as(globalAdmin, 'entitlements.grant'), free, 2, 'goodwill'))
        .applied,
    ).toBe(false);
  });

  test('rule 2: an admin scoped to another country gets not_found and changes nothing', async () => {
    const id = await newMember();
    const problem = await problemOf(actions.hideProfile(as(ghanaAdmin, 'users.restrict'), id));
    expect(problem.code).toBe('not_found');
    const [profile] = await database.db.execute<{ is_hidden: boolean }>(
      sql`SELECT is_hidden FROM profiles WHERE user_id = ${id}::uuid`,
    );
    expect(profile!.is_hidden).toBe(false);
    await database.db.execute(sql`UPDATE users SET country = 'GH' WHERE id = ${id}::uuid`);
    expect((await actions.hideProfile(as(ghanaAdmin, 'users.restrict'), id)).changed).toHaveLength(
      2,
    );
  });

  test('the store itself refuses an erased member, whatever the scope said', async () => {
    const id = await newMember();
    await database.db.execute(sql`UPDATE users SET status = 'deleted' WHERE id = ${id}::uuid`);
    const store = postgresMemberActionStore({
      database,
      sessions: createSessionTokens({ database, redis: {} as never, access: {} as never }),
    });
    expect((await problemOf(store.hideProfile(as(globalAdmin, 'users.restrict'), id))).code).toBe(
      'not_found',
    );
    expect(
      (await problemOf(store.credit(as(globalAdmin, 'entitlements.grant'), id, 1, 'goodwill')))
        .code,
    ).toBe('not_found');
  });

  test('a member with deleted_at set but status not deleted is out of scope: not_found, nothing changes', async () => {
    // P-1043 (TRX-819): the action scope uses the shared memberInScope, which also reads deleted_at.
    const id = await newMember();
    await database.db.execute(sql`UPDATE users SET deleted_at = now() WHERE id = ${id}::uuid`);
    expect(await postgresMemberScope(database).inScope(globalAdmin, 'users.restrict', id)).toBe(
      false,
    );
    expect((await problemOf(actions.hideProfile(as(globalAdmin, 'users.restrict'), id))).code).toBe(
      'not_found',
    );
    const [profile] = await database.db.execute<{ is_hidden: boolean }>(
      sql`SELECT is_hidden FROM profiles WHERE user_id = ${id}::uuid`,
    );
    expect(profile!.is_hidden).toBe(false);
  });

  test('an erased or unknown member is not_found', async () => {
    const id = await newMember();
    await database.db.execute(sql`UPDATE users SET status = 'deleted' WHERE id = ${id}::uuid`);
    expect((await problemOf(actions.hideProfile(as(globalAdmin, 'users.restrict'), id))).code).toBe(
      'not_found',
    );
    const unknown = crypto.randomUUID();
    expect(
      (
        await problemOf(
          actions.credit(as(globalAdmin, 'entitlements.grant'), unknown, 1, 'goodwill'),
        )
      ).code,
    ).toBe('not_found');
  });
});
