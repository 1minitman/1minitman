import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminNotifications,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createConsoleRepository } from './index';

// MOD-00-API-followup-notifications-saved-views: the console shell's own rows (GAP-MOD00-07,
// TRX-026; GAP-MOD00-85, GAP-MOD00-86). Every row is the signed-in admin's; another admin's is
// never shown, changed or named, by id, by list or in an error body.

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('console notifications and saved views on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const MODULE = 'A98';

  interface Who {
    adminId: string;
    cookie: string;
  }

  const role = async (key: string) => {
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminRoles)
        .values({
          key: `c_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'A role made by the console test',
        })
        .returning({ id: adminRoles.id }),
    );
    roleIds.push(row?.id ?? '');
    return row?.id ?? '';
  };

  const grant = (adminId: string, roleId: string) =>
    withAdminTx(database, (tx) => tx.insert(adminUserRoles).values({ adminId, roleId }));

  const makeAdmin = async (label: string): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `${label}.${run}@1minit.com`,
          fullName: 'Synthetic Console Admin',
          displayName: `${label} ${letters}`.slice(0, 40),
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx.insert(adminMfaFactors).values({
        adminId: user?.id ?? '',
        kind: 'totp',
        label: 'test',
        totpSecretEnc: new Uint8Array([1]),
        confirmedAt: new Date(),
      });
      return user?.id ?? '';
    });
    admins.push(adminId);
    const [factor] = await database.db
      .select({ id: adminMfaFactors.id })
      .from(adminMfaFactors)
      .where(eq(adminMfaFactors.adminId, adminId));
    const issued = await access.sessions.issue({
      adminId,
      mfaFactorId: factor?.id ?? '',
      idleMinutes: 30,
    });
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, cookie };
  };

  const call = async (
    who: Who,
    method: string,
    path: string,
    options: { body?: unknown; ifMatch?: string } = {},
  ) => {
    const response = await app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.42',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(options.ifMatch ? { 'if-match': options.ifMatch } : {}),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get('etag'),
      text,
      json: (text ? JSON.parse(text) : null) as Record<string, unknown>,
    };
  };

  const notify = async (adminId: string, title: string, at: Date, read = false) => {
    const [row] = await withAdminTx(database, (tx) =>
      tx
        .insert(adminNotifications)
        .values({
          adminId,
          type: 'export.ready',
          title,
          link: '/access/audit',
          createdAt: at,
          readAt: read ? at : null,
        })
        .returning({ id: adminNotifications.id }),
    );
    return row?.id ?? '';
  };

  const auditOf = async (id: string) =>
    (
      (await database.db.execute(sql`
        SELECT action, permission_key FROM admin_audit_log
        WHERE target_type = 'admin_saved_view' AND target_id = ${id}
        ORDER BY id`)) as unknown as { action: string; permission_key: string | null }[]
    ).map((row) => [row.action, row.permission_key]);

  /** The last audit row id, to read what a step wrote after it. */
  const auditMark = async () =>
    Number(
      (
        (await database.db.execute(
          sql`SELECT coalesce(max(id), 0) AS id FROM admin_audit_log`,
        )) as unknown as { id: string }[]
      )[0]?.id ?? 0,
    );
  const auditByAdminSince = async (adminId: string, mark: number) =>
    (
      (await database.db.execute(sql`
        SELECT action FROM admin_audit_log WHERE admin_id = ${adminId}::uuid AND id > ${mark}
        ORDER BY id`)) as unknown as { action: string }[]
    ).map((row) => row.action);

  let ada: Who;
  let bo: Who;
  let shared: string;
  let notHeld: string;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    ada = await makeAdmin('ada');
    bo = await makeAdmin('bo');
    shared = await role('shared');
    notHeld = await role('notheld');
    await grant(ada.adminId, shared);
    await grant(bo.adminId, shared);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        console: { repository: createConsoleRepository(database) },
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.execute(
        sql`DELETE FROM admin_saved_views WHERE admin_id IN (${sql.join(
          admins.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`,
      );
      await tx.delete(adminNotifications).where(inArray(adminNotifications.adminId, admins));
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.adminId, admins));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await database.close();
  });

  test('without a database for them, every route answers 503', async () => {
    const base = testAppDeps();
    const bare = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
      },
    });
    const id = crypto.randomUUID();
    for (const [method, path, body, ifMatch] of [
      ['GET', '/notifications?limit=25'],
      ['POST', `/notifications/${id}/read`],
      ['POST', '/notifications/read-all'],
      ['GET', `/saved-views?module=${MODULE}`],
      ['POST', '/saved-views', { module: MODULE, name: 'a', query: '' }],
      ['PATCH', `/saved-views/${id}`, { name: 'b' }, '"1"'],
      ['DELETE', `/saved-views/${id}`, undefined, '"1"'],
    ] as const) {
      const response = await bare.request(`/admin/v1${path}`, {
        method,
        headers: {
          cookie: ada.cookie,
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(ifMatch ? { 'if-match': ifMatch } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 503`);
    }
  });

  test('notifications: own rows newest first, pages, filters and the unread count', async () => {
    const t0 = Date.now() - 60_000;
    const first = await notify(ada.adminId, 'First', new Date(t0));
    const second = await notify(ada.adminId, 'Second', new Date(t0 + 1_000), true);
    const third = await notify(ada.adminId, 'Third', new Date(t0 + 2_000));
    const bos = await notify(bo.adminId, 'Not yours', new Date(t0 + 3_000));

    const page = await call(ada, 'GET', '/notifications?limit=25');
    expect(page.status).toBe(200);
    const items = page.json.items as { id: string; title: string; read_at: string | null }[];
    expect(items.map((item) => item.id)).toEqual([third, second, first]);
    expect(page.json.unread_count).toBe(2);
    expect(page.text).not.toContain(bos);

    const unread = await call(ada, 'GET', '/notifications?limit=25&unread=true');
    expect((unread.json.items as { id: string }[]).map((item) => item.id)).toEqual([third, first]);
    const typed = await call(ada, 'GET', '/notifications?limit=25&type=job.failed');
    expect(typed.json.items).toEqual([]);
    expect(typed.json.unread_count).toBe(2);

    // A page of one row, then the next: the cursor carries on, and a forged one is a 422.
    for (let at = 0; at < 24; at += 1) {
      await notify(ada.adminId, `Filler ${at}`, new Date(t0 - 10_000 - at * 1_000), true);
    }
    const one = await call(ada, 'GET', '/notifications?limit=25');
    expect(one.json.has_more).toBe(true);
    const next = await call(
      ada,
      'GET',
      `/notifications?limit=25&cursor=${String(one.json.next_cursor)}`,
    );
    expect((next.json.items as unknown[]).length).toBe(2);
    expect(next.json.has_more).toBe(false);
    expect((await call(ada, 'GET', '/notifications?limit=25&cursor=bm9wZQ')).status).toBe(422);
  });

  test("notifications: read one, read all, and another admin's id is an unknown id", async () => {
    const mine = await notify(ada.adminId, 'Mark me', new Date());
    const theirs = await notify(bo.adminId, 'Theirs', new Date());
    const mark = await auditMark();
    const read = await call(ada, 'POST', `/notifications/${mine}/read`);
    expect(read.status).toBe(200);
    const readAt = read.json.read_at as string;
    expect(readAt).not.toBeNull();
    // Again: unchanged.
    expect((await call(ada, 'POST', `/notifications/${mine}/read`)).json.read_at).toBe(readAt);

    const unknown = await call(ada, 'POST', `/notifications/${crypto.randomUUID()}/read`);
    const foreign = await call(ada, 'POST', `/notifications/${theirs}/read`);
    expect(foreign.status).toBe(404);
    expect(foreign.json.code).toBe(unknown.json.code);
    expect(foreign.json.title).toBe(unknown.json.title);
    expect(foreign.text).not.toContain('Theirs');
    const [still] = await database.db
      .select({ readAt: adminNotifications.readAt })
      .from(adminNotifications)
      .where(eq(adminNotifications.id, theirs));
    expect(still?.readAt).toBeNull();

    const all = await call(ada, 'POST', '/notifications/read-all');
    expect(all.status).toBe(200);
    expect(all.json.marked).toBeGreaterThan(0);
    expect((await call(ada, 'GET', '/notifications?limit=25')).json.unread_count).toBe(0);
    // One row for the first mark, none for the repeat or the refused one; one for read-all,
    // carrying the count. Bo's own notices add nothing.
    expect(await auditByAdminSince(ada.adminId, mark)).toEqual([
      'admin.notification.read',
      'admin.notification.read_all',
    ]);
    const [readAll] = (await database.db.execute(sql`
      SELECT target_type, target_id, after FROM admin_audit_log
      WHERE admin_id = ${ada.adminId}::uuid AND action = 'admin.notification.read_all'
      ORDER BY id DESC LIMIT 1`)) as unknown as {
      target_type: string;
      target_id: string | null;
      after: unknown;
    }[];
    expect(readAll).toEqual({
      target_type: 'admin_notification',
      target_id: null,
      after: { marked: all.json.marked },
    });
    // Nothing left unread: read-all changes nothing and writes no row.
    const quiet = await auditMark();
    expect((await call(ada, 'POST', '/notifications/read-all')).json.marked).toBe(0);
    expect(await auditByAdminSince(ada.adminId, quiet)).toEqual([]);
    // Bo's are untouched.
    expect((await call(bo, 'GET', '/notifications?limit=25')).json.unread_count).toBeGreaterThan(0);
  });

  test('saved views: create, list, change with If-Match, delete; each write audited', async () => {
    const made = await call(ada, 'POST', '/saved-views', {
      body: { module: MODULE, name: '  Open cases ', query: 'status=open', columns: ['name'] },
    });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({
      module: MODULE,
      name: 'Open cases',
      query: 'status=open',
      columns: ['name'],
      shared_role_id: null,
      shared: false,
    });
    const id = made.json.id as string;
    expect(made.etag).toMatch(/^"\d+"$/);

    // The same name again in the module: 409.
    const again = await call(ada, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Open cases', query: '' },
    });
    expect(again.status).toBe(409);

    const list = await call(ada, 'GET', `/saved-views?module=${MODULE}`);
    expect((list.json.items as { id: string }[]).map((view) => view.id)).toEqual([id]);

    // Without If-Match: 428; with an old tag: 412, nothing changed.
    expect((await call(ada, 'PATCH', `/saved-views/${id}`, { body: { name: 'x' } })).status).toBe(
      428,
    );
    const stale = await call(ada, 'PATCH', `/saved-views/${id}`, {
      body: { name: 'x' },
      ifMatch: '"1"',
    });
    expect(stale.status).toBe(412);

    const changed = await call(ada, 'PATCH', `/saved-views/${id}`, {
      body: { name: 'Open, newest', columns: [] },
      ifMatch: made.etag ?? '',
    });
    expect(changed.status).toBe(200);
    expect(changed.json).toMatchObject({ name: 'Open, newest', columns: [], query: 'status=open' });
    expect(changed.etag).not.toBe(made.etag);
    expect(
      (await call(ada, 'PATCH', `/saved-views/${id}`, { body: {}, ifMatch: changed.etag ?? '' }))
        .status,
    ).toBe(422);

    expect(
      (await call(ada, 'DELETE', `/saved-views/${id}`, { ifMatch: made.etag ?? '' })).status,
    ).toBe(412);
    expect(
      (await call(ada, 'DELETE', `/saved-views/${id}`, { ifMatch: changed.etag ?? '' })).status,
    ).toBe(204);
    expect((await call(ada, 'GET', `/saved-views?module=${MODULE}`)).json.items).toEqual([]);
    // No permission opens these rows, so the audit rows carry none.
    expect(await auditOf(id)).toEqual([
      ['admin.saved_view.create', null],
      ['admin.saved_view.update', null],
      ['admin.saved_view.delete', null],
    ]);
  });

  test('saved views (P-0701): the list answers the version of each view, which If-Match accepts', async () => {
    const made = await call(ada, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Versioned', query: 'status=open' },
    });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    // Every answer carries the version, equal to its ETag's token.
    expect(made.etag).toBe(`"${String(made.json.version)}"`);
    const versionInList = async () => {
      const list = await call(ada, 'GET', `/saved-views?module=${MODULE}`);
      const view = (list.json.items as { id: string; version: string }[]).find((v) => v.id === id);
      return view!.version;
    };
    const listed = await versionInList();
    expect(listed).toBe(made.json.version as string);

    // Read from the list only (as after a reload): the change is accepted, and so is its new one.
    const changed = await call(ada, 'PATCH', `/saved-views/${id}`, {
      body: { query: 'status=open&order=asc' },
      ifMatch: `"${listed}"`,
    });
    expect(changed.status).toBe(200);
    expect(changed.etag).toBe(`"${String(changed.json.version)}"`);
    const relisted = await versionInList();
    expect(relisted).toBe(changed.json.version as string);
    expect(relisted).not.toBe(listed);

    // The version read before the change is stale: 412 on a change and on a delete.
    for (const method of ['PATCH', 'DELETE'] as const) {
      const res = await call(ada, method, `/saved-views/${id}`, {
        ...(method === 'PATCH' ? { body: { name: 'Stale' } } : {}),
        ifMatch: `"${listed}"`,
      });
      expect(res.status).toBe(412);
    }
    expect(
      (await call(ada, 'DELETE', `/saved-views/${id}`, { ifMatch: `"${relisted}"` })).status,
    ).toBe(204);
  });

  test('saved views: a query or name holding personal data is masked in every audit row', async () => {
    const email = `someone.${run}@example.com`;
    const made = await call(ada, 'POST', '/saved-views', {
      body: { module: MODULE, name: `Find ${email}`, query: `q=${encodeURIComponent(email)}` },
    });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    const changed = await call(ada, 'PATCH', `/saved-views/${id}`, {
      body: { name: `Again ${email}`, query: `q=${email}&status=open` },
      ifMatch: made.etag ?? '',
    });
    expect(changed.status).toBe(200);
    expect(
      (await call(ada, 'DELETE', `/saved-views/${id}`, { ifMatch: changed.etag ?? '' })).status,
    ).toBe(204);
    const rows = (await database.db.execute(sql`
      SELECT action, before::text AS before, after::text AS after FROM admin_audit_log
      WHERE target_type = 'admin_saved_view' AND target_id = ${id} ORDER BY id`)) as unknown as {
      action: string;
      before: string | null;
      after: string | null;
    }[];
    expect(rows.map((row) => row.action)).toEqual([
      'admin.saved_view.create',
      'admin.saved_view.update',
      'admin.saved_view.delete',
    ]);
    const written = JSON.stringify(rows);
    expect(written).not.toContain(email);
    expect(written).not.toContain(encodeURIComponent(email));
    expect(written).not.toContain('someone');
    // The plain fields are still there to read.
    expect(written).toContain(MODULE);
  });

  test('saved views: rejects a leading "?", an unknown module form and member lists', async () => {
    for (const body of [
      { module: MODULE, name: 'a', query: '?x=1' },
      { module: 'members', name: 'a', query: '' },
      { module: MODULE, name: 'a', query: '', member_ids: [crypto.randomUUID()] },
      { module: MODULE, name: '   ', query: '' },
    ]) {
      expect((await call(ada, 'POST', '/saved-views', { body })).status).toBe(422);
    }
  });

  test('sharing (P-0700): the owner stops sharing with null even after losing the role; sharing with it again is refused', async () => {
    const cy = await makeAdmin('cy');
    const team = await role('cyteam');
    await grant(cy.adminId, team);
    const made = await call(cy, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Cy team view', query: 'q=1', shared_role_id: team },
    });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUserRoles)
        .set({ revokedAt: new Date() })
        .where(and(eq(adminUserRoles.adminId, cy.adminId), eq(adminUserRoles.roleId, team))),
    );
    const listed = await call(cy, 'GET', `/saved-views?module=${MODULE}`);
    const own = (
      listed.json.items as { id: string; shared_role_id: string | null; version: string }[]
    ).find((view) => view.id === id);
    expect(own?.shared_role_id).toBe(team);
    const again = await call(cy, 'PATCH', `/saved-views/${id}`, {
      body: { shared_role_id: team, name: 'Renamed' },
      ifMatch: `"${own!.version}"`,
    });
    expect(again.status).toBe(200);
    const stopped = await call(cy, 'PATCH', `/saved-views/${id}`, {
      body: { shared_role_id: null },
      ifMatch: again.etag ?? '',
    });
    expect(stopped.status).toBe(200);
    expect(stopped.json).toMatchObject({ id, shared: false, shared_role_id: null });
    // Sharing it again with the role no longer held is refused, and changes nothing.
    const reshare = await call(cy, 'PATCH', `/saved-views/${id}`, {
      body: { shared_role_id: team },
      ifMatch: stopped.etag ?? '',
    });
    expect(reshare.status).toBe(422);
    expect(reshare.text).toContain('shared_role_id');
  });

  test('sharing (P-0723): a view shows to others only while its owner holds the role; the owner sees share_active and still edits it; a regrant resumes', async () => {
    const owner = await makeAdmin('ev');
    const viewer = await makeAdmin('fa');
    const team = await role('evteam');
    await grant(owner.adminId, team);
    await grant(viewer.adminId, team);
    const made = await call(owner, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Ev team view', query: 'q=1', shared_role_id: team },
    });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ shared_role_id: team, share_active: true });
    const id = made.json.id as string;
    type Listed = { id: string; shared: boolean; share_active: boolean | null; version: string };
    const viewOf = async (who: typeof owner) =>
      ((await call(who, 'GET', `/saved-views?module=${MODULE}`)).json.items as Listed[]).find(
        (view) => view.id === id,
      );
    // The viewer's copy never says whether or with whom it is shared.
    expect(await viewOf(viewer)).toMatchObject({ shared: true, share_active: null });

    // The owner loses the role: the viewer no longer sees it; nothing was written to the view.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUserRoles)
        .set({ revokedAt: new Date() })
        .where(and(eq(adminUserRoles.adminId, owner.adminId), eq(adminUserRoles.roleId, team))),
    );
    expect(await viewOf(viewer)).toBeUndefined();
    const paused = await viewOf(owner);
    expect(paused).toMatchObject({ shared: false, share_active: false });
    expect(paused!.version).toBe(made.json.version as string);
    // The owner still edits it; the stored role stays, still paused.
    const renamed = await call(owner, 'PATCH', `/saved-views/${id}`, {
      body: { name: 'Ev renamed' },
      ifMatch: `"${paused!.version}"`,
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toMatchObject({ shared_role_id: team, share_active: false });
    expect(await viewOf(viewer)).toBeUndefined();

    // The role comes back: shared again, with no write.
    await grant(owner.adminId, team);
    expect(await viewOf(viewer)).toMatchObject({ shared: true, share_active: null });
    expect(await viewOf(owner)).toMatchObject({ share_active: true });

    // A view that is not shared says null.
    const solo = await call(owner, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Ev solo', query: '' },
    });
    expect(solo.json).toMatchObject({ shared_role_id: null, share_active: null });
  });

  test('sharing (GAP-MOD00-85): only with a role held; read-only to viewers; gone when their grant ends', async () => {
    const refused = await call(ada, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'To no one', query: '', shared_role_id: notHeld },
    });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('shared_role_id');

    const made = await call(ada, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'For the team', query: 'q=1', shared_role_id: shared },
    });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    const mine = await call(bo, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Bo private', query: '' },
    });

    // Bo sees it, marked shared, without whom it is shared with; Ada never sees Bo's own.
    const bos = await call(bo, 'GET', `/saved-views?module=${MODULE}`);
    expect(bos.json.items).toEqual([
      expect.objectContaining({ id: mine.json.id, shared: false }),
      expect.objectContaining({ id, shared: true, shared_role_id: null }),
    ]);
    const adas = await call(ada, 'GET', `/saved-views?module=${MODULE}`);
    expect(adas.text).not.toContain(String(mine.json.id));

    // Read-only for Bo: a change or delete is the 404 of an unknown id, and changes nothing.
    for (const [method, body] of [
      ['PATCH', { name: 'Mine now' }],
      ['DELETE', undefined],
    ] as const) {
      const tried = await call(bo, method, `/saved-views/${id}`, {
        ...(body ? { body } : {}),
        ifMatch: made.etag ?? '',
      });
      const unknown = await call(bo, method, `/saved-views/${crypto.randomUUID()}`, {
        ...(body ? { body } : {}),
        ifMatch: made.etag ?? '',
      });
      expect(tried.status).toBe(404);
      expect(tried.json.code).toBe(unknown.json.code);
      expect(tried.text).not.toContain('For the team');
    }
    // Ada's private view never shows in Bo's list.
    const adaPrivate = await call(ada, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Ada private', query: '' },
    });
    const foreign = await call(bo, 'GET', `/saved-views?module=${MODULE}`);
    expect(foreign.text).not.toContain(String(adaPrivate.json.id));
    expect(foreign.text).not.toContain('Ada private');

    // Bo's grant ends: the view is gone from Bo's list at once.
    await withAdminTx(database, (tx) =>
      tx
        .update(adminUserRoles)
        .set({ revokedAt: new Date() })
        .where(and(eq(adminUserRoles.adminId, bo.adminId), eq(adminUserRoles.roleId, shared))),
    );
    const after = await call(bo, 'GET', `/saved-views?module=${MODULE}`);
    expect((after.json.items as { id: string }[]).map((view) => view.id)).toEqual([
      mine.json.id as string,
    ]);
    // An expired grant counts as ended too.
    await grant(bo.adminId, notHeld);
    await withAdminTx(database, (tx) =>
      tx.execute(sql`UPDATE admin_user_roles SET granted_at = now() - interval '2 hours',
        expires_at = now() - interval '1 hour'
        WHERE admin_id = ${bo.adminId}::uuid AND role_id = ${notHeld}::uuid`),
    );
    const late = await call(bo, 'POST', '/saved-views', {
      body: { module: MODULE, name: 'Expired share', query: '', shared_role_id: notHeld },
    });
    expect(late.status).toBe(422);
  });
});
