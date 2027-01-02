import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, withWorkerTx, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createBroadcastRepository, registerBroadcastExecutors } from './index';
import {
  endPlacementForTest,
  placeMemberForTest,
} from '../member-identity/member-location.test-support';

// MOD-11-API-05a on PostgreSQL: the admin broadcast endpoints ([ADM A26]; rules 15–17;
// GAP-MOD11-27 to -35) and the `broadcast.schedule` executor on the MOD-01 engine. The members
// this file adds share a country code no real market uses, so the audience `{ countries: [it] }`
// reaches them alone; everything it adds is removed after.

const url = process.env.ADMIN_DATABASE_URL;
// Clean-up only: `consent_records` is append-only (as in member-setup.integration.test.ts).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!url || !ownerUrl)('the admin broadcast API on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  // `X?` codes are user-assigned in ISO 3166-1: no market has one.
  // P-0952: a reserved test code (TEST_COUNTRY_CODES) of this file's own, as the location write
  // needs a countries row; the helper adds and removes it.
  const country = 'QX';
  const admins: string[] = [];
  const roleIds: string[] = [];
  const members: Record<string, string> = {};

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let editor: Who;
  let other: Who;
  let decider: Who;
  let drafter: Who;
  let bare: Who;
  // P-1008: the estimate's life in minutes, set by the test that reads it.
  let estimateMaxAge = 15;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `t_${name}_${letters}`,
          name: `Test ${name}`,
          description: 'broadcast test',
        })
        .returning({ id: adminRoles.id });
      for (const permissionKey of permissions) {
        await tx.insert(adminRolePermissions).values({ roleId: row?.id ?? '', permissionKey });
      }
      return row?.id ?? '';
    });
    roleIds.push(id);
    return id;
  };

  const makeAdmin = async (label: string, roleId?: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Broadcast Admin',
          displayName: label,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      const id = user?.id ?? '';
      if (roleId) {
        await tx.insert(adminUserRoles).values({ adminId: id, roleId, scopeKind: 'global' });
      }
      await tx.insert(adminMfaFactors).values({
        adminId: id,
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return id;
    });
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  /**
   * One synthetic member of this run's country. `verified` gives a verified e-mail; `token` an
   * active push token; `consent` the latest `marketing` consent action; `prefs` the member's
   * switches for `news`.
   */
  const member = async (
    label: string,
    options: {
      status?: string;
      locale?: string;
      verified?: boolean;
      token?: boolean;
      consent?: 'granted' | 'withdrawn' | null;
      prefs?: Record<string, boolean>;
    } = {},
  ) => {
    const made = await withAdminTx(database, async (tx) => {
      const email = `${label}.${run}@example.test`;
      const [row] = (await tx.execute(sql`
        INSERT INTO users (email, first_name, status, locale, email_verified_at)
        VALUES (${email}, 'Synthetic', ${options.status ?? 'active'}::account_status_t,
                ${options.locale ?? 'en'}::app_locale,
                ${options.verified ? sql`now()` : null})
        RETURNING id`)) as unknown as { id: string }[];
      const id = row!.id;
      members[label] = id;
      if (options.token) {
        await tx.execute(sql`
          INSERT INTO push_tokens (user_id, token, platform)
          VALUES (${id}::uuid, ${`ExponentPushToken[${label}-${run}]`}, 'ios')`);
      }
      const consent = options.consent === undefined ? 'granted' : options.consent;
      if (consent === 'withdrawn') {
        await tx.execute(sql`
          INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
          VALUES (${id}::uuid, 'marketing', 'granted', 'v1', 'test', now() - interval '1 day')`);
      }
      if (consent) {
        await tx.execute(sql`
          INSERT INTO consent_records (user_id, kind, action, version, screen_code)
          VALUES (${id}::uuid, 'marketing', ${consent}::consent_action_t, 'v1', 'test')`);
      }
      for (const [channel, enabled] of Object.entries(options.prefs ?? {})) {
        await tx.execute(sql`
          INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
          VALUES (${id}::uuid, 'news', ${channel}::notif_channel_t, ${enabled})`);
      }
      return id;
    });
    // P-0952: the country is set by the location write, as a real member's is.
    await placeMemberForTest(made, country);
    return made;
  };

  const clear = () =>
    withAdminTx(database, async (tx) => {
      // Rows first: the key is ON DELETE SET NULL, and a row needs a template or a broadcast.
      const mine = sql`SELECT id FROM broadcast_campaigns WHERE name LIKE ${`%${letters}%`}`;
      await tx.execute(sql`DELETE FROM notifications WHERE broadcast_id IN (${mine})`);
      await tx.execute(sql`DELETE FROM broadcast_campaigns WHERE id IN (${mine})`);
      await tx.execute(
        sql`DELETE FROM email_suppressions WHERE email LIKE ${`%.${run}@example.test`}`,
      );
    });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerBroadcastExecutors(access.approvalRegistry);
    const both = ['notifications.templates', 'notifications.broadcast'];
    editor = await makeAdmin('editor', await role('sends', both));
    other = await makeAdmin('other', await role('sendsalso', both));
    decider = await makeAdmin(
      'decider',
      await role('decides', ['approvals.decide', 'notifications.broadcast']),
    );
    drafter = await makeAdmin('drafter', await role('drafts', ['notifications.templates']));
    bare = await makeAdmin('bare');
    await clear();
    // The estimate's people, one per reason (rule 16; GAP-MOD11-31, -35).
    await member('reached', {
      verified: true,
      token: true,
      prefs: { push: true, email: true },
    });
    await member('pidgin', { locale: 'pcm', prefs: { push: true, email: true } });
    await member('suspended', { status: 'suspended', verified: true, token: true });
    await member('noconsent', { consent: 'withdrawn', verified: true });
    await member('capped', { verified: true, token: true, prefs: { push: true } });
    await member('defaults', { verified: true, token: true });
    await member('suppressed', { verified: true, prefs: { email: true } });
    // The admin API adds no suppression (its login holds no INSERT since 0363, P-1359): the row is
    // seeded as the migration role.
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner`
      INSERT INTO email_suppressions (email, reason)
      VALUES (${`suppressed.${run}@example.test`}, 'unsubscribe_marketing')`;
    await owner.end();
    await withAdminTx(database, async (tx) => {
      // One broadcast already reached `capped` today: the cap is 1 (seeded).
      const [earlier] = (await tx.execute(sql`
        INSERT INTO broadcast_campaigns (name, category_key, channels, audience, content)
        VALUES (${`earlier ${letters}`}, 'news', '{push}', '{}', '{"push":{}}')
        RETURNING id`)) as unknown as { id: string }[];
      await tx.execute(sql`
        INSERT INTO notifications (user_id, broadcast_id, channel, locale, status, recipient_kind,
                                   created_at)
        VALUES (${members.capped}::uuid, ${earlier!.id}::uuid, 'push', 'en', 'sent',
                'member', now() - interval '2 hours')`);
    });
    const base = testAppDeps();
    const surfaces = {
      ...base.surfaces,
      auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
      adminAccess: { readMe: access.readMe, approvals: access.approvals },
    };
    app = createApp({
      ...base,
      surfaces: {
        ...surfaces,
        notificationBroadcasts: {
          repository: createBroadcastRepository(database),
          estimateMaxAgeMinutes: () => Promise.resolve(estimateMaxAge),
        },
      },
    });
    unwiredApp = createApp({ ...base, surfaces });
  });

  afterAll(async () => {
    await clear();
    const ids = Object.values(members);
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM consent_records WHERE user_id = ANY(${ids}::uuid[])`;
    });
    await owner.end();
    // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (ids.length > 0) {
            await tx.execute(
              sql`DELETE FROM users WHERE id = ANY (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`,
            );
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
    await database.close();
    // P-0952: last, once the file's members are gone.
    await endPlacementForTest();
  });

  const call = (who: Who, method: string, path: string, body?: unknown, target = app) =>
    target.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const etagOf = async (id: string, who: Who = editor) =>
    (await call(who, 'GET', `/broadcasts/${id}`)).headers.get('etag') ?? '';
  /** A PATCH at the version just read, or at `tag`. */
  const patch = async (id: string, body: unknown, who: Who = editor, tag?: string) =>
    app.request(`/admin/v1/broadcasts/${id}`, {
      method: 'PATCH',
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
        'if-match': tag ?? (await etagOf(id, who)),
      },
      body: JSON.stringify(body),
    });
  const reason = 'a synthetic broadcast change for the test';
  const fieldOf = async (res: Response) =>
    ((await json(res)).errors as { path: string }[] | undefined)?.[0]?.path;
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'broadcast-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const audits = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action, after: adminAuditLog.after })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(asc(adminAuditLog.chainSeq))
    ).map((row) => row.action);
  const stored = async (id: string) =>
    (
      (await database.db.execute(
        sql`SELECT status, approval_id, scheduled_for FROM broadcast_campaigns WHERE id = ${id}::uuid`,
      )) as unknown as Record<string, unknown>[]
    )[0];
  const approvalStatus = async (id: string) =>
    (
      (await database.db.execute(
        sql`SELECT status FROM admin_approvals WHERE id = ${id}::uuid`,
      )) as unknown as { status: string }[]
    )[0]?.status;

  const news = (name: string, extra: Record<string, unknown> = {}) => ({
    name: `${name} ${letters}`,
    category_key: 'news',
    channels: ['push', 'email', 'in_app'],
    audience: { countries: [country] },
    content: {
      push: { en: { title: 'Hello', body: 'A synthetic broadcast' } },
      email: { en: { subject: 'Hello', body: 'A synthetic broadcast' } },
      in_app: { en: { title: 'Hello', body: 'A synthetic broadcast' } },
    },
    reason,
    ...extra,
  });
  const draft = async (name: string, extra: Record<string, unknown> = {}) => {
    const res = await call(editor, 'POST', '/broadcasts', news(name, extra));
    expect(res.status).toBe(201);
    return (await json(res)).id as string;
  };
  const estimated = async (id: string) => {
    const res = await call(editor, 'POST', `/broadcasts/${id}/estimate`);
    expect(res.status).toBe(200);
    return json(res);
  };
  const ask = async (id: string, who = editor) =>
    call(who, 'POST', `/broadcasts/${id}/schedule`, { reason });

  test('create: a draft, audited; channels are push, e-mail and in-app only (GAP-MOD11-29)', async () => {
    const res = await call(editor, 'POST', '/broadcasts', news('created'));
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(body).toMatchObject({
      status: 'draft',
      approval_id: null,
      estimate: null,
      template_code: null,
      scheduled_for: null,
      created_by: editor.adminId,
    });
    expect(await audits(body.id as string)).toEqual(['broadcast.create']);
    expect(
      (await call(editor, 'POST', '/broadcasts', news('sms', { channels: ['sms'] }))).status,
    ).toBe(422);
    expect((await call(drafter, 'POST', '/broadcasts', news('drafter'))).status).toBe(201);
    expect((await call(bare, 'POST', '/broadcasts', news('bare'))).status).toBe(403);
  });

  test('rule 17 (GAP-MOD11-30): never security; transactional by template only; the template fits', async () => {
    const post = (extra: Record<string, unknown>) =>
      call(editor, 'POST', '/broadcasts', news('rule17', extra));
    const templated = { content: null, channels: ['push'] };
    expect(await fieldOf(await post({ category_key: 'security' }))).toBe('category_key');
    expect(
      await fieldOf(await post({ category_key: 'security', ...templated, template_code: 'N12' })),
    ).toBe('category_key');
    expect(await fieldOf(await post({ category_key: 'account' }))).toBe('content');
    expect(await fieldOf(await post({ category_key: 'nope' }))).toBe('category_key');
    // N12 is `account`; N01 is `likes` and has no e-mail.
    expect(await fieldOf(await post({ ...templated, template_code: 'N12' }))).toBe('template_code');
    expect(await fieldOf(await post({ ...templated, template_code: 'N98' }))).toBe('template_code');
    expect(
      await fieldOf(
        await post({
          ...templated,
          category_key: 'likes',
          template_code: 'N01',
          channels: ['push', 'email'],
        }),
      ),
    ).toBe('channels');
    expect(
      (await post({ ...templated, category_key: 'account', template_code: 'N12' })).status,
    ).toBe(201);
    expect((await post({ content: { push: news('x').content.push } })).status).toBe(422);
  });

  test('list and get: newest first, by status; 404, 403 and an unwired 503', async () => {
    const first = await draft('listed-1');
    const second = await draft('listed-2');
    const listed = await json(await call(editor, 'GET', '/broadcasts?status=draft&limit=1'));
    expect((listed.items as { id: string }[]).map((b) => b.id)).toEqual([second]);
    const next = await json(
      await call(
        editor,
        'GET',
        `/broadcasts?status=draft&limit=1&cursor=${listed.next_cursor as string}`,
      ),
    );
    expect((next.items as { id: string }[])[0]?.id).toBe(first);
    expect(await fieldOf(await call(editor, 'GET', '/broadcasts?cursor=bm90LWEtY3Vyc29y'))).toBe(
      'cursor',
    );
    expect(await json(await call(editor, 'GET', `/broadcasts/${first}`))).toMatchObject({
      id: first,
      audience: { countries: [country] },
    });
    expect((await call(editor, 'GET', `/broadcasts/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await call(bare, 'GET', '/broadcasts')).status).toBe(403);
    expect((await call(editor, 'GET', '/broadcasts', undefined, unwiredApp)).status).toBe(503);
  });

  test('rule 16 estimate: only active members, consent, the daily cap, switches, reach and suppression', async () => {
    const id = await draft('estimate');
    const body = await estimated(id);
    expect(body.estimate).toMatchObject({
      members: 4,
      recipients: { push: { en: 1 }, email: { en: 1 }, in_app: { en: 3, pcm: 1 } },
      excluded: {
        not_active: 1,
        no_marketing_consent: 1,
        daily_cap: 1,
        // `news` is off by default on push and e-mail: `defaults` and `suppressed` (push),
        // `defaults` (e-mail).
        opted_out: { push: 2, email: 1, in_app: 0 },
        unreachable: { push: 1, email: 1, in_app: 0 },
        suppressed: 1,
      },
    });
    expect(await audits(id)).toEqual(['broadcast.create', 'broadcast.update']);
    // A narrower audience: the pidgin speaker alone, in-app only.
    const narrow = await draft('narrow', {
      audience: { countries: [country], locales: ['pcm'] },
      channels: ['in_app'],
      content: { in_app: news('x').content.in_app },
    });
    expect((await estimated(narrow)).estimate).toMatchObject({
      members: 1,
      recipients: { push: {}, email: {}, in_app: { pcm: 1 } },
      excluded: { not_active: 0, opted_out: { push: 0, email: 0, in_app: 0 }, suppressed: 0 },
    });
  });

  test('rule 13 in the estimate: a transactional broadcast still reaches an unsubscribed-from-marketing address', async () => {
    const id = await draft('transactional', {
      category_key: 'account',
      template_code: 'N11',
      content: null,
      channels: ['email'],
    });
    const { estimate } = await estimated(id);
    // `account` is on by default for e-mail and needs no marketing consent: every active member
    // under the cap with a verified address, `suppressed` included.
    expect(estimate).toMatchObject({
      recipients: { email: { en: 4 } },
      excluded: { no_marketing_consent: 0, suppressed: 0, daily_cap: 1, not_active: 1 },
    });
  });

  test('patch: a draft only; it clears the estimate and is audited', async () => {
    const id = await draft('patched');
    await estimated(id);
    const res = await patch(id, {
      reason,
      name: `renamed ${letters}`,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ name: `renamed ${letters}`, estimate: null });
    expect((await audits(id)).at(-1)).toBe('broadcast.update');
    expect(await fieldOf(await patch(id, { reason, category_key: 'security' }))).toBe(
      'category_key',
    );
    expect(await fieldOf(await patch(id, { reason, channels: ['push'] }))).toBe('content');
    expect((await patch(crypto.randomUUID(), { reason, name: 'xx' }, editor, '"1"')).status).toBe(
      404,
    );
  });

  test('rule 15: schedule needs a fresh estimate and a second admin; the approval shows the estimate', async () => {
    // A send time tomorrow: with none, the approved broadcast is due at once, and the worker's
    // broadcast suite (fanning out every due broadcast) could send it before the check below.
    const id = await draft('scheduled', {
      scheduled_for: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect((await ask(id)).status).toBe(409);
    // A draft-only admin may not ask for a send.
    await estimated(id);
    expect((await ask(id, drafter)).status).toBe(403);
    // An estimate older than 15 minutes is stale (GAP-MOD11-33).
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        UPDATE broadcast_campaigns
           SET estimate = jsonb_set(estimate, '{computed_at}',
                                    to_jsonb(to_char((now() - interval '16 minutes') AT TIME ZONE 'UTC',
                                                     'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         WHERE id = ${id}::uuid`),
    );
    expect((await ask(id)).status).toBe(409);
    await estimated(id);
    const asked = await ask(id);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(await json(await call(editor, 'GET', `/broadcasts/${id}`))).toMatchObject({
      status: 'pending_approval',
      approval_id: approvalId,
    });
    const [payload] = (await database.db.execute(
      sql`SELECT payload FROM admin_approvals WHERE id = ${approvalId}::uuid`,
    )) as unknown as { payload: { after?: { estimate?: { members?: number } } } }[];
    expect(JSON.stringify(payload?.payload)).toContain('"members":4');
    // Waiting: no edit, no second request, and the requester cannot approve it.
    expect((await patch(id, { reason, name: 'changed' })).status).toBe(409);
    expect((await ask(id)).status).toBe(409);
    expect(await access.approvals.approve(actor(editor), approvalId, null)).toMatchObject({
      ok: false,
    });
    expect(await stored(id)).toMatchObject({ status: 'pending_approval' });

    expect(await access.approvals.approve(actor(decider), approvalId, null)).toMatchObject({
      ok: true,
    });
    const after = await stored(id);
    expect(after).toMatchObject({ status: 'scheduled', approval_id: approvalId });
    expect(after?.scheduled_for).not.toBeNull();
    expect(await audits(id)).toEqual([
      'broadcast.create',
      'broadcast.update',
      'broadcast.update',
      'broadcast.schedule.request',
      'broadcast.schedule',
    ]);
    expect((await call(editor, 'POST', `/broadcasts/${id}/estimate`)).status).toBe(409);
  });

  test('a send time in the past is refused; a rejection returns the broadcast to draft', async () => {
    const id = await draft('rejected', {
      scheduled_for: new Date(Date.now() - 60_000).toISOString(),
    });
    await estimated(id);
    expect(await fieldOf(await ask(id))).toBe('scheduled_for');
    await patch(id, {
      reason,
      scheduled_for: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await estimated(id);
    const asked = await ask(id);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(
      await access.approvals.reject(actor(decider), approvalId, 'not this week'),
    ).toMatchObject({ ok: true });
    expect(await stored(id)).toMatchObject({ status: 'draft', approval_id: null });
  });

  test('an expired request leaves a draft: it reads and changes as one', async () => {
    const id = await draft('lapsed');
    await estimated(id);
    const approvalId = (await json(await ask(id))).approval_id as string;
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        UPDATE admin_approvals SET expires_at = now() - interval '1 minute',
                                   requested_at = now() - interval '2 minutes'
         WHERE id = ${approvalId}::uuid`),
    );
    expect(await json(await call(editor, 'GET', `/broadcasts/${id}`))).toMatchObject({
      status: 'draft',
      approval_id: null,
    });
    const res = await patch(id, {
      reason,
      name: `again ${letters}`,
    });
    expect(res.status).toBe(200);
    expect(await stored(id)).toMatchObject({ status: 'draft', approval_id: null });
  });

  test("cancel: the requester's own request is withdrawn; anyone else's can no longer be approved", async () => {
    // The requester cancels: their request is cancelled with the broadcast.
    const own = await draft('cancel-own');
    await estimated(own);
    const ownApproval = (await json(await ask(own))).approval_id as string;
    const cancelled = await call(editor, 'POST', `/broadcasts/${own}/cancel`, { reason });
    expect(cancelled.status).toBe(200);
    expect(await json(cancelled)).toMatchObject({ status: 'cancelled' });
    expect(await approvalStatus(ownApproval)).toBe('cancelled');
    expect(await stored(own)).toMatchObject({ status: 'cancelled' });
    expect((await audits(own)).at(-1)).toBe('broadcast.cancel');

    // Another admin cancels: the request stays, and approving it is refused; nothing is scheduled.
    const theirs = await draft('cancel-other');
    await estimated(theirs);
    const theirApproval = (await json(await ask(theirs))).approval_id as string;
    expect((await call(other, 'POST', `/broadcasts/${theirs}/cancel`, { reason })).status).toBe(
      200,
    );
    expect(await approvalStatus(theirApproval)).toBe('pending');
    expect(await access.approvals.approve(actor(decider), theirApproval, null)).toMatchObject({
      ok: false,
      code: 'illegal_state',
    });
    expect(await stored(theirs)).toMatchObject({ status: 'cancelled' });
    expect(await audits(theirs)).not.toContain('broadcast.schedule');

    // Final states, and the permission.
    expect((await call(editor, 'POST', `/broadcasts/${own}/cancel`, { reason })).status).toBe(409);
    const plain = await draft('cancel-draft');
    expect((await call(drafter, 'POST', `/broadcasts/${plain}/cancel`, { reason })).status).toBe(
      403,
    );
    expect((await call(editor, 'POST', `/broadcasts/${plain}/cancel`, { reason })).status).toBe(
      200,
    );
    expect(
      (await call(editor, 'POST', `/broadcasts/${crypto.randomUUID()}/cancel`, { reason })).status,
    ).toBe(404);
  });
  test("If-Match: two admins editing one draft cannot lose each other's change (412)", async () => {
    const id = await draft('two-editors');
    const read = await call(editor, 'GET', `/broadcasts/${id}`);
    const tag = read.headers.get('etag') ?? '';
    expect(tag).toMatch(/^"\d+"$/);
    expect((await call(other, 'GET', `/broadcasts/${id}`)).headers.get('etag')).toBe(tag);
    // Both read the same version; the first edit wins and changes it.
    const first = await patch(id, { reason, name: `first ${letters}` }, editor, tag);
    expect(first.status).toBe(200);
    const next = first.headers.get('etag') ?? '';
    expect(next).not.toBe(tag);
    const second = await patch(id, { reason, name: `second ${letters}` }, other, tag);
    expect(second.status).toBe(412);
    expect(await json(await call(editor, 'GET', `/broadcasts/${id}`))).toMatchObject({
      name: `first ${letters}`,
    });
    // With the version it reads now, the second admin's edit goes through.
    expect((await patch(id, { reason, name: `second ${letters}` }, other, next)).status).toBe(200);
    // No If-Match is 428; a malformed one is 422.
    const bare = await call(editor, 'PATCH', `/broadcasts/${id}`, { reason, name: 'none' });
    expect(bare.status).toBe(428);
    expect((await patch(id, { reason, name: 'bad tag' }, editor, 'nope')).status).toBe(422);
    // Every answer carries the version: create, estimate and cancel too.
    expect((await estimated(id)).id).toBe(id);
    const cancelled = await call(editor, 'POST', `/broadcasts/${id}/cancel`, { reason });
    expect(cancelled.headers.get('etag')).toMatch(/^"\d+"$/);
    expect(Object.keys(await json(cancelled))).not.toContain('version_token');
  });

  test('a second request while one is live is refused by the executor; after a lapse it is accepted', async () => {
    const id = await draft('second-request');
    await estimated(id);
    const firstId = (await json(await ask(id))).approval_id as string;
    const change = (
      (await database.db.execute(
        sql`SELECT payload FROM admin_approvals WHERE id = ${firstId}::uuid`,
      )) as unknown as { payload: { after: Record<string, unknown> } }[]
    )[0]!.payload.after;
    // Straight to the engine, past the route's own draft check: `afterRequest` refuses it.
    // The throw undoes the request; the route answers it as 409.
    const again = await access.approvals
      .request(actor(other), {
        action: 'broadcast.schedule',
        targetId: id,
        change,
        reason,
      })
      .catch((error: { code?: string }) => ({ ok: false as const, code: error.code }));
    expect(again).toEqual({ ok: false, code: 'illegal_state' });
    expect(await stored(id)).toMatchObject({ status: 'pending_approval', approval_id: firstId });
    // The first request lapses: a new one is accepted and the broadcast waits on it.
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        UPDATE admin_approvals SET expires_at = now() - interval '1 minute',
                                   requested_at = now() - interval '2 minutes'
         WHERE id = ${firstId}::uuid`),
    );
    await estimated(id);
    const renewed = await ask(id);
    expect(renewed.status).toBe(202);
    const secondId = (await json(renewed)).approval_id as string;
    expect(secondId).not.toBe(firstId);
    expect(await stored(id)).toMatchObject({ status: 'pending_approval', approval_id: secondId });
  });

  test('an estimate is fresh for notifications.broadcast_estimate_max_age_minutes, read per request (P-1008)', async () => {
    const id = await draft('fresh-age', {
      scheduled_for: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await estimated(id);
    await withAdminTx(database, (tx) =>
      tx.execute(sql`
        UPDATE broadcast_campaigns
           SET estimate = jsonb_set(estimate, '{computed_at}',
                                    to_jsonb(to_char((now() - interval '10 minutes') AT TIME ZONE 'UTC',
                                                     'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         WHERE id = ${id}::uuid`),
    );
    try {
      // Ten minutes old: stale under a 5-minute setting, fresh under the coded 15.
      estimateMaxAge = 5;
      expect((await ask(id)).status).toBe(409);
      estimateMaxAge = 15;
      expect((await ask(id)).status).toBe(202);
    } finally {
      estimateMaxAge = 15;
    }
  });

  test('approving a request the broadcast no longer waits on schedules nothing', async () => {
    const id = await draft('stale-approval');
    await estimated(id);
    const staleId = (await json(await ask(id))).approval_id as string;
    // Another broadcast's open request, which this one is made to wait on instead.
    const otherId = await draft('stale-approval-other');
    await estimated(otherId);
    const liveId = (await json(await ask(otherId))).approval_id as string;
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`UPDATE broadcast_campaigns SET approval_id = ${liveId}::uuid WHERE id = ${id}::uuid`,
      ),
    );
    const decided = await access.approvals
      .approve(actor(decider), staleId, null)
      .catch((error: unknown) => ({ ok: false as const, error }));
    expect(decided).toMatchObject({ ok: false });
    expect(await stored(id)).toMatchObject({ status: 'pending_approval', approval_id: liveId });
    expect(await audits(id)).not.toContain('broadcast.schedule');
  });
  // P-1414 (TRX-1189; GAP-MOD11-56): the estimate and the fan-out take the audience and rule 16
  // from one module (`@1minitman/db`'s broadcast-audience.ts). This holds the two to one answer:
  // for the same members, the rows the worker's fan-out writes, per channel and locale, are the
  // estimate's recipients. The fan-out is the worker's own code, on the worker's login (the API
  // never imports it; a test may, as edge-import-address.test.ts imports the API's).
  test('P-1414 parity: the rows the fan-out writes, per channel and locale, are the estimate', async () => {
    const workerUrl = process.env.WORKER_DATABASE_URL;
    expect(workerUrl).toBeTruthy();
    const { fanOutNext } = (await import(
      new URL('../../../../worker/src/notifications/broadcasts.ts', import.meta.url).pathname
    )) as {
      fanOutNext: (
        tx: unknown,
        skip?: readonly string[],
        batch?: number,
        onlyIds?: readonly string[],
      ) => Promise<{ id: string; kind: string; done?: boolean } | null>;
    };
    const worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 1 });
    try {
      for (const [name, extra] of [
        // Marketing, every channel: consent, the cap, switches, reach and suppression all apply.
        ['parity marketing', {}],
        // Transactional (rule 13): an unsubscribed-from-marketing address is still reached.
        [
          'parity transactional',
          { category_key: 'account', template_code: 'N11', content: null, channels: ['email'] },
        ],
      ] as const) {
        const id = await draft(name, {
          ...extra,
          scheduled_for: new Date(Date.now() + 86_400_000).toISOString(),
        });
        const { estimate } = (await estimated(id)) as {
          estimate: { recipients: Record<string, Record<string, number>> };
        };
        const asked = await ask(id);
        expect(asked.status).toBe(202);
        const approvalId = (await json(asked)).approval_id as string;
        expect(await access.approvals.approve(actor(decider), approvalId, null)).toMatchObject({
          ok: true,
        });
        // Due now.
        await withAdminTx(database, (tx) =>
          tx.execute(sql`UPDATE broadcast_campaigns SET scheduled_for = '2000-01-01T00:00:00Z'
                          WHERE id = ${id}::uuid AND status = 'scheduled'`),
        );
        for (let step = 0; step < 20; step += 1) {
          const [state] = (await database.db.execute(
            sql`SELECT stats #> '{fan_out,done_at}' IS NOT NULL AS done FROM broadcast_campaigns
                 WHERE id = ${id}::uuid`,
          )) as unknown as { done: boolean }[];
          if (state?.done) break;
          // This broadcast alone (`onlyIds`, P-1461): the worker suite's broadcasts are due from
          // the same instant, so the oldest-first claim could take one of theirs.
          const batch = await withWorkerTx(worker, (tx) => fanOutNext(tx, [], undefined, [id]));
          if (batch) expect(batch.id).toBe(id);
        }
        const written = (await database.db.execute(
          sql`SELECT channel::text AS channel, locale::text AS locale, count(*)::int AS n
                FROM notifications WHERE broadcast_id = ${id}::uuid GROUP BY 1, 2`,
        )) as unknown as { channel: string; locale: string; n: number }[];
        const rowsBy: Record<string, Record<string, number>> = { push: {}, email: {}, in_app: {} };
        for (const row of written) rowsBy[row.channel]![row.locale] = row.n;
        expect(rowsBy).toEqual(estimate.recipients);
        // Not vacuous: each case writes rows.
        expect(written.length).toBeGreaterThan(0);
      }
    } finally {
      await worker.close();
    }
  });
});
