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
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { adminScopes, createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { postgresSafetyRisk, registerRiskExecutors } from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-09-API-09b on PostgreSQL (P-0499; [ADM A17]; TRX-289): the risk views, the related-account
// review and device ban and unban through the approval engine. Members are this run's own, in
// QR and QS, reserved test codes no other file uses (P-0952: members are placed through the
// location write, which needs a countries row; safety-cases uses QQ), and every figure is read with
// a QR filter or a QR-scoped admin, so other suites' rows never count. Devices and IP addresses
// carry this run's own hashes and documentation addresses.

const url = process.env.ADMIN_DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

type Who = { adminId: string; sessionId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url || !ownerUrl)('A17 risk on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: string[] = [];
  const hashes: string[] = [];
  const ips: string[] = [];
  let global: Who;
  let decider: Who;
  let southGeorgia: Who;
  let elsewhere: Who;
  let minorOutlying: Who;
  let n = 0;
  // P-1007: the Blocks view's list length, set by the test that reads it.
  let topMembers = 100;
  const VIEWS = ['cases.read', 'cases.claim', 'network.read', 'users.read', 'users.ban'];

  const makeAdmin = async (
    label: string,
    permissions: string[],
    scope: { kind: string; value?: string },
  ): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_risk_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A17 risk test role',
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
          fullName: 'Synthetic Analyst',
          displayName: `Risk ${label}`,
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
    // `users.ban` needs a fresh step-up (re-auth).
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

  const member = async (country: string) => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name)
      VALUES (${`risk.${run}.${n}@example.test`}, 'Synthetic')
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${row!.id}::uuid, ${`Risk${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term')`);
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(row!.id, country);
    members.push(row!.id);
    return row!.id;
  };

  /** A one-to-one conversation of the pair (`user_a < user_b`). */
  const conversation = async (x: string, y: string, kind = 'direct_spec') => {
    const [a, b] = x < y ? [x, y] : [y, x];
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES (${kind}::conversation_kind_t, ${a}::uuid, ${b}::uuid, 'request')
      RETURNING id::text AS id`);
    return row!.id;
  };

  const hashOf = (i: number) => {
    const hex = `${letters}${i.toString(16).padStart(4, '0')}`.replace(/[^0-9a-f]/g, 'e');
    return hex.padEnd(64, 'c').slice(0, 64);
  };

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'safety-risk-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
    access = createAdminAccess({ appEnv: 'local', database });
    registerRiskExecutors(access.approvalRegistry);
    global = await makeAdmin('global', VIEWS, { kind: 'global' });
    decider = await makeAdmin('decider', ['approvals.decide', 'users.read', 'users.ban'], {
      kind: 'global',
    });
    southGeorgia = await makeAdmin('gs', [...VIEWS, 'approvals.decide'], {
      kind: 'country',
      value: 'QR',
    });
    elsewhere = await makeAdmin('io', VIEWS, { kind: 'country', value: 'QT' });
    minorOutlying = await makeAdmin('um', VIEWS, { kind: 'country', value: 'QS' });
    const base = testAppDeps();
    const config = {
      getOr: (key: string, fallback: unknown) =>
        Promise.resolve(key === 'gold.new_account_abroad_ds_7d' ? 3 : fallback),
    } as never;
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        safetyRisk: {
          risk: postgresSafetyRisk({ database, config, topMembers: () => topMembers }),
          scopesOf: (adminId: string, permission: string) =>
            adminScopes(database, adminId, permission),
        },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const ids = sql`${`{${members.join(',')}}`}::uuid[]`;
          // A group-member request needs its group (CHECK), and a group's owner cannot be deleted
          // before the group (ON DELETE RESTRICT): requests, then groups, then members.
          await tx.execute(sql`DELETE FROM dm_requests WHERE sender_id = ANY(${ids})`);
          await tx.execute(sql`DELETE FROM groups WHERE owner_id = ANY(${ids})`);
          await tx.execute(sql`DELETE FROM users WHERE id = ANY(${ids})`);
          if (hashes.length > 0) {
            await tx.execute(sql`
              DELETE FROM risk_devices
               WHERE encode(fingerprint_hash, 'hex') = ANY(${`{${hashes.join(',')}}`}::text[])`);
          }
          if (ips.length > 0) {
            await tx.execute(sql`
              DELETE FROM risk_ips WHERE ip = ANY(${`{${ips.join(',')}}`}::inet[])`);
          }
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
    await owner.end();
    await database.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'checked against the risk rules';
  const auditOf = async (targetId: string) =>
    database.db.execute<{ action: string; reason: string | null; approval_id: string | null }>(sql`
      SELECT action, reason, approval_id::text AS approval_id FROM admin_audit_log
       WHERE target_id = ${targetId} ORDER BY id`);

  test('cross-border: counts by day and country, money reports by member, no text, no new-Gold list', async () => {
    const a = await member('QR');
    const b = await member('QS');
    const c = await member('QR');
    const dm = await conversation(a, b);
    await database.db.execute(sql`
      INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status,
                               is_cross_border)
      VALUES (${dm}::uuid, ${a}::uuid, ${b}::uuid, 'direct_spec', 'secret note text', 'filtered', true)`);
    // Not cross-border, and not filtered: neither counts.
    const local = await conversation(a, c);
    await database.db.execute(sql`
      INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status,
                               is_cross_border)
      VALUES (${local}::uuid, ${a}::uuid, ${c}::uuid, 'direct_spec', 'hello there', 'filtered', false)`);
    await database.db.execute(sql`
      INSERT INTO safety_escalations (user_id, kind) VALUES
        (${a}::uuid, 'money_scam_pattern'), (${a}::uuid, 'need_help')`);
    await database.db.execute(sql`
      INSERT INTO trust_signals (user_id, signal, weight) VALUES
        (${a}::uuid, 'money_report', 1), (${a}::uuid, 'money_report', 1),
        (${c}::uuid, 'money_report', 1), (${c}::uuid, 'scam_report', 1)`);
    await database.db.execute(sql`
      INSERT INTO messages (conversation_id, sender_id, kind, body, safety_verdict) VALUES
        (${dm}::uuid, ${a}::uuid, 'text', 'send money secret body', 'warned'),
        (${dm}::uuid, ${a}::uuid, 'text', 'again secret body', 'warned'),
        (${dm}::uuid, ${b}::uuid, 'text', 'fine', 'clean')`);
    const today = new Date().toISOString().slice(0, 10);

    const res = await call(global, 'GET', '/risk/cross-border?days=7&country=QR');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      new_gold_abroad_limit: 3,
      new_gold_abroad: [],
      filtered_dm_requests_by_day: [{ day: today, count: 1 }],
      money_scam_escalations_by_day: [{ day: today, count: 1 }],
      money_report_members: [
        {
          member: { user_id: a, nickname: expect.any(String), country: 'QR', erased: false },
          count: 2,
        },
        {
          member: { user_id: c, nickname: expect.any(String), country: 'QR', erased: false },
          count: 1,
        },
      ],
      warned_messages: [{ day: today, sender_country: 'QR', receiver_country: 'QS', count: 2 }],
    });
    const text = JSON.stringify(body);
    for (const secret of ['secret', 'note text', 'hello there']) expect(text).not.toContain(secret);

    // A QR admin counts the same rows without asking; an admin of another country counts none.
    const mine = await json(await call(southGeorgia, 'GET', '/risk/cross-border?days=7'));
    expect(mine.filtered_dm_requests_by_day).toEqual([{ day: today, count: 1 }]);
    // Either side counts: a QS admin counts the QR-to-QS request and the warned messages, where
    // only the receiver (the second side) is theirs; none of the QR-only rows.
    const receiver = await json(await call(minorOutlying, 'GET', '/risk/cross-border?days=7'));
    expect(receiver.filtered_dm_requests_by_day).toEqual([{ day: today, count: 1 }]);
    expect(receiver.warned_messages).toEqual([
      { day: today, sender_country: 'QR', receiver_country: 'QS', count: 2 },
    ]);
    expect(receiver.money_scam_escalations_by_day).toEqual([]);
    expect(receiver.money_report_members).toEqual([]);
    const none = await json(await call(elsewhere, 'GET', '/risk/cross-border?days=7&country=QR'));
    expect(none).toMatchObject({
      filtered_dm_requests_by_day: [],
      money_scam_escalations_by_day: [],
      money_report_members: [],
      warned_messages: [],
    });
  });

  test('new Gold abroad: accounts under 7 days old on Gold, their cross-border Direct Specs counted', async () => {
    /** A member created `days` ago on `plan`, with its first 7 days' Direct Specs. */
    const aged = async (country: string, days: number, plan: 'gold' | 'free') => {
      const id = await member(country);
      // Role, plan and verification are written as the owner, never through an app login (rule of
      // #495, migration 0115); this moves to `setMemberRoleForTest` from `@1minitman/db/test-support`
      // at the merge-up that brings it. A SUPER (Gold) member is verified (schema CHECK).
      const gold = plan === 'gold';
      await owner`
        UPDATE users
           SET plan = ${plan}::plan_t, role = ${gold ? 'SUPER' : 'BASIC'}::member_role_t,
               is_verified = ${gold}, verified_at = ${gold ? new Date() : null},
               status = 'active', onboarding_step = 10,
               created_at = now() - make_interval(days => ${days})
         WHERE id = ${id}::uuid`;
      return id;
    };
    const ds = async (from: string, to: string, crossBorder: boolean, sentDaysAgo = 0) => {
      const conv = await conversation(from, to);
      await database.db.execute(sql`
        INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status,
                                 is_cross_border, created_at, expires_at)
        VALUES (${conv}::uuid, ${from}::uuid, ${to}::uuid, 'direct_spec', 'private note words',
                'pending', ${crossBorder}, now() - make_interval(days => ${sentDaysAgo}),
                now() + interval '14 days')`);
    };
    const fresh = await aged('QR', 3, 'gold');
    await ds(fresh, await member('QS'), true);
    await ds(fresh, await member('QS'), true, 1);
    await ds(fresh, await member('QR'), false); // domestic: not counted
    // A cross-border group-member request (not a Direct Spec): not counted.
    const [group] = await owner<{ id: string }[]>`
      INSERT INTO groups (owner_id, name, guidelines_accepted_at)
      VALUES (${fresh}::uuid, ${`Risk group ${letters}`}, now()) RETURNING id::text AS id`;
    const groupPeer = await member('QS');
    const groupConversation = await conversation(fresh, groupPeer, 'group_dm');
    await database.db.execute(sql`
      INSERT INTO dm_requests (conversation_id, sender_id, recipient_id, kind, note, status,
                               is_cross_border, group_id)
      VALUES (${groupConversation}::uuid, ${fresh}::uuid, ${groupPeer}::uuid, 'group_member',
              'private note words', 'pending', true, ${group!.id}::uuid)`);
    // Eight days old on Gold, its Direct Spec sent in its first week: too old to count.
    const old = await aged('QR', 8, 'gold');
    await ds(old, await member('QS'), true, 7);
    // New, but not on Gold.
    const plain = await aged('QR', 2, 'free');
    await ds(plain, await member('QS'), true);

    const view = await json(await call(global, 'GET', '/risk/cross-border?days=7&country=QR'));
    expect(view.new_gold_abroad_limit).toBe(3);
    expect(view.new_gold_abroad).toEqual([
      {
        member: { user_id: fresh, nickname: expect.any(String), country: 'QR', erased: false },
        count: 2,
      },
    ]);
    expect(JSON.stringify(view)).not.toContain('private note');

    // Either side counts: a QS admin sees the QR sender, by id only; another country sees none.
    const receiver = await json(await call(minorOutlying, 'GET', '/risk/cross-border?days=7'));
    expect(receiver.new_gold_abroad).toEqual([
      { member: { user_id: fresh, nickname: null, country: null, erased: false }, count: 2 },
    ]);
    const none = await json(await call(elsewhere, 'GET', '/risk/cross-border?days=7'));
    expect(none.new_gold_abroad).toEqual([]);
  });

  test('related accounts: either way, highest confidence first; out of scope or unknown is 404', async () => {
    const a = await member('QR');
    const b = await member('QS');
    const c = await member('QR');
    const pair = (x: string, y: string) => (x < y ? [x, y] : [y, x]);
    const [ab1, ab2] = pair(a, b);
    const [ac1, ac2] = pair(a, c);
    await database.db.execute(sql`
      INSERT INTO identity_links (user_id, linked_user_id, link_type, confidence) VALUES
        (${ab1}::uuid, ${ab2}::uuid, 'device', 0.6),
        (${ac1}::uuid, ${ac2}::uuid, 'phone', 0.9)`);
    await database.db.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${c}::uuid`);

    const res = await call(southGeorgia, 'GET', `/risk/identity-links?user_id=${a}`);
    expect(res.status).toBe(200);
    const page = await json(res);
    const items = page.items as Json[];
    expect(items.map((item) => [(item.linked as Json).user_id, item.confidence])).toEqual([
      [c, 0.9],
      [b, 0.6],
    ]);
    expect(items[0]).toMatchObject({
      member: { user_id: a, country: 'QR' },
      linked_banned: true,
      link_type: 'phone',
      review_status: 'unreviewed',
      reviewed_by: null,
    });
    expect(items[1]!.linked_banned).toBe(false);
    expect(page.has_more).toBe(false);
    // A side outside the admin's countries shows its id only, with type and confidence.
    expect(items[1]).toMatchObject({
      linked: { user_id: b, nickname: null, country: null, erased: false },
      link_type: 'device',
      confidence: 0.6,
    });
    // ... and that id leads nowhere: it is out of scope for this admin.
    expect((await call(southGeorgia, 'GET', `/risk/identity-links?user_id=${b}`)).status).toBe(404);
    // A global admin sees both sides in full.
    const full = (await json(await call(global, 'GET', `/risk/identity-links?user_id=${a}`)))
      .items as Json[];
    expect(full.find((item) => (item.linked as Json).user_id === b)).toMatchObject({
      linked: { user_id: b, nickname: expect.any(String), country: 'QS', erased: false },
    });
    expect(full.find((item) => (item.linked as Json).user_id === c)).toMatchObject({
      linked: { user_id: c, nickname: expect.any(String), country: 'QR' },
      linked_banned: true,
    });

    expect((await call(elsewhere, 'GET', `/risk/identity-links?user_id=${a}`)).status).toBe(404);
    expect(
      (await call(global, 'GET', `/risk/identity-links?user_id=${crypto.randomUUID()}`)).status,
    ).toBe(404);
  });

  test('a related-account review under If-Match: audited; stale 412, missing 428, out of scope 404', async () => {
    const a = await member('QR');
    const b = await member('QR');
    const [x, y] = a < b ? [a, b] : [b, a];
    const [link] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO identity_links (user_id, linked_user_id, link_type, confidence)
      VALUES (${x}::uuid, ${y}::uuid, 'face', 0.8) RETURNING id::text AS id`);
    const path = `/risk/identity-links/${link!.id}`;
    const review = { review_status: 'confirmed', reason };

    expect((await call(global, 'PATCH', path, review)).status).toBe(428);
    expect(
      (await call(global, 'PATCH', path, review, { 'if-match': '"2000-01-01T00:00:00.000000Z"' }))
        .status,
    ).toBe(412);
    expect(
      (await call(elsewhere, 'PATCH', path, review, { 'if-match': '"unreviewed"' })).status,
    ).toBe(404);

    const res = await call(southGeorgia, 'PATCH', path, review, { 'if-match': '"unreviewed"' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({
      id: link!.id,
      review_status: 'confirmed',
      reviewed_by: { admin_id: southGeorgia.adminId, display_name: 'Risk gs' },
    });
    expect(res.headers.get('etag')).toBe(`"${body.reviewed_at as string}"`);
    expect((await auditOf(link!.id)).map((row) => [row.action, row.reason])).toEqual([
      ['risk.identity_link.review', reason],
    ]);

    // The old version no longer matches; the new one does.
    expect((await call(global, 'PATCH', path, review, { 'if-match': '"unreviewed"' })).status).toBe(
      412,
    );
    const again = await call(
      global,
      'PATCH',
      path,
      { review_status: 'not_duplicate', reason },
      { 'if-match': `"${body.reviewed_at as string}"` },
    );
    expect(again.status).toBe(200);
    expect((await json(again)).review_status).toBe('not_duplicate');
    expect(
      (
        await call(global, 'PATCH', `/risk/identity-links/${crypto.randomUUID()}`, review, {
          'if-match': '"unreviewed"',
        })
      ).status,
    ).toBe(404);
  });

  test('a review by a country-scoped admin masks the side outside their countries in its answer', async () => {
    const inside = await member('QR');
    const outside = await member('QS');
    const [x, y] = inside < outside ? [inside, outside] : [outside, inside];
    const [link] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO identity_links (user_id, linked_user_id, link_type, confidence)
      VALUES (${x}::uuid, ${y}::uuid, 'payment', 0.7) RETURNING id::text AS id`);
    await database.db.execute(sql`UPDATE users SET status = 'banned' WHERE id = ${outside}::uuid`);

    const res = await call(
      southGeorgia,
      'PATCH',
      `/risk/identity-links/${link!.id}`,
      { review_status: 'confirmed', reason },
      { 'if-match': '"unreviewed"' },
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    const sides = [body.member as Json, body.linked as Json];
    expect(sides.find((side) => side.user_id === outside)).toEqual({
      user_id: outside,
      nickname: null,
      country: null,
      erased: false,
    });
    expect(sides.find((side) => side.user_id === inside)).toMatchObject({
      user_id: inside,
      nickname: expect.any(String),
      country: 'QR',
    });
    // The out-of-scope side is never flagged banned to this admin, whichever side it is.
    expect(body.linked_banned).toBe(false);
    expect(body).toMatchObject({
      link_type: 'payment',
      confidence: 0.7,
      review_status: 'confirmed',
    });
  });

  test('blocks: counts by day and surface, the unblock rate and blocked_by_many; never a pair', async () => {
    const a = await member('QR');
    const b = await member('QS');
    const c = await member('QR');
    await database.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES
        (${a}::uuid, ${b}::uuid, 'chat_actions'), (${c}::uuid, ${b}::uuid, 'spec_profile')`);
    await database.db.execute(sql`
      UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list'
       WHERE blocker_id = ${c}::uuid AND blocked_id = ${b}::uuid`);
    await database.db.execute(sql`
      INSERT INTO trust_signals (user_id, signal, weight) VALUES
        (${a}::uuid, 'blocked_by_many', 1), (${b}::uuid, 'blocked_by_many', 1)`);
    const today = new Date().toISOString().slice(0, 10);

    const res = await call(southGeorgia, 'GET', '/risk/blocks?days=1');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      by_day: [{ day: today, count: 2 }],
      by_surface: [
        { surface: 'chat_actions', count: 1 },
        { surface: 'spec_profile', count: 1 },
      ],
      blocked_by_many: [
        {
          member: { user_id: a, nickname: expect.any(String), country: 'QR', erased: false },
          count: 1,
        },
      ],
      unblock_rate: 0.5,
    });
    // Who blocked whom is never listed, and a member outside the admin's countries (b, QS) is
    // not named at all to a QR admin, though b too is blocked by many.
    expect(JSON.stringify(body)).not.toContain(b);
    // A global admin sees that member in full.
    const umView = await json(await call(global, 'GET', '/risk/blocks?days=1&country=QS'));
    expect(umView.blocked_by_many).toEqual([
      {
        member: { user_id: b, nickname: expect.any(String), country: 'QS', erased: false },
        count: 1,
      },
    ]);
    const none = await json(await call(elsewhere, 'GET', '/risk/blocks?days=1'));
    expect(none).toEqual({ by_day: [], by_surface: [], blocked_by_many: [], unblock_rate: 0 });
  });

  test('blocked_by_many lists risk.top_members members, the most blocked first, read per request (P-1007)', async () => {
    const most = await member('QR');
    const next = await member('QR');
    await database.db.execute(sql`
      INSERT INTO trust_signals (user_id, signal, weight) VALUES
        (${most}::uuid, 'blocked_by_many', 1), (${most}::uuid, 'blocked_by_many', 1),
        (${most}::uuid, 'blocked_by_many', 1), (${next}::uuid, 'blocked_by_many', 1),
        (${next}::uuid, 'blocked_by_many', 1)`);
    const listed = async () =>
      (
        (await json(await call(global, 'GET', '/risk/blocks?days=1&country=QR')))
          .blocked_by_many as { member: { user_id: string } }[]
      ).map((row) => row.member.user_id);
    try {
      topMembers = 1;
      expect(await listed()).toEqual([most]);
      topMembers = 2;
      expect(await listed()).toEqual([most, next]);
    } finally {
      topMembers = 100;
    }
  });

  test('devices and IP addresses: global network.read only, pages by score with a working cursor', async () => {
    const rows = Array.from({ length: 26 }, (_, i) => ({
      hash: hashOf(i),
      score: (0.9999 - i / 10_000).toFixed(4),
    }));
    hashes.push(...rows.map((row) => row.hash));
    for (const row of rows) {
      await database.db.execute(sql`
        INSERT INTO risk_devices (fingerprint_hash, risk_score, linked_users, risk_reasons)
        VALUES (decode(${row.hash}, 'hex'), ${row.score}::numeric, 3, ${'{farm}'}::text[])`);
    }
    // Rows of other runs can sit above ours; page until ours are seen, and check the order.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i += 1) {
      const res = await call(
        global,
        'GET',
        `/risk/devices?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(res.status).toBe(200);
      const page = await json(res);
      for (const item of page.items as Json[]) seen.push(item.fingerprint_hash as string);
      cursor = page.next_cursor as string | null;
      if (!cursor) break;
    }
    const ours = seen.filter((hash) => hashes.includes(hash));
    expect(ours).toEqual(rows.map((row) => row.hash));
    expect(new Set(seen).size).toBe(seen.length);

    const one = await json(await call(global, 'GET', '/risk/devices?banned=false&limit=100'));
    expect((one.items as Json[]).find((item) => item.fingerprint_hash === rows[0]!.hash)).toEqual({
      fingerprint_hash: rows[0]!.hash,
      risk_score: 0.9999,
      risk_reasons: ['farm'],
      linked_users: 3,
      banned_at: null,
      ban_reason: null,
      banned_by: null,
      pending_approval_id: null,
      first_seen_at: expect.any(String),
      last_seen_at: expect.any(String),
    });
    expect(
      (await call(global, 'GET', '/risk/devices?limit=25&cursor=bm90IGEgY3Vyc29y')).status,
    ).toBe(422);
    expect((await call(global, 'GET', '/risk/devices?sort=last_seen_at:desc')).status).toBe(200);

    const addresses = ['192.0.2.77', '2001:db8::7'];
    ips.push(...addresses);
    await database.db.execute(sql`
      INSERT INTO risk_ips (ip, asn, as_org, country, is_vpn, is_hosting, risk_score) VALUES
        (${addresses[0]!}::inet, 64500, 'Example Net', 'QR', true, false, 0.99),
        (${addresses[1]!}::inet, 64501, null, null, false, true, 0.98)`);
    const vpn = await json(await call(global, 'GET', '/risk/ips?is_vpn=true&limit=100'));
    expect((vpn.items as Json[]).find((item) => item.ip === addresses[0])).toMatchObject({
      asn: 64500,
      as_org: 'Example Net',
      country: 'QR',
      is_vpn: true,
      is_hosting: false,
      risk_score: 0.99,
    });
    expect((vpn.items as Json[]).some((item) => item.ip === addresses[1])).toBe(false);
    const hosting = await json(await call(global, 'GET', '/risk/ips?is_hosting=true&limit=100'));
    expect((hosting.items as Json[]).some((item) => item.ip === addresses[1])).toBe(true);
    const byTime = await call(global, 'GET', '/risk/ips?sort=updated_at:desc&limit=25');
    expect(byTime.status).toBe(200);

    // network.read counts only in global scope: a country admin is refused.
    for (const path of ['/risk/devices', '/risk/ips']) {
      const refused = await call(southGeorgia, 'GET', path);
      expect(refused.status).toBe(403);
      expect((await json(refused)).reason).toBe('permission');
    }
  });

  test('device ban and unban: 202 approval requests, executed on a second global admin’s approval', async () => {
    const hash = hashOf(900);
    hashes.push(hash);
    await database.db.execute(sql`
      INSERT INTO risk_devices (fingerprint_hash, risk_score) VALUES (decode(${hash}, 'hex'), 0.5)`);
    const ban = { ban_reason: 'device behind a farm of fake accounts', reason };

    // users.ban counts only in global scope: a country admin is refused, an unknown device is 404.
    const refused = await call(southGeorgia, 'POST', `/risk/devices/${hash}/ban`, ban);
    expect(refused.status).toBe(403);
    expect((await json(refused)).reason).toBe('permission');
    expect((await call(global, 'POST', `/risk/devices/${'f'.repeat(64)}/ban`, ban)).status).toBe(
      404,
    );

    // P-0864: a member signed in on this device, with one live session and one already ended.
    const owner = await member('NG');
    const [phone] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform)
      VALUES (${owner}::uuid, decode(${hash}, 'hex'), 'android') RETURNING id::text AS id`);
    const sessionOn = async (ended: boolean) => {
      const [row] = await database.db.execute<{ id: string }>(sql`
        INSERT INTO sessions (user_id, device_id, auth_method, absolute_expires_at, client_kind,
                              revoked_at, revoke_reason)
        VALUES (${owner}::uuid, ${phone!.id}::uuid, 'password', now() + interval '30 days', 'app',
                ${ended ? sql`now() - interval '1 hour'` : sql`NULL`}, ${ended ? 'sign_out' : null})
        RETURNING id::text AS id`);
      return row!.id;
    };
    const live = await sessionOn(false);
    const signedOut = await sessionOn(true);
    // The phone's push token (synthetic): the ban forgets it, or the banned phone keeps getting pushes.
    await database.db.execute(sql`
      INSERT INTO push_tokens (user_id, device_id, token, platform)
      VALUES (${owner}::uuid, ${phone!.id}::uuid, ${`ExponentPushToken[ban${hash.slice(0, 16)}]`}, 'android')`);
    const pushTokens = async () =>
      (
        await database.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM push_tokens WHERE device_id = ${phone!.id}::uuid`)
      )[0]!.n;
    expect(await pushTokens()).toBe(1);
    const reasonOf = async (id: string) =>
      (
        await database.db.execute<{ reason: string | null }>(sql`
          SELECT revoke_reason AS reason FROM sessions WHERE id = ${id}::uuid`)
      )[0]!.reason;

    const asked = await call(global, 'POST', `/risk/devices/${hash}/ban`, ban);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    const listed = async () =>
      ((await json(await call(global, 'GET', '/risk/devices?limit=100'))).items as Json[]).find(
        (item) => item.fingerprint_hash === hash,
      );
    expect(await listed()).toMatchObject({ banned_at: null, pending_approval_id: approvalId });

    // A country-scoped approver cannot decide a global target; the requester cannot either.
    expect(await access.approvals.approve(actor(southGeorgia), approvalId, null)).toMatchObject({
      ok: false,
      code: 'not_found',
    });
    expect(await access.approvals.approve(actor(global), approvalId, null)).toMatchObject({
      ok: false,
    });
    expect((await access.approvals.approve(actor(decider), approvalId, null)).ok).toBe(true);
    // P-0864 (GAP-MOD09-68): the ban signs the device out at once; an ended session keeps its reason.
    expect([await reasonOf(live), await reasonOf(signedOut)]).toEqual(['admin', 'sign_out']);
    expect(await pushTokens()).toBe(0);
    expect(await listed()).toMatchObject({
      banned_at: expect.any(String),
      ban_reason: ban.ban_reason,
      banned_by: { admin_id: global.adminId, display_name: 'Risk global' },
      pending_approval_id: null,
    });
    const [stored] = await database.db.execute<{ ban_approval_id: string }>(sql`
      SELECT ban_approval_id::text AS ban_approval_id FROM risk_devices
       WHERE fingerprint_hash = decode(${hash}, 'hex')`);
    expect(stored!.ban_approval_id).toBe(approvalId);
    expect(
      (await auditOf(hash)).map((row) => [row.action, row.approval_id === approvalId]),
    ).toEqual([
      ['risk.device.ban.request', true],
      ['risk.device.ban', true],
    ]);
    // Rule 37: the ban reason and the device hash are never written in clear in the audit rows'
    // fields: only banned_at, banned_by and ban_approval_id are plain; the reason is masked.
    const fields = async () =>
      database.db.execute<{ action: string; before: string | null; after: string | null }>(sql`
        SELECT action, before::text AS before, after::text AS after FROM admin_audit_log
         WHERE target_id = ${hash} OR approval_id = ANY(${`{${[approvalId].join(',')}}`}::uuid[])
         ORDER BY id`);
    const banRows = await fields();
    expect(banRows.length).toBeGreaterThan(1);
    const banned = banRows.find((row) => row.action === 'risk.device.ban')!;
    expect(banned.after).toContain('[masked]');
    expect(banned.after).toContain('banned_by');
    for (const row of banRows) {
      for (const text of [row.before ?? '', row.after ?? '']) {
        expect(text).not.toContain('farm of fake accounts');
        expect(text).not.toContain(hash);
      }
    }

    // Banned already: refused. Lifting it goes the same way.
    const twice = await call(global, 'POST', `/risk/devices/${hash}/ban`, ban);
    expect(twice.status).toBe(409);
    expect((await json(twice)).reason).toBe('illegal_state');
    const lift = await call(global, 'POST', `/risk/devices/${hash}/unban`, { reason });
    expect(lift.status).toBe(202);
    const liftId = (await json(lift)).approval_id as string;
    expect((await access.approvals.approve(actor(decider), liftId, null)).ok).toBe(true);
    expect(await listed()).toMatchObject({
      banned_at: null,
      ban_reason: null,
      banned_by: null,
      pending_approval_id: null,
    });
    for (const row of await fields()) {
      for (const text of [row.before ?? '', row.after ?? '']) {
        expect(text).not.toContain('farm of fake accounts');
        expect(text).not.toContain(hash);
      }
    }
    const notBanned = await call(global, 'POST', `/risk/devices/${hash}/unban`, { reason });
    expect(notBanned.status).toBe(409);
    expect((await json(notBanned)).reason).toBe('illegal_state');
  });
});
