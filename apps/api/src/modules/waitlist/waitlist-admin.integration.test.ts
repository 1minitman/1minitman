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
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createWaitlistAdminStore, INVITE_DAYS_KEY, registerWaitlistExecutors } from './index';

// The waitlist in the admin console on PostgreSQL (MOD-15-API-08b, P-0645; TRX-428; [ADM A29];
// rule 19; api-coordinator 16 Dec 2026): the list and counts show no address; an invite needs
// the invite life and a confirmed entry of a beta city, stores its code only as a hash and sends
// nothing (W09 is not seeded); a revoke returns the entry to `confirmed`; the export and the
// launch message wait for a second admin, then queue the file and file the one run. Everything
// this file adds (a country no market uses, its cities and entries) is removed after.

const url = process.env.ADMIN_DATABASE_URL;
// The invite life is the owner's to set (remote_config is written through approvals): the
// fixture row is written and removed as the migration role.
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

type Who = { adminId: string; sessionId: string; cookie: string };
type Row = Record<string, unknown>;

describe.skipIf(!url || !ownerUrl)('the admin waitlist on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const country = `X${'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[Math.floor(Math.random() * 26)]}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const city: Record<'beta' | 'live' | 'waiting', number> = { beta: 0, live: 0, waiting: 0 };
  let editor: Who;
  let decider: Who;
  let bare: Who;
  const reason = 'Testing the waitlist console';

  const sqlRows = async (query: ReturnType<typeof sql>) =>
    (await database.db.execute(query)) as unknown as Row[];

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'waitlist test' })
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
          fullName: 'Synthetic Waitlist Admin',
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
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'waitlist-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  /** One entry of this run's country; `n` makes its identifier hash. */
  const entry = async (
    n: number,
    options: { city?: keyof typeof city; status?: string; optIn?: boolean } = {},
  ) => {
    const status = options.status ?? 'confirmed';
    const [row] = await sqlRows(sql`
      INSERT INTO waitlist_entries
        (channel, identifier_hash, identifier_enc, city_id, country, status, marketing_opt_in,
         consented_at, confirmed_at)
      VALUES ('email', ${Buffer.alloc(32, n)}, ${Buffer.from(`sealed-${n}`)},
              ${city[options.city ?? 'beta']}, ${country}, ${status}, ${options.optIn ?? false},
              now(), ${status === 'pending' ? null : sql`now()`})
      RETURNING id::text AS id`);
    return row!.id as string;
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerWaitlistExecutors(access.approvalRegistry);
    editor = await makeAdmin(
      'editor',
      await role('console', [
        'content.manage',
        'newsletter.export',
        'notifications.broadcast',
        'waitlist.invite',
      ]),
    );
    decider = await makeAdmin(
      'decider',
      await role('decides', ['approvals.decide', 'newsletter.export', 'notifications.broadcast']),
    );
    bare = await makeAdmin('bare');
    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        INSERT INTO countries (iso2, name_key, dial_code)
        VALUES (${country}, ${`country.${country.toLowerCase()}`}, '+999')
        ON CONFLICT (iso2) DO NOTHING`);
      for (const status of ['beta', 'live', 'waitlist'] as const) {
        const [made] = (await tx.execute(sql`
          INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
          VALUES (${country}, ${`${status} ${letters}`}, ${`${status}-${run}`},
                  'SRID=4326;POINT(0 0)'::geography, 'UTC', ${status})
          RETURNING id`)) as unknown as { id: number }[];
        city[status === 'waitlist' ? 'waiting' : status] = made!.id;
      }
    });
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        waitlistAdmin: createWaitlistAdminStore(database),
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const cities = Object.values(city);
      await tx.execute(sql`
        DELETE FROM job_run_requests
         WHERE job_name = 'waitlist.notify_launch' AND requested_by = ANY(${`{${admins.join(',')}}`}::uuid[])`);
      await tx.execute(
        sql`DELETE FROM admin_exports WHERE requested_by = ANY(${`{${admins.join(',')}}`}::uuid[])`,
      );
      await tx.execute(
        sql`DELETE FROM beta_invites WHERE city_id = ANY(${`{${cities.join(',')}}`}::int[])`,
      );
      await tx.execute(sql`DELETE FROM waitlist_entries WHERE country = ${country}`);
      await tx.execute(sql`DELETE FROM cities WHERE country = ${country}`);
      await tx.execute(sql`DELETE FROM countries WHERE iso2 = ${country}`);
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    // 0283 seeds the key unset (P-1001): put it back unset, as the migration left it.
    await owner`UPDATE remote_config SET value = 'null'::jsonb WHERE key = ${INVITE_DAYS_KEY}`;
    await owner.end();
    await database.close();
  });

  const setInviteDays = async () => {
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner`
      INSERT INTO remote_config (key, value, value_type, description)
      VALUES (${INVITE_DAYS_KEY}, '14', 'int', 'test only')
      ON CONFLICT (key) DO UPDATE SET value = '14'::jsonb`;
    await owner.end();
  };

  const call = (who: Who, method: string, path: string, body?: unknown) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Row;
  const audits = async (targetId: string) =>
    (
      await sqlRows(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY chain_seq`)
    ).map((row) => row.action);

  test('the list: newest first, by city, paged, with no address or hash in it', async () => {
    const older = await entry(1);
    // The list is newest first by id (uuid_v7: time-ordered by the millisecond, random within one),
    // and its cursor is the id, so pages never skip or repeat a row. Two entries made in the same
    // millisecond have no defined order between them, so the newer one is made in a later one
    // (P-0740).
    await Bun.sleep(2);
    const newer = await entry(2, { city: 'live' });
    const first = await json(await call(editor, 'GET', `/cms/waitlist?country=${country}&limit=1`));
    const items = first.items as Row[];
    expect(items.map((item) => item.id)).toEqual([newer]);
    expect(first.has_more).toBe(true);
    expect(Object.keys(items[0]!).sort()).toEqual(
      [
        'id',
        'channel',
        'city_id',
        'city_text',
        'country',
        'status',
        'marketing_opt_in',
        'campaign_code',
        'src',
        'created_at',
        'confirmed_at',
        'invited_at',
        'notified_at',
        'unsubscribed_at',
      ].sort(),
    );
    const next = await json(
      await call(
        editor,
        'GET',
        `/cms/waitlist?country=${country}&limit=1&cursor=${String(first.next_cursor)}`,
      ),
    );
    expect((next.items as Row[]).map((item) => item.id)).toEqual([older]);
    const byCity = await json(
      await call(editor, 'GET', `/cms/waitlist?city_id=${city.live}&country=${country}`),
    );
    expect((byCity.items as Row[]).map((item) => item.id)).toEqual([newer]);
    expect((await call(editor, 'GET', '/cms/waitlist?cursor=not-ours')).status).toBe(422);
    expect((await call(bare, 'GET', '/cms/waitlist')).status).toBe(403);
  });

  test('counts per city and week, per state; deleted entries are not counted', async () => {
    await entry(3, { city: 'waiting', status: 'pending' });
    await entry(4, { city: 'waiting' });
    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        INSERT INTO waitlist_entries (channel, identifier_hash, city_id, country, status, consented_at)
        VALUES ('email', ${Buffer.alloc(32, 5)}, ${city.waiting}, ${country}, 'deleted', now())`);
      // A deleted entry alone in its city: counted, it would show as a group of its own.
      await tx.execute(sql`
        INSERT INTO waitlist_entries (channel, identifier_hash, city_text, country, status, consented_at)
        VALUES ('email', ${Buffer.alloc(32, 6)}, ${`Gone ${run}`}, ${country}, 'deleted', now())`);
    });
    const counts = await json(
      await call(editor, 'GET', `/cms/waitlist/counts?country=${country}&weeks=1`),
    );
    const waiting = (counts.items as Row[]).find((row) => row.city_id === city.waiting);
    expect(waiting).toMatchObject({ pending: 1, confirmed: 1, invited: 0, notified: 0 });
    expect((counts.items as Row[]).filter((row) => row.city === `Gone ${run}`)).toEqual([]);
  });

  test('rule 19 invite: 503 without the invite life; then only a confirmed entry of a beta city, nothing sent', async () => {
    const target = await entry(10);
    const pending = await entry(11, { status: 'pending' });
    const live = await entry(12, { city: 'live' });
    const invite = (id: string) => call(editor, 'POST', `/cms/waitlist/${id}/invite`, { reason });
    expect((await invite(target)).status).toBe(503);

    await setInviteDays();
    expect((await invite(pending)).status).toBe(409);
    expect((await invite(live)).status).toBe(409);
    expect((await invite(crypto.randomUUID())).status).toBe(404);

    const res = await invite(target);
    expect(res.status).toBe(201);
    const made = await json(res);
    expect(made).toMatchObject({ waitlist_entry_id: target, city_id: city.beta, status: 'sent' });
    const days = (new Date(made.expires_at as string).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(14);
    const [stored] = await sqlRows(sql`
      SELECT octet_length(code_hash) AS bytes, e.status
        FROM beta_invites i JOIN waitlist_entries e ON e.id = i.waitlist_entry_id
       WHERE i.id = ${made.id as string}::uuid`);
    expect(stored).toEqual({ bytes: 32, status: 'invited' });
    // Nothing is sent: no template carries the code yet (GAP-MOD15-15).
    const [sent] = await sqlRows(sql`
      SELECT count(*)::int AS n FROM notifications WHERE recipient_ref_id = ${target}::uuid`);
    expect(sent!.n).toBe(0);
    expect(await audits(target)).toEqual(['waitlist.invite.send']);
    expect((await invite(target)).status).toBe(409);
  });

  test('revoke: the invite revoked, its entry confirmed again; a second revoke is 409', async () => {
    const target = await entry(20);
    await setInviteDays();
    const made = await json(
      await call(editor, 'POST', `/cms/waitlist/${target}/invite`, { reason }),
    );
    const revoke = () =>
      call(editor, 'POST', `/cms/beta-invites/${made.id as string}/revoke`, { reason });
    const res = await revoke();
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ status: 'revoked' });
    const [row] = await sqlRows(
      sql`SELECT status FROM waitlist_entries WHERE id = ${target}::uuid`,
    );
    expect(row).toEqual({ status: 'confirmed' });
    expect(await audits(made.id as string)).toEqual(['waitlist.invite.revoke']);
    expect((await revoke()).status).toBe(409);
    expect(
      (await call(editor, 'POST', `/cms/beta-invites/${crypto.randomUUID()}/revoke`, { reason }))
        .status,
    ).toBe(404);
  });

  test('export: waits for a second admin (one request at a time), then queues the A29 file', async () => {
    const ask = () =>
      call(editor, 'POST', '/cms/waitlist/export', {
        filters: { country },
        format: 'csv',
        reason,
      });
    const res = await ask();
    expect(res.status).toBe(202);
    const { approval_id: approvalId } = await json(res);
    expect((await ask()).status).toBe(409);
    const [none] = await sqlRows(sql`
      SELECT count(*)::int AS n FROM admin_exports WHERE requested_by = ${editor.adminId}::uuid`);
    expect(none!.n).toBe(0);

    expect(await access.approvals.approve(actor(editor), approvalId as string, null)).toMatchObject(
      {
        ok: false,
      },
    );
    expect(
      await access.approvals.approve(actor(decider), approvalId as string, null),
    ).toMatchObject({
      ok: true,
    });
    const [queued] = await sqlRows(sql`
      SELECT module, kind, format, filters, permission_key, status FROM admin_exports
       WHERE requested_by = ${editor.adminId}::uuid`);
    expect(queued).toEqual({
      module: 'A29',
      kind: 'waitlist',
      format: 'csv',
      // P-1178: entries that left the list are left out unless the request asked for them.
      filters: { country, unsubscribed: 'false' },
      permission_key: 'newsletter.export',
      status: 'queued',
    });
    const actions = (
      await sqlRows(sql`
        SELECT action FROM admin_audit_log WHERE action LIKE 'waitlist.export%'
           AND admin_id IN (${editor.adminId}::uuid, ${decider.adminId}::uuid)
         ORDER BY chain_seq`)
    ).map((row) => row.action);
    expect(actions).toEqual(['waitlist.export.request', 'waitlist.export']);
  });

  test('notify-launch: 409 for a city not live; approved, it files the one run for that city', async () => {
    const ask = (cityId: number) =>
      call(editor, 'POST', '/cms/waitlist/notify-launch', { city_id: cityId, reason });
    expect((await ask(city.waiting)).status).toBe(409);
    const res = await ask(city.live);
    expect(res.status).toBe(202);
    const { approval_id: approvalId } = await json(res);
    expect((await ask(city.live)).status).toBe(409);
    expect(
      await access.approvals.approve(actor(decider), approvalId as string, null),
    ).toMatchObject({
      ok: true,
    });
    const filed = await sqlRows(sql`
      SELECT kind, status, params FROM job_run_requests
       WHERE job_name = 'waitlist.notify_launch' AND requested_by = ${editor.adminId}::uuid`);
    expect(filed).toEqual([
      { kind: 'run', status: 'pending', params: { city_id: city.live, approval_id: approvalId } },
    ]);
    const [approval] = await sqlRows(sql`
      SELECT status::text AS status, target_id FROM admin_approvals WHERE id = ${approvalId as string}::uuid`);
    expect(approval).toEqual({ status: 'executed', target_id: String(city.live) });
  });

  // P-1178 (TRX-952; GAP-MOD15-24; coordinator, 28 Dec 2026): an entry that left the list.
  const leave = async (id: string) => {
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE waitlist_entries SET unsubscribed_at = now() WHERE id = ${id}::uuid`),
    );
  };

  test('P-1178 the list shows unsubscribed_at and filters on it', async () => {
    const stays = await entry(30, { city: 'waiting' });
    const left = await entry(31, { city: 'waiting' });
    await leave(left);
    const ids = async (query: string) =>
      (
        (
          await json(
            await call(
              editor,
              'GET',
              `/cms/waitlist?city_id=${city.waiting}&status=confirmed${query}`,
            ),
          )
        ).items as Row[]
      ).map((item) => [item.id, item.unsubscribed_at === null ? 'on' : 'left']);
    expect(await ids('&unsubscribed=true')).toEqual([[left, 'left']]);
    expect(await ids('&unsubscribed=false')).toContainEqual([stays, 'on']);
    expect((await ids('&unsubscribed=false')).map(([id]) => id)).not.toContain(left);
    const both = await ids('');
    expect(both).toContainEqual([left, 'left']);
    expect(both).toContainEqual([stays, 'on']);
    expect((await call(editor, 'GET', '/cms/waitlist?unsubscribed=maybe')).status).toBe(422);
  });

  test('P-1178 an entry that left the list is never invited, also with a rejoin not yet confirmed: 409, nothing stored', async () => {
    const target = await entry(32);
    await leave(target);
    // A rejoin waiting for its W01 confirmation (coordinator, 28 Dec 2026): still off the list.
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner`
      INSERT INTO waitlist_rejoins (entry_id, token_hash, marketing_opt_in, consent_text_hash,
                                    consent_text_version)
      VALUES (${target}::uuid, ${Buffer.alloc(32, 77)}, true, ${Buffer.alloc(32, 78)}, 'v2')`;
    await owner.end();
    const listed = await json(
      await call(editor, 'GET', `/cms/waitlist?city_id=${city.beta}&unsubscribed=true`),
    );
    expect((listed.items as Row[]).map((item) => item.id)).toContain(target);
    await setInviteDays();
    const res = await call(editor, 'POST', `/cms/waitlist/${target}/invite`, { reason });
    expect(res.status).toBe(409);
    const [made] = await sqlRows(sql`
      SELECT count(*)::int AS n FROM beta_invites WHERE waitlist_entry_id = ${target}::uuid`);
    expect(made!.n).toBe(0);
    const [row] = await sqlRows(
      sql`SELECT status FROM waitlist_entries WHERE id = ${target}::uuid`,
    );
    expect(row).toEqual({ status: 'confirmed' });
  });

  test('P-1178 export: entries that left the list only with include_unsubscribed and its reason', async () => {
    // Asking for them by filter alone is refused.
    const refused = await call(editor, 'POST', '/cms/waitlist/export', {
      filters: { country, unsubscribed: 'true' },
      format: 'csv',
      reason,
    });
    expect(refused.status).toBe(422);
    const res = await call(editor, 'POST', '/cms/waitlist/export', {
      filters: { country, unsubscribed: 'true' },
      format: 'csv',
      include_unsubscribed: true,
      reason: 'Reconciling the leavers for the compliance review',
    });
    expect(res.status).toBe(202);
    const { approval_id: approvalId } = await json(res);
    expect(
      await access.approvals.approve(actor(decider), approvalId as string, null),
    ).toMatchObject({ ok: true });
    const queued = await sqlRows(sql`
      SELECT filters FROM admin_exports
       WHERE requested_by = ${editor.adminId}::uuid ORDER BY created_at DESC LIMIT 1`);
    expect(queued).toEqual([{ filters: { country, unsubscribed: 'true' } }]);
    // The request is audited with its reason; the execution records the toggle in plain.
    const [audit] = await sqlRows(sql`
      SELECT reason FROM admin_audit_log
       WHERE action = 'waitlist.export.request' AND approval_id = ${approvalId as string}::uuid`);
    expect(audit).toEqual({ reason: 'Reconciling the leavers for the compliance review' });
    const [executed] = await sqlRows(sql`
      SELECT after->>'include_unsubscribed' AS included FROM admin_audit_log
       WHERE action = 'waitlist.export' AND approval_id = ${approvalId as string}::uuid`);
    expect(executed).toEqual({ included: 'true' });
  });
});
