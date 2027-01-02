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
import {
  withSharedTablesLock,
  lockingSiteQueue,
  SITE_QUEUE_WAIT_MS,
} from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { postgresCmsSettingsStore, registerCmsExecutors } from './index';
import { adminCmsRedirectListRoute } from '@1minitman/contracts/routes';
import { expectContract } from '../../surfaces/contract-response.test-support';

// MOD-15-API-04 (P-0579, TRX-364): A28 site settings and redirects on a real database through
// HTTP. A key is written directly, or for maintenance and emergency numbers through a second
// admin's approval; values follow their schema and rule 14; a redirect fits its code, goes to an
// allowed host and never chains. Settings rows are shared with other suites, so each write here
// puts back the value it found (only the version moves).

const url = process.env.ADMIN_DATABASE_URL;
type Json = Record<string, unknown>;
interface Who {
  adminId: string;
  cookie: string;
}

describe.skipIf(!url)('MOD-15-API-04: A28 site settings and redirects', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let editor: Who;
  let approver: Who;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const reason = 'checked against the site settings rules';

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_cmss_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A28 settings test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `cmss.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Editor',
          displayName: `Cmss ${label}`,
          status: 'active',
          passwordHash: 'synthetic-not-a-real-hash',
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      await tx
        .insert(adminUserRoles)
        .values({ adminId: user!.id, roleId: role!.id, scopeKind: 'global' });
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
    admins.push(adminId);
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerCmsExecutors(access.approvalRegistry);
    editor = await makeAdmin('editor', ['site_settings.manage']);
    approver = await makeAdmin('approver', ['site_settings.manage', 'approvals.decide']);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        cms: { settings: postgresCmsSettingsStore(database) },
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(sql`DELETE FROM redirects WHERE from_path LIKE ${`/cmss-${run}-%`}`);
          await tx.execute(
            sql`DELETE FROM cms_publish_runs WHERE started_by = ANY(${`{${admins.join(',')}}`}::uuid[])`,
          );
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
  });

  const call = (who: Who, method: string, path: string, body?: unknown, etag?: string) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(etag ? { 'if-match': `"${etag}"` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const settingOf = async (key: string) =>
    ((await json(await call(editor, 'GET', '/cms/settings'))).items as Json[]).find(
      (s) => s.key === key,
    )!;
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);

  test(
    'a direct key: written with its tag, a stale tag is 412, a bad value 422',
    lockingSiteQueue('shared', async () => {
      const analytics = await settingOf('analytics');
      expect(analytics).toMatchObject({ approval: false });
      const audits = (await auditOf('analytics')).length;
      const put = await call(
        editor,
        'PUT',
        '/cms/settings/analytics',
        { value: analytics.value, reason },
        String(analytics.etag),
      );
      expect(put.status).toBe(200);
      const after = await json(put);
      expect(after.version).toBe(Number(analytics.version) + 1);
      expect((await auditOf('analytics')).slice(audits)).toEqual(['cms.settings.update']);
      const stale = await call(
        editor,
        'PUT',
        '/cms/settings/analytics',
        { value: analytics.value, reason },
        String(analytics.etag),
      );
      expect(stale.status).toBe(412);
      const bad = await call(
        editor,
        'PUT',
        '/cms/settings/analytics',
        { value: { vendor: 'other' }, reason },
        String(after.etag),
      );
      expect(bad.status).toBe(422);
      const family = await settingOf('family');
      expect(
        (
          await call(
            editor,
            'PUT',
            '/cms/settings/family',
            { value: [], reason },
            String(family.etag),
          )
        ).status,
      ).toBe(422);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'rule 14: maintenance goes to a second admin; one request at a time; the approval writes it',
    lockingSiteQueue('shared', async () => {
      const maintenance = await settingOf('maintenance');
      expect(maintenance).toMatchObject({ approval: true, pending_approval_id: null });
      const asked = await call(
        editor,
        'PUT',
        '/cms/settings/maintenance',
        { value: maintenance.value, reason },
        String(maintenance.etag),
      );
      expect(asked.status).toBe(202);
      const { approval_id } = await json(asked);
      expect((await settingOf('maintenance')).pending_approval_id).toBe(approval_id);
      const again = await call(
        editor,
        'PUT',
        '/cms/settings/maintenance',
        { value: maintenance.value, reason },
        String(maintenance.etag),
      );
      expect(again.status).toBe(409);
      expect((await json(again)).type).toContain('already_requested');
      expect((await settingOf('maintenance')).version).toBe(maintenance.version);

      const approved = await call(
        approver,
        'POST',
        `/approvals/${String(approval_id)}/approve`,
        {},
      );
      expect(approved.status).toBe(200);
      const [row] = await database.db.execute<{ version: number; approval_id: string | null }>(sql`
      SELECT version, approval_id::text AS approval_id FROM site_settings WHERE key = 'maintenance'`);
      expect(row).toEqual({
        version: Number(maintenance.version) + 1,
        approval_id: String(approval_id),
      });
      expect(await auditOf('maintenance')).toEqual(
        expect.arrayContaining(['cms.settings.update.request', 'cms.settings.update']),
      );
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // P-1429 (TRX-1204): the setting holds no number (countries is its source), so one is refused.
  test('rule 14 with P-1429: an emergency number in the setting is refused before any request', async () => {
    const numbers = await settingOf('emergency_numbers');
    const res = await call(
      editor,
      'PUT',
      '/cms/settings/emergency_numbers',
      { value: [{ country: 'NG', number: '112' }], reason },
      String(numbers.etag),
    );
    expect(res.status).toBe(422);
    expect((await settingOf('emergency_numbers')).pending_approval_id).toBeNull();
  });

  test(
    'P-0853 (TRX-627): an applied setting, an approved one and each redirect change queue a site.publish run; a refused or pending change queues none',
    lockingSiteQueue('shared', async () => {
      const runsBy = async (who: Who, entityType: string, entityId?: string) =>
        (
          await database.db.execute<{ entity_id: string; trigger: string; status: string }>(sql`
          SELECT entity_id, trigger, status FROM cms_publish_runs
           WHERE started_by = ${who.adminId}::uuid AND entity_type = ${entityType}
             AND (${entityId ?? null}::text IS NULL OR entity_id = ${entityId ?? null})
           ORDER BY queued_at, id`)
        ).map((row) => ({ ...row }));
      // A direct key: one run when it is written, none for a stale tag.
      const analytics = await settingOf('analytics');
      const before = (await runsBy(editor, 'site_settings', 'analytics')).length;
      const put = await call(
        editor,
        'PUT',
        '/cms/settings/analytics',
        { value: analytics.value, reason },
        String(analytics.etag),
      );
      expect(put.status).toBe(200);
      const stale = await call(
        editor,
        'PUT',
        '/cms/settings/analytics',
        { value: analytics.value, reason },
        String(analytics.etag),
      );
      expect(stale.status).toBe(412);
      expect((await runsBy(editor, 'site_settings', 'analytics')).slice(before)).toEqual([
        { entity_id: 'analytics', trigger: 'settings', status: 'queued' },
      ]);
      // An approval key: nothing while it waits, one run when the approval applies it.
      const maintenance = await settingOf('maintenance');
      const waiting = (await runsBy(editor, 'site_settings', 'maintenance')).length;
      const asked = await call(
        editor,
        'PUT',
        '/cms/settings/maintenance',
        { value: maintenance.value, reason },
        String(maintenance.etag),
      );
      expect(asked.status).toBe(202);
      expect((await runsBy(editor, 'site_settings', 'maintenance')).length).toBe(waiting);
      const { approval_id } = await json(asked);
      expect(
        (await call(approver, 'POST', `/approvals/${String(approval_id)}/approve`, {})).status,
      ).toBe(200);
      expect((await runsBy(editor, 'site_settings', 'maintenance')).slice(waiting)).toEqual([
        { entity_id: 'maintenance', trigger: 'settings', status: 'queued' },
      ]);
      // Redirects: a create, a change and a delete each queue one; a refused create none.
      const path = (x: string) => `/cmss-${run}-q${x}`;
      const made = await json(
        await call(editor, 'POST', '/cms/redirects', {
          reason,
          from_path: path('a'),
          to_target: path('b'),
          code: 301,
        }),
      );
      const refused = await call(editor, 'POST', '/cms/redirects', {
        reason,
        from_path: path('x'),
        to_target: 'https://evil1minitman.com',
        code: 302,
      });
      expect(refused.status).toBe(422);
      const changed = await json(
        await call(
          editor,
          'PATCH',
          `/cms/redirects/${String(made.id)}`,
          { code: 302, reason },
          String(made.etag),
        ),
      );
      expect(
        (
          await call(
            editor,
            'DELETE',
            `/cms/redirects/${String(made.id)}`,
            { reason },
            String(changed.etag),
          )
        ).status,
      ).toBe(204);
      expect(await runsBy(editor, 'redirects', String(made.id))).toEqual(
        Array.from({ length: 3 }, () => ({
          entity_id: String(made.id),
          trigger: 'settings',
          status: 'queued',
        })),
      );
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'P-1084 (TRX-860): changing the website locales queues a site rebuild, so the built locale set follows',
    lockingSiteQueue('shared', async () => {
      const queuedFor = async () =>
        (
          await database.db.execute<{ trigger: string; status: string }>(sql`
          SELECT trigger, status FROM cms_publish_runs
           WHERE started_by = ${editor.adminId}::uuid AND entity_type = 'site_settings'
             AND entity_id = 'locales'
           ORDER BY queued_at, id`)
        ).map((row) => ({ ...row }));
      const locales = await settingOf('locales');
      const before = (await queuedFor()).length;
      const original = locales.value as string[];
      const changed = original.includes('fr')
        ? original.filter((code) => code !== 'fr')
        : [...original, 'fr'];
      const put = await call(
        editor,
        'PUT',
        '/cms/settings/locales',
        { value: changed, reason },
        String(locales.etag),
      );
      expect(put.status).toBe(200);
      const written = await json(put);
      expect(written.value).toEqual(changed);
      // Put back as it was: that change is rebuilt too.
      const back = await call(
        editor,
        'PUT',
        '/cms/settings/locales',
        { value: original, reason },
        String(written.etag),
      );
      expect(back.status).toBe(200);
      expect((await queuedFor()).slice(before)).toEqual([
        { trigger: 'settings', status: 'queued' },
        { trigger: 'settings', status: 'queued' },
      ]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  test(
    'redirects: create, change, delete; allowed hosts only; no chain; a 410 has no target',
    lockingSiteQueue('shared', async () => {
      const path = (s: string) => `/cmss-${run}-${s}`;
      const create = (body: Json) => call(editor, 'POST', '/cms/redirects', { reason, ...body });
      const made = await create({ from_path: path('a'), to_target: path('b'), code: 301 });
      expect(made.status).toBe(201);
      const a = await json(made);
      // The list, against its contract (the contract freeze needs every built operation requested
      // with its full path; merge-up of #574).
      const listed = (await expectContract(
        adminCmsRedirectListRoute,
        await call(editor, 'GET', '/cms/redirects'),
        200,
      )) as { items: Json[] };
      expect(listed.items.some((row) => row.id === a.id)).toBe(true);
      expect(
        (
          await create({
            from_path: path('s'),
            to_target: 'https://status.1minitman.com',
            code: 302,
          })
        ).status,
      ).toBe(201);
      expect(
        (await create({ from_path: path('x'), to_target: 'https://evil1minitman.com', code: 302 }))
          .status,
      ).toBe(422);
      expect((await create({ from_path: path('g'), to_target: '/x', code: 410 })).status).toBe(422);
      expect((await create({ from_path: path('g'), to_target: null, code: 410 })).status).toBe(201);
      // A chain: the target of a is itself redirected.
      const chain = await create({ from_path: path('b'), to_target: path('c'), code: 301 });
      expect(chain.status).toBe(409);
      expect((await create({ from_path: path('a'), to_target: path('d'), code: 301 })).status).toBe(
        409,
      );

      const changed = await call(
        editor,
        'PATCH',
        `/cms/redirects/${String(a.id)}`,
        { code: 302, reason },
        String(a.etag),
      );
      expect(changed.status).toBe(200);
      const b = await json(changed);
      expect(b.code).toBe(302);
      expect(
        (
          await call(
            editor,
            'PATCH',
            `/cms/redirects/${String(a.id)}`,
            { code: 301, reason },
            String(a.etag),
          )
        ).status,
      ).toBe(412);
      expect(
        (await call(editor, 'DELETE', `/cms/redirects/${String(a.id)}`, { reason }, String(b.etag)))
          .status,
      ).toBe(204);
      expect(await auditOf(String(a.id))).toEqual([
        'cms.redirect.create',
        'cms.redirect.update',
        'cms.redirect.delete',
      ]);
    }),
    SITE_QUEUE_WAIT_MS,
  );

  // #574: redirects that share the boundary row's created_at (one transaction's now(), or the
  // same millisecond) are each listed once across pages; a cursor keeps the microseconds.
  test(
    'a redirect cursor skips no row tied with the page boundary, and repeats none',
    lockingSiteQueue('shared', async () => {
      const made: string[] = [];
      for (const name of ['t1', 't2', 't3']) {
        const res = await call(editor, 'POST', '/cms/redirects', {
          reason,
          from_path: `/cmss-${run}-${name}`,
          to_target: `/cmss-${run}-${name}-to`,
          code: 301,
        });
        expect(res.status).toBe(201);
        made.push(String((await json(res)).id));
      }
      const ids = sql`${`{${made.join(',')}}`}::uuid[]`;
      // Far in the future, so these three are the newest rows: two equal, one in the same ms.
      await withAdminTx(database, (tx) =>
        tx.execute(sql`
        UPDATE redirects SET created_at = CASE id
            WHEN ${made[2]}::uuid THEN '2999-01-01 00:00:00.123789+00'::timestamptz
            ELSE '2999-01-01 00:00:00.123456+00'::timestamptz END
         WHERE id = ANY(${ids})`),
      );
      const store = postgresCmsSettingsStore(database);
      const seen: string[] = [];
      let after: { createdAt: string; id: string } | undefined;
      for (let page = 0; page < 3; page += 1) {
        const result = await store.listRedirects({ limit: 1, ...(after ? { after } : {}) });
        seen.push(...result.items.map((row) => String(row.id)));
        const cursor = JSON.parse(
          Buffer.from(result.nextCursor!, 'base64url').toString('utf8'),
        ) as {
          v: [string, string];
        };
        after = { createdAt: cursor.v[0], id: cursor.v[1] };
      }
      expect(seen.sort()).toEqual([...made].sort());
      // A forged cursor is a validation problem, never a 500 from the timestamptz cast.
      const forged = Buffer.from(JSON.stringify({ l: 'redirects', v: ['soon', made[0]] })).toString(
        'base64url',
      );
      expect((await call(editor, 'GET', `/cms/redirects?cursor=${forged}`)).status).toBe(422);
    }),
    SITE_QUEUE_WAIT_MS,
  );
});
