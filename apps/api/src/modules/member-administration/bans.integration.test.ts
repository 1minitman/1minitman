import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { insertFaceTemplateFixture, withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { billingPort } from '../billing-adapters';
import { createSessionTokens } from '../member-identity';
import {
  memberDuplicateExecutor,
  registerMemberAdminExecutors,
  type BanExecutorDeps,
} from './infrastructure/ban-executors';
import { postgresMemberActionStore } from './infrastructure/member-actions-store';
import { ProblemError } from '../../platform/errors';

// MOD-05-API-06 (P-0402) on PostgreSQL, through the MOD-01 approval engine: rule 13 (a ban is
// asked, a second admin approves, the stored change runs), rule 14 (unban reverses what that ban
// set), rule 16 (a duplicate is banned or scheduled for deletion; innocent refused in
// production, GAP-MOD05-13) and rule 18 (a banned record takes no other action).

const url = process.env.ADMIN_DATABASE_URL;
/** P-1284: the owner, for the web plan the billing test needs (fixtures and clean-up only). */
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(url && ownerUrl);
const run = crypto.randomUUID().slice(0, 8);
const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
const REASON = 'Synthetic reason for the ban test';

interface Who {
  adminId: string;
  sessionId: string;
}

describe.skipIf(!ready)('ban, unban and duplicates on PostgreSQL (MOD-05-API-06)', () => {
  let database: Database;
  let owner: postgres.Sql;
  let access: AdminAccess;
  let requester: Who;
  let decider: Who;
  /** users.merge and approvals.decide, no users.ban (GAP-MOD05-21). */
  let mergeDecider: Who;
  const admins: string[] = [];
  const roles: string[] = [];
  const members: string[] = [];
  const after: string[] = [];
  let deps: BanExecutorDeps;

  const makeAdmin = async (label: string, roleId: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `ban.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Ban Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminUserRoles).values({ adminId: user!.id, roleId, scopeKind: 'global' });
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
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.40', userAgent: 'ban-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  beforeAll(async () => {
    database = createDatabase({ url: url!, surface: 'admin', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    access = createAdminAccess({ appEnv: 'local', database });
    deps = {
      sessions: createSessionTokens({ database, redis: {} as never, access: {} as never }),
      deny: { deny: (ids) => (after.push(`deny ${ids.length}`), Promise.resolve()) },
      signal: {
        changed: (id, status) => (after.push(`signal ${id} ${status}`), Promise.resolve()),
        entitlementsChanged: () => Promise.resolve(),
      },
      // P-1284: MOD-10's BillingPort, as main.ts wires it, with the cancel recorded too.
      billing: (() => {
        const real = billingPort(database, { requestedBy: 'MOD-05' });
        return {
          ...real,
          cancelWebSubscriptionAtPeriodEnd: async (id: string) => {
            after.push(`cancel ${id}`);
            await real.cancelWebSubscriptionAtPeriodEnd(id);
          },
        };
      })(),
      logger: { warn: () => undefined },
      appEnv: 'local',
    };
    registerMemberAdminExecutors(access.approvalRegistry, deps);
    const roleId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({ key: `ban_${letters}`, name: 'Test ban', description: 'ban test role' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of ['users.read', 'users.ban', 'users.merge', 'approvals.decide']) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      return role!.id;
    });
    roles.push(roleId);
    requester = await makeAdmin('requester', roleId);
    decider = await makeAdmin('decider', roleId);
    const mergeRoleId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({ key: `merge_${letters}`, name: 'Test merge', description: 'merge test role' })
        .returning({ id: adminRoles.id });
      for (const permissionKey of ['users.read', 'users.merge', 'approvals.decide']) {
        await tx.insert(adminRolePermissions).values({ roleId: role!.id, permissionKey });
      }
      return role!.id;
    });
    roles.push(mergeRoleId);
    mergeDecider = await makeAdmin('mergedecider', mergeRoleId);
  });
  afterAll(async () => {
    // P-1284's web plan and its hand-off (the owner's rows), before the members.
    await owner`DELETE FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ANY(${members}::text[])`;
    await owner`DELETE FROM subscriptions WHERE user_id = ANY(${members}::uuid[])`;
    await owner.end();
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          // Cancel what is still pending, then remove members without an append-only
          // moderation action (those stay, synthetic and tagged with this run).
          await tx.execute(sql`
            UPDATE admin_approvals SET status = 'cancelled', decided_at = now()
             WHERE status = 'pending' AND requested_by IN ${admins}`);
          if (members.length > 0) {
            // This run's device bans (their fingerprints are this run's).
            await tx.execute(sql`
              DELETE FROM risk_devices WHERE fingerprint_hash IN
                (SELECT fingerprint_hash FROM devices WHERE user_id IN ${members})`);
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
  });

  let n = 0;
  const newMember = async (status = 'active') => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`ban.${run}.${n}@example.test`}, 'Banmember', 'Synthetic', ${status}::account_status_t, 10, 'NG')
      RETURNING id::text AS id`);
    const id = row!.id;
    members.push(id);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${id}::uuid, ${`Ban${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    await database.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform)
      VALUES (${id}::uuid, sha256(${`device-${run}-${n}`}::bytea), 'ios')`);
    // The sealed template column is never named in API code (TRX-199): the shared fixture writes it.
    await insertFaceTemplateFixture(database.db, {
      userId: id,
      vendor: 'test',
      sealedRef: new Uint8Array([1]),
      fingerprint: new Uint8Array(crypto.getRandomValues(new Uint8Array(32))),
    });
    await database.db.execute(sql`
      INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind)
      VALUES (${id}::uuid, 'password', now() + interval '30 days', 'app')`);
    return id;
  };
  const ask = async (action: string, targetId: string, change: Record<string, unknown>) => {
    const asked = await access.approvals.request(actor(requester), {
      action,
      targetId,
      change,
      reason: REASON,
    });
    if (!asked.ok) throw new Error(`request refused: ${asked.code}`);
    return asked.approvalId;
  };
  const approve = async (approvalId: string) => {
    const done = await access.approvals.approve(actor(decider), approvalId, null);
    if (!done.ok)
      throw new Error(`approval refused: ${done.code} ${JSON.stringify(done.details ?? {})}`);
  };
  const state = async (id: string) => {
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT u.status::text AS status, p.is_hidden, p.hidden_reason,
             (SELECT retained_for_ban FROM face_templates WHERE user_id = u.id) AS retained,
             (SELECT count(*)::int FROM sessions WHERE user_id = u.id AND revoked_at IS NULL) AS live_sessions,
             (SELECT count(*)::int FROM risk_devices r JOIN devices d USING (fingerprint_hash)
               WHERE d.user_id = u.id AND r.banned_at IS NOT NULL) AS banned_devices
        FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = ${id}::uuid`);
    return row!;
  };
  const liveBan = async (id: string) => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM account_restrictions
       WHERE user_id = ${id}::uuid AND kind = 'banned' AND lifted_at IS NULL`);
    return row?.id;
  };

  test('rule 13: a ban waits for a second admin, then runs the stored change', async () => {
    const id = await newMember();
    const approvalId = await ask('member.ban', id, { reason_code: 'harassment' });
    expect(await state(id)).toMatchObject({ status: 'active', live_sessions: 1 });
    // The requester cannot decide their own request.
    expect((await access.approvals.approve(actor(requester), approvalId, null)).ok).toBe(false);
    await approve(approvalId);
    expect(await state(id)).toEqual({
      status: 'banned',
      is_hidden: true,
      hidden_reason: 'banned',
      retained: true,
      live_sessions: 0,
      banned_devices: 1,
    });
    const [ban] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT r.ends_at, r.reason_code, r.member_message_key, m.action::text AS action,
             m.approval_id::text AS approval_id
        FROM account_restrictions r JOIN moderation_actions m ON m.id = r.action_id
       WHERE r.user_id = ${id}::uuid AND r.kind = 'banned'`);
    expect(ban).toEqual({
      ends_at: null,
      reason_code: 'harassment',
      member_message_key: 'sanction.harassment',
      action: 'ban',
      approval_id: approvalId,
    });
    const [device] = await database.db.execute<{ approval: string }>(sql`
      SELECT r.ban_approval_id::text AS approval FROM risk_devices r JOIN devices d USING (fingerprint_hash)
       WHERE d.user_id = ${id}::uuid`);
    expect(device!.approval).toBe(approvalId);
    expect(after).toEqual(
      expect.arrayContaining(['deny 1', `signal ${id} banned`, `cancel ${id}`]),
    );
    const audits = await database.db.execute<{ action: string }>(sql`
      SELECT action FROM admin_audit_log WHERE approval_id = ${approvalId}::uuid ORDER BY id`);
    expect(audits.map((row) => row.action)).toEqual(
      expect.arrayContaining(['member.ban.request', 'member.ban']),
    );
  });

  test('P-1284 (GAP-MOD05-10, rule 13): with MOD-10’s port an approved ban cancels the member’s web plan at its period end through billing.sync', async () => {
    const id = await newMember();
    const [price] = await owner<{ id: string }[]>`
      SELECT pr.id::text AS id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = 'premium_monthly' AND pr.provider = 'flutterwave'
       ORDER BY pr.version DESC LIMIT 1`;
    const [sub] = await owner<{ id: string }[]>`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 status, current_period_start, current_period_end)
      VALUES (${id}, 'premium', ${price!.id}, 'flutterwave', ${`p1284.${crypto.randomUUID()}`},
              'active', now() - interval '5 days', now() + interval '25 days')
      RETURNING id::text AS id`;
    await approve(await ask('member.ban', id, { reason_code: 'harassment' }));
    const handOffs = await owner<{ event: string; source: string; by: string }[]>`
      SELECT event_id AS event, payload ->> 'source' AS source,
             payload -> 'data' ->> 'requested_by' AS by
        FROM webhook_events WHERE payload -> 'data' ->> 'member_id' = ${id}`;
    expect(handOffs.map((h) => ({ ...h }))).toEqual([
      { event: `cancel:${sub!.id}`, source: 'cancel', by: 'MOD-05' },
    ]);
  });

  test('rule 15: an under-18 finding is a ban: the minor reason is accepted and runs as a ban', async () => {
    const id = await newMember();
    const approvalId = await ask('member.ban', id, { reason_code: 'minor' });
    await approve(approvalId);
    const [ban] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT r.ends_at, r.reason_code, r.member_message_key, u.status::text AS status
        FROM account_restrictions r JOIN users u ON u.id = r.user_id
       WHERE r.user_id = ${id}::uuid AND r.kind = 'banned'`);
    expect(ban).toEqual({
      ends_at: null,
      reason_code: 'minor',
      member_message_key: 'sanction.minor',
      status: 'banned',
    });
  });

  test('an account already banned, or an inactive reason, refuses the request', async () => {
    const id = await newMember();
    await approve(await ask('member.ban', id, { reason_code: 'harassment' }));
    const again = await access.approvals.request(actor(requester), {
      action: 'member.ban',
      targetId: id,
      change: { reason_code: 'harassment' },
      reason: REASON,
    });
    expect(again).toMatchObject({ ok: false, code: 'illegal_state' });
    const other = await newMember();
    const bad = await access.approvals.request(actor(requester), {
      action: 'member.ban',
      targetId: other,
      change: { reason_code: 'not_a_reason' },
      reason: REASON,
    });
    expect(bad).toMatchObject({ ok: false, code: 'validation' });
  });

  test('a ban keeps a hide another reason set, and the unban leaves it', async () => {
    const id = await newMember();
    await database.db.execute(sql`
      UPDATE profiles SET is_hidden = true, hidden_reason = 'restricted' WHERE user_id = ${id}::uuid`);
    await approve(await ask('member.ban', id, { reason_code: 'harassment' }));
    expect(await state(id)).toMatchObject({
      status: 'banned',
      is_hidden: true,
      hidden_reason: 'restricted',
    });
    await approve(await ask('member.unban', (await liveBan(id))!, { member_id: id }));
    expect(await state(id)).toMatchObject({
      status: 'active',
      is_hidden: true,
      hidden_reason: 'restricted',
    });
  });

  test('rule 18: a banned record takes no member action but a sign-out', async () => {
    const id = await newMember();
    await approve(await ask('member.ban', id, { reason_code: 'harassment' }));
    const store = postgresMemberActionStore({ database, sessions: deps.sessions });
    const who = {
      actorKind: 'admin' as const,
      adminId: requester.adminId,
      permissionKey: 'users.update',
      reason: REASON,
    };
    // One at a time: each refusal is awaited as it happens.
    for (const attempt of [
      () => store.hideProfile({ ...who, permissionKey: 'users.restrict' }, id),
      () => store.rectify(who, id, { locale: 'fr' }),
      () => store.credit({ ...who, permissionKey: 'entitlements.grant' }, id, 1, 'goodwill'),
    ]) {
      const error = await attempt().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ProblemError);
      expect((error as ProblemError).code).toBe('illegal_state');
    }
    expect(await store.revokeSessions({ ...who, permissionKey: 'sessions.revoke' }, id)).toEqual(
      [],
    );
  });

  test('rule 14: unban lifts the ban and what it set; another ban’s device stays banned', async () => {
    const id = await newMember();
    const other = await newMember();
    // The two members share a second device; the other member's ban holds it first.
    await database.db.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform)
      VALUES (${id}::uuid, sha256(${`shared-${run}`}::bytea), 'android'),
             (${other}::uuid, sha256(${`shared-${run}`}::bytea), 'android')`);
    await approve(await ask('member.ban', other, { reason_code: 'harassment' }));
    await approve(await ask('member.ban', id, { reason_code: 'harassment' }));
    // A suspension lifted while banned would leave its hide; it goes with the unban.
    await database.db.execute(
      sql`UPDATE profiles SET hidden_reason = 'suspended' WHERE user_id = ${id}::uuid`,
    );
    const ban = await liveBan(id);
    await approve(await ask('member.unban', ban!, { member_id: id }));
    expect(await state(id)).toEqual({
      status: 'active',
      is_hidden: false,
      hidden_reason: null,
      retained: false,
      live_sessions: 0,
      banned_devices: 1,
    });
    const [shared] = await database.db.execute<{ banned: boolean }>(sql`
      SELECT banned_at IS NOT NULL AS banned FROM risk_devices WHERE fingerprint_hash = sha256(${`shared-${run}`}::bytea)`);
    expect(shared!.banned).toBe(true);
    const [lift] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT lifted_by::text AS by, (SELECT action::text FROM moderation_actions WHERE reverses_action_id = r.action_id) AS reversed
        FROM account_restrictions r WHERE r.id = ${ban!}::uuid`);
    expect(lift).toEqual({ by: requester.adminId, reversed: 'unban' });
    const again = await access.approvals.request(actor(requester), {
      action: 'member.unban',
      targetId: ban!,
      change: { member_id: id },
      reason: REASON,
    });
    expect(again).toMatchObject({ ok: false, code: 'illegal_state' });
  });

  test('an unban naming another member than the ban’s own is not_found, and the ban stays', async () => {
    const a = await newMember();
    const b = await newMember();
    await approve(await ask('member.ban', b, { reason_code: 'harassment' }));
    const refused = await access.approvals.request(actor(requester), {
      action: 'member.unban',
      targetId: (await liveBan(b))!,
      change: { member_id: a },
      reason: REASON,
    });
    expect(refused).toMatchObject({ ok: false, code: 'not_found' });
    expect((await state(b)).status).toBe('banned');
    expect(await liveBan(b)).toBeDefined();
  });

  test('a duplicate whose kept account is unknown or erased is not_found', async () => {
    const close = await newMember();
    const erased = await newMember();
    await database.db.execute(sql`UPDATE users SET status = 'deleted' WHERE id = ${erased}::uuid`);
    for (const keep of [crypto.randomUUID(), erased]) {
      const refused = await access.approvals.request(actor(requester), {
        action: 'member.duplicate.resolve',
        targetId: close,
        change: { keep_id: keep, outcome: 'ban_evasion', reason_code: 'harassment' },
        reason: REASON,
      });
      expect(refused).toMatchObject({ ok: false, code: 'not_found' });
    }
    expect((await state(close)).status).toBe('active');
  });

  test('unban of a member also suspended leaves the account suspended and hidden', async () => {
    const id = await newMember();
    await approve(await ask('member.ban', id, { reason_code: 'harassment' }));
    await database.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, ends_at)
      VALUES (${id}::uuid, 'suspended', 'moderator', 'harassment', now() + interval '7 days')`);
    await approve(await ask('member.unban', (await liveBan(id))!, { member_id: id }));
    expect(await state(id)).toMatchObject({ status: 'suspended', is_hidden: true });
  });

  test('rule 16: a ban-evasion duplicate is banned; an innocent one is scheduled for deletion', async () => {
    const keep = await newMember();
    const evading = await newMember();
    await approve(
      await ask('member.duplicate.resolve', evading, {
        keep_id: keep,
        outcome: 'ban_evasion',
        reason_code: 'harassment',
      }),
    );
    expect((await state(evading)).status).toBe('banned');
    expect((await state(keep)).status).toBe('active');
    const innocent = await newMember();
    const approvalId = await ask('member.duplicate.resolve', innocent, {
      keep_id: keep,
      outcome: 'innocent',
    });
    await approve(approvalId);
    expect(await state(innocent)).toMatchObject({
      status: 'deletion_pending',
      is_hidden: true,
      hidden_reason: 'deletion_pending',
    });
    const [deletion] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT reasons, source, requested_by_admin::text AS admin, approval_id::text AS approval,
             round(extract(epoch FROM scheduled_for - requested_at) / 86400)::int AS days
        FROM account_deletions WHERE user_id = ${innocent}::uuid`);
    expect(deletion).toEqual({
      reasons: ['duplicate'],
      source: 'admin_duplicate',
      admin: requester.adminId,
      approval: approvalId,
      days: 14,
    });
    const [user] = await database.db.execute<{ same: boolean }>(sql`
      SELECT u.deletion_scheduled_for = d.scheduled_for AS same
        FROM users u JOIN account_deletions d ON d.user_id = u.id WHERE u.id = ${innocent}::uuid`);
    expect(user!.same).toBe(true);
    const same = await access.approvals.request(actor(requester), {
      action: 'member.duplicate.resolve',
      targetId: innocent,
      change: { keep_id: innocent, outcome: 'innocent' },
      reason: REASON,
    });
    expect(same).toMatchObject({ ok: false, code: 'validation' });
  });

  test('GAP-MOD16-62: a scheduled deletion keeps the fingerprint while the ban lasts and loses it with the unban; no ban on a scheduled deletion; no innocent close of a banned account', async () => {
    const keepOf = async (id: string) => {
      const [row] = await database.db.execute<{ keep: boolean }>(sql`
        SELECT keep_face_fingerprint AS keep FROM account_deletions
         WHERE user_id = ${id}::uuid AND status = 'scheduled'`);
      return row?.keep;
    };
    /** A deletion scheduled as the privacy request writes it for a banned member. */
    const scheduled = (id: string) =>
      database.db.execute(sql`
        INSERT INTO account_deletions (user_id, reauth_method, status, requested_at, scheduled_for,
                                       source, previous_status, keep_face_fingerprint)
        VALUES (${id}::uuid, NULL, 'scheduled', now(), now() + interval '14 days',
                'privacy_request', 'banned', true)`);
    // The last ban lifted: the scheduled deletion no longer keeps the fingerprint.
    const one = await newMember();
    await approve(await ask('member.ban', one, { reason_code: 'harassment' }));
    await scheduled(one);
    await approve(await ask('member.unban', (await liveBan(one))!, { member_id: one }));
    expect(await keepOf(one)).toBe(false);
    // A ban, or a ban-evasion close, of an account whose deletion is scheduled: 409, never a 500.
    const pending = await newMember();
    await database.db.execute(sql`
      UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = now() + interval '14 days'
       WHERE id = ${pending}::uuid`);
    const keep = await newMember();
    for (const [action, change] of [
      ['member.ban', { reason_code: 'harassment' }],
      [
        'member.duplicate.resolve',
        { keep_id: keep, outcome: 'ban_evasion', reason_code: 'harassment' },
      ],
    ] as const) {
      const refused = await access.approvals.request(actor(requester), {
        action,
        targetId: pending,
        change,
        reason: REASON,
      });
      expect(refused).toMatchObject({ ok: false, code: 'illegal_state' });
    }
    // An innocent close of a banned account: 409; of an active one, nothing kept.
    const bannedDup = await newMember();
    await approve(await ask('member.ban', bannedDup, { reason_code: 'harassment' }));
    const innocentBanned = await access.approvals.request(actor(requester), {
      action: 'member.duplicate.resolve',
      targetId: bannedDup,
      change: { keep_id: keep, outcome: 'innocent' },
      reason: REASON,
    });
    expect(innocentBanned).toMatchObject({ ok: false, code: 'illegal_state' });
    const innocent = await newMember();
    await approve(
      await ask('member.duplicate.resolve', innocent, { keep_id: keep, outcome: 'innocent' }),
    );
    expect(await keepOf(innocent)).toBe(false);
  });

  test('GAP-MOD05-21: a ban-evasion close is approved only by a holder of users.ban, as a ban is', async () => {
    const keep = await newMember();
    // The rule mirrored: member.ban's approver needs users.ban (rule 33); without it, 403.
    const banned = await newMember();
    const banAsk = await ask('member.ban', banned, { reason_code: 'harassment' });
    const banRefusal = await access.approvals.approve(actor(mergeDecider), banAsk, null);
    expect(banRefusal).toMatchObject({
      ok: false,
      code: 'permission',
      details: { permission: 'users.ban' },
    });
    // The same refusal for a ban-evasion close; nothing changes, and a ban holder approves it.
    const evading = await newMember();
    const evasion = await ask('member.duplicate.resolve', evading, {
      keep_id: keep,
      outcome: 'ban_evasion',
      reason_code: 'harassment',
    });
    const refusal = await access.approvals.approve(actor(mergeDecider), evasion, null);
    expect(refusal).toEqual(banRefusal);
    expect((await state(evading)).status).toBe('active');
    expect(await liveBan(evading)).toBeUndefined();
    await approve(evasion);
    expect((await state(evading)).status).toBe('banned');
    // Naming such an approver is refused at the request, as for a ban.
    const named = await access.approvals.request(actor(requester), {
      action: 'member.duplicate.resolve',
      targetId: await newMember(),
      change: { keep_id: keep, outcome: 'ban_evasion', reason_code: 'harassment' },
      reason: REASON,
      approverId: mergeDecider.adminId,
    });
    const namedBan = await access.approvals.request(actor(requester), {
      action: 'member.ban',
      targetId: await newMember(),
      change: { reason_code: 'harassment' },
      reason: REASON,
      approverId: mergeDecider.adminId,
    });
    expect(named.ok).toBe(false);
    expect(named).toEqual(namedBan);
    // An innocent close needs users.merge only: the same admin approves it.
    const innocent = await newMember();
    const innocentAsk = await ask('member.duplicate.resolve', innocent, {
      keep_id: keep,
      outcome: 'innocent',
    });
    const done = await access.approvals.approve(actor(mergeDecider), innocentAsk, null);
    expect(done.ok).toBe(true);
    expect((await state(innocent)).status).toBe('deletion_pending');
  });

  test('GAP-MOD05-13: in production an innocent duplicate is refused; a ban-evasion one is not', async () => {
    const keep = await newMember();
    const close = await newMember();
    const production = memberDuplicateExecutor({ ...deps, appEnv: 'production' });
    const refusal = await withAdminTx(database, (tx) =>
      production.check!(tx, close, { keep_id: keep, outcome: 'innocent' }),
    );
    expect(refusal?.code).toBe('illegal_state');
    const allowed = await withAdminTx(database, (tx) =>
      production.check!(tx, close, {
        keep_id: keep,
        outcome: 'ban_evasion',
        reason_code: 'harassment',
      }),
    );
    expect(allowed).toBeNull();
  });
});
