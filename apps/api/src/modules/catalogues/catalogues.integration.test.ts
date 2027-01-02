import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  TEST_CATALOGUE_KEY_PREFIX,
  withSharedTablesLock,
  lockingSiteQueue,
  SITE_QUEUE_WAIT_MS,
} from '@1minitman/db/test-support';
import {
  adminAuditLog,
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { createAdminGuards, createMemberGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import {
  CATALOGUES,
  contentEtag,
  createCatalogueRepository,
  createMemberOptionsSource,
  registerCatalogueExecutors,
} from './index';

// MOD-02-API-07 on PostgreSQL: the admin catalogue routes (rule 18; GAP-MOD02-16 decisions 1, 6
// and 7), the three approval executors on the MOD-01 engine, and `GET /v1/options/{type}`
// (decisions 2–5). Rows this file creates carry the run id and are removed afterwards; the one
// seeded row it changes (`pcm` as an app locale) is put back.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;

describe.skipIf(!adminUrl || !memberUrl)('the catalogue API on PostgreSQL', () => {
  let database: Database;
  let memberDatabase: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  let unwiredApp: ReturnType<typeof createApp>;
  /** P-1176: queuing the site build fails, as a database error would. */
  let failingQueueApp: ReturnType<typeof createApp>;
  let memberStatus: 'active' | 'onboarding' | 'suspended' = 'active';
  const run = crypto.randomUUID().slice(0, 8);
  /** Digits as letters, for keys and codes that take letters only. */
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  // Markers from the db test support, so the db seeds test leaves these rows out (P-0185).
  const promptKey = `${TEST_CATALOGUE_KEY_PREFIX}${run}`;
  const reasonKey = `${TEST_CATALOGUE_KEY_PREFIX}${run}`;
  const optionKey = `${TEST_CATALOGUE_KEY_PREFIX}${run}`;
  // ISO 639 local use (qaa–qtz): `letters` holds only a–j, so the second letter stays in range.
  const languageCode = `q${letters.slice(0, 2)}-${letters.slice(2, 4).toUpperCase()}`;
  const admins: string[] = [];
  const roleIds: string[] = [];

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let editor: Who;
  let ruler: Who;
  let decider: Who;
  let bare: Who;

  const role = async (key: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({
          key: `c_${key}_${letters}`,
          name: `Test ${key}`,
          description: 'catalogue test role',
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
          fullName: 'Synthetic Catalogue Admin',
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
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, issued.sessionId)),
    );
    admins.push(adminId);
    const cookie =
      sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0] ?? '';
    return { adminId, sessionId: issued.sessionId, cookie };
  };

  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'catalogues-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    memberDatabase = createDatabase({
      url: memberUrl ?? '',
      surface: 'member',
      appEnv: 'local',
      max: 2,
    });
    access = createAdminAccess({ appEnv: 'local', database });
    registerCatalogueExecutors(access.approvalRegistry);
    editor = await makeAdmin('editor', await role('edits', ['catalogues.manage']));
    ruler = await makeAdmin(
      'ruler',
      await role('rules', ['catalogues.manage', 'abuse_rules.manage', 'config.markets']),
    );
    decider = await makeAdmin(
      'decider',
      await role('decides', ['approvals.decide', 'abuse_rules.manage', 'config.markets']),
    );
    bare = await makeAdmin('bare');
    const base = testAppDeps();
    const memberGuards = createMemberGuards({
      tokens: {
        verify: (token) =>
          Promise.resolve(
            token === 'member-token'
              ? {
                  memberId: '01900000-0000-7000-8000-000000000001',
                  sessionId: '01900000-0000-7000-8000-000000000002',
                  clientKind: 'app',
                }
              : null,
          ),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(false) },
      accountStatus: { statusOf: () => Promise.resolve(memberStatus) },
    });
    const auth = { member: memberGuards, admin: createAdminGuards(access.ports) };
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth,
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        catalogues: {
          repository: createCatalogueRepository(database),
          memberOptions: createMemberOptionsSource(memberDatabase),
        },
      },
    });
    unwiredApp = createApp({ ...base, surfaces: { ...base.surfaces, auth } });
    failingQueueApp = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth,
        catalogues: {
          repository: createCatalogueRepository(database, {
            queueSiteBuild: () => Promise.reject(new Error('the publish queue is unavailable')),
          }),
          memberOptions: createMemberOptionsSource(memberDatabase),
        },
      },
    });
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`DELETE FROM prompts WHERE key = ${promptKey}`);
      await tx.execute(sql`DELETE FROM report_reasons WHERE key = ${reasonKey}`);
      await tx.execute(sql`DELETE FROM options WHERE key = ${optionKey}`);
      await tx.execute(sql`DELETE FROM languages WHERE code = ${languageCode}`);
      // P-1176: the site builds the language changes below queued (never picked up here).
      await tx.execute(sql`
        DELETE FROM cms_publish_runs
         WHERE entity_type = 'languages' AND started_by = ANY(${`{${admins.join(',')}}`}::uuid[])`);
      await tx.execute(sql`UPDATE languages SET is_app_locale = true WHERE code = 'pcm'`);
      await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, roleIds));
      await tx.delete(adminRolePermissions).where(inArray(adminRolePermissions.roleId, roleIds));
      await tx.delete(adminRoles).where(inArray(adminRoles.id, roleIds));
      await tx
        .update(adminSessions)
        .set({ revokedAt: new Date(), revokeReason: 'test_cleanup' })
        .where(and(inArray(adminSessions.adminId, admins), isNull(adminSessions.revokedAt)));
    });
    await Promise.all([database.close(), memberDatabase.close()]);
  });

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    target = app,
  ) =>
    target.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const reason = 'a synthetic catalogue change for the test';
  const lastAudit = async (targetId: string) => {
    const [row] = await database.db
      .select({
        action: adminAuditLog.action,
        permissionKey: adminAuditLog.permissionKey,
        reason: adminAuditLog.reason,
      })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.targetId, targetId))
      .orderBy(desc(adminAuditLog.chainSeq))
      .limit(1);
    return row;
  };
  /** P-1176 (GAP-MOD15-36): the site builds a language's changes queued, oldest first. */
  const siteRuns = async (code: string) =>
    (
      await database.db.execute<{ trigger: string; status: string; started_by: string | null }>(sql`
        SELECT trigger, status, started_by::text AS started_by FROM cms_publish_runs
         WHERE entity_type = 'languages' AND entity_id = ${code}
           AND started_by = ANY(${`{${admins.join(',')}}`}::uuid[])
         ORDER BY queued_at, id`)
    ).map((row) => ({ ...row }));
  const approve = async (approvalId: string) => {
    const result = await access.approvals.approve(actor(decider), approvalId, null);
    expect(result.ok).toBe(true);
  };

  describe('admin catalogue routes', () => {
    let promptId = 0;
    let promptEtag = '';

    test('create needs catalogues.manage, answers 201 with the ETag and audits .create', async () => {
      const body = {
        key: promptKey,
        text_key: `prompt.${promptKey}`,
        allows_text: true,
        allows_voice: false,
        sort: 900,
        reason,
      };
      expect((await call(bare, 'POST', '/catalogues/prompts', body)).status).toBe(403);
      const res = await call(editor, 'POST', '/catalogues/prompts', body);
      expect(res.status).toBe(201);
      const row = await json(res);
      promptId = row.id as number;
      promptEtag = row.etag as string;
      expect(res.headers.get('etag')).toBe(`"${promptEtag}"`);
      expect(row).toMatchObject({ key: promptKey, is_active: true });
      expect(await lastAudit(String(promptId))).toEqual({
        action: 'catalogue.prompt.create',
        permissionKey: 'catalogues.manage',
        reason,
      });
    });

    test('a taken key is 409 duplicate', async () => {
      const res = await call(editor, 'POST', '/catalogues/prompts', {
        key: promptKey,
        text_key: 'prompt.other',
        allows_text: true,
        allows_voice: true,
        sort: 1,
        reason,
      });
      expect(res.status).toBe(409);
      expect((await json(res)).reason).toBe('duplicate');
    });

    test('a label is a key: a sentence is 422 (decision 6)', async () => {
      const res = await call(editor, 'POST', '/catalogues/prompts', {
        key: `${promptKey}x`,
        text_key: 'Tell me about yourself',
        allows_text: true,
        allows_voice: true,
        sort: 1,
        reason,
      });
      expect(res.status).toBe(422);
    });

    test('list and get carry the same content ETag', async () => {
      const list = await json(await call(editor, 'GET', '/catalogues/prompts'));
      const item = (list.items as Record<string, unknown>[]).find((row) => row.id === promptId);
      expect(item?.etag).toBe(promptEtag);
      const res = await call(editor, 'GET', `/catalogues/prompts/${promptId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('etag')).toBe(`"${promptEtag}"`);
      expect((await call(editor, 'GET', '/catalogues/prompts/32000')).status).toBe(404);
    });

    test('PATCH needs If-Match (428), a stale one is 412, the current one changes the row', async () => {
      const path = `/catalogues/prompts/${promptId}`;
      expect((await call(editor, 'PATCH', path, { sort: 901, reason })).status).toBe(428);
      const stale = await call(
        editor,
        'PATCH',
        path,
        { sort: 901, reason },
        {
          'if-match': '"0000000000000000"',
        },
      );
      expect(stale.status).toBe(412);
      const res = await call(
        editor,
        'PATCH',
        path,
        { sort: 901, reason },
        {
          'if-match': `"${promptEtag}"`,
        },
      );
      expect(res.status).toBe(200);
      const row = await json(res);
      expect(row.sort).toBe(901);
      expect(row.etag).not.toBe(promptEtag);
      expect(res.headers.get('etag')).toBe(`"${row.etag as string}"`);
      expect((await lastAudit(String(promptId)))?.action).toBe('catalogue.prompt.update');
      // The old ETag no longer matches.
      const again = await call(
        editor,
        'PATCH',
        path,
        { sort: 902, reason },
        {
          'if-match': `"${promptEtag}"`,
        },
      );
      expect(again.status).toBe(412);
      promptEtag = row.etag as string;
    });

    test('is_active false deactivates (no DELETE) and audits .deactivate', async () => {
      const path = `/catalogues/prompts/${promptId}`;
      const res = await call(
        editor,
        'PATCH',
        path,
        { is_active: false, reason },
        {
          'if-match': `"${promptEtag}"`,
        },
      );
      expect(res.status).toBe(200);
      expect((await json(res)).is_active).toBe(false);
      expect((await lastAudit(String(promptId)))?.action).toBe('catalogue.prompt.deactivate');
      expect((await call(editor, 'DELETE', path)).status).toBe(404);
    });

    test('an edit of a column no write can change leaves the ETag alone (decision 1)', async () => {
      const before = (await json(await call(editor, 'GET', `/catalogues/prompts/${promptId}`)))
        .etag;
      await withAdminTx(database, (tx) =>
        tx.execute(
          sql`UPDATE prompts SET created_at = now() - interval '1 day' WHERE id = ${promptId}`,
        ),
      );
      const after = (await json(await call(editor, 'GET', `/catalogues/prompts/${promptId}`))).etag;
      expect(after).toBe(before);
    });

    test('a PATCH must name a field, and only fields of its type', async () => {
      const path = `/catalogues/prompts/${promptId}`;
      const headers = { 'if-match': `"${promptEtag}"` };
      expect((await call(editor, 'PATCH', path, { reason }, headers)).status).toBe(422);
      expect((await call(editor, 'PATCH', path, { key: 'renamed', reason }, headers)).status).toBe(
        422,
      );
    });

    test('a message effect is never below CLASSIC (rule 18)', async () => {
      const res = await call(
        editor,
        'PATCH',
        '/catalogues/effects/confetti',
        {
          min_role: 'ACTIVE',
          reason,
        },
        { 'if-match': '"0000000000000000"' },
      );
      expect(res.status).toBe(422);
    });

    test('an option goes into an existing set; option sets are read-only', async () => {
      const sets = await json(await call(editor, 'GET', '/catalogues/option-sets'));
      const setKey = (sets.items as { key: string }[])[0]?.key ?? '';
      expect(setKey).not.toBe('');
      const body = { key: optionKey, label_key: `option.${optionKey}`, sort: 999, reason };
      const missing = await call(editor, 'POST', '/catalogues/options', {
        ...body,
        set_key: 'no_such_set',
      });
      expect(missing.status).toBe(422);
      const res = await call(editor, 'POST', '/catalogues/options', { ...body, set_key: setKey });
      expect(res.status).toBe(201);
      const listed = await json(await call(editor, 'GET', `/catalogues/options?set_key=${setKey}`));
      const items = listed.items as { set_key: string; key: string }[];
      expect(items.every((item) => item.set_key === setKey)).toBe(true);
      expect(items.some((item) => item.key === optionKey)).toBe(true);
      expect((await call(editor, 'POST', '/catalogues/option-sets', { reason })).status).toBe(404);
    });

    test('without wiring, every catalogue route answers 503', async () => {
      const res = await call(editor, 'GET', '/catalogues/prompts', undefined, {}, unwiredApp);
      expect(res.status).toBe(503);
    });
  });

  describe('report reasons through approval (abuse_rules.manage)', () => {
    let etag = '';

    test('create is a 202 request; approved, the row exists and the change is audited', async () => {
      const body = {
        key: reasonKey,
        label_key: `report.reason.${reasonKey}`,
        severity: 3,
        sla_minutes: 240,
        human_within_1h: false,
        sort: 990,
        reason,
      };
      expect((await call(editor, 'POST', '/catalogues/report-reasons', body)).status).toBe(403);
      const res = await call(ruler, 'POST', '/catalogues/report-reasons', body);
      expect(res.status).toBe(202);
      const accepted = await json(res);
      expect(accepted.status).toBe('pending');
      const [none] = (await database.db.execute(
        sql`SELECT 1 FROM report_reasons WHERE key = ${reasonKey}`,
      )) as unknown as unknown[];
      expect(none).toBeUndefined();
      const approvalId = accepted.approval_id as string;
      await approve(approvalId);
      const row = await json(await call(editor, 'GET', `/catalogues/report-reasons/${reasonKey}`));
      expect(row).toMatchObject({ severity: 3, sla_minutes: 240, is_active: true });
      etag = row.etag as string;
      // A create has no target when asked: its rows carry the approval's id instead.
      const actions = await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.approvalId, approvalId));
      expect(actions.map((entry) => entry.action)).toContain('report_reason.create');
      // Executed, the request names the reason by its key, as its audit row does (TRX-178).
      const [named] = (await database.db.execute(
        sql`SELECT a.target_id AS approval,
                   (SELECT l.target_id FROM admin_audit_log l
                     WHERE l.approval_id = a.id AND l.action = 'report_reason.create') AS audit
              FROM admin_approvals a WHERE a.id = ${approvalId}::uuid`,
      )) as unknown as { approval: string | null; audit: string | null }[];
      expect(named).toEqual({ approval: reasonKey, audit: reasonKey });
    });

    test('a second create of the same key is refused when decided (duplicate)', async () => {
      const result = await access.approvals.request(actor(ruler), {
        action: 'report_reason.create',
        targetId: null,
        change: {
          key: reasonKey,
          label_key: 'report.reason.again',
          severity: 1,
          sla_minutes: 60,
          human_within_1h: true,
          sort: 1,
        },
        reason,
      });
      expect(result).toMatchObject({ ok: false, code: 'duplicate' });
    });

    test('label, sort and is_active are direct under catalogues.manage', async () => {
      const res = await call(
        editor,
        'PATCH',
        `/catalogues/report-reasons/${reasonKey}`,
        {
          sort: 991,
          reason,
        },
        { 'if-match': `"${etag}"` },
      );
      expect(res.status).toBe(200);
      etag = (await json(res)).etag as string;
      expect(await lastAudit(reasonKey)).toMatchObject({
        action: 'catalogue.report_reason.update',
        permissionKey: 'catalogues.manage',
      });
    });

    test('severity, SLA and the one-hour rule need abuse_rules.manage and approval', async () => {
      const path = `/catalogues/report-reasons/${reasonKey}`;
      const headers = { 'if-match': `"${etag}"` };
      expect((await call(editor, 'PATCH', path, { severity: 5, reason }, headers)).status).toBe(
        403,
      );
      const mixed = await call(ruler, 'PATCH', path, { severity: 5, sort: 1, reason }, headers);
      expect(mixed.status).toBe(422);
      const stale = await call(
        ruler,
        'PATCH',
        path,
        { severity: 5, reason },
        {
          'if-match': '"0000000000000000"',
        },
      );
      expect(stale.status).toBe(412);
      const res = await call(
        ruler,
        'PATCH',
        path,
        { severity: 5, human_within_1h: true, reason },
        headers,
      );
      expect(res.status).toBe(202);
      await approve((await json(res)).approval_id as string);
      const row = await json(await call(editor, 'GET', path));
      expect(row).toMatchObject({
        severity: 5,
        human_within_1h: true,
        sla_minutes: 240,
        sort: 991,
      });
      expect((await lastAudit(reasonKey))?.action).toBe('report_reason.update');
    });

    test('an unknown reason is refused at request time', async () => {
      const res = await call(
        ruler,
        'PATCH',
        '/catalogues/report-reasons/no_such_reason',
        {
          severity: 2,
          reason,
        },
        { 'if-match': '"0000000000000000"' },
      );
      expect(res.status).toBe(404);
    });
  });

  describe('languages (TRX-027)', () => {
    test('a new language is created as a non-app language and takes direct edits', async () => {
      const res = await call(editor, 'POST', '/catalogues/languages', {
        code: languageCode,
        name_key: `language.${letters}`,
        native_name: 'Synthetic',
        aliases: ['Test tongue'],
        reason,
      });
      expect(res.status).toBe(201);
      const row = await json(res);
      expect(row.is_app_locale).toBe(false);
      const patched = await call(
        editor,
        'PATCH',
        `/catalogues/languages/${languageCode}`,
        {
          popularity: 7,
          aliases: [],
          reason,
        },
        { 'if-match': `"${row.etag as string}"` },
      );
      expect(patched.status).toBe(200);
      expect(await json(patched)).toMatchObject({ popularity: 7, aliases: [] });
      expect((await lastAudit(languageCode))?.action).toBe('catalogue.language.update');
      // P-1176: the site does not show this language, so neither change queues a build.
      expect(await siteRuns(languageCode)).toEqual([]);
    });

    test('P-1176 (GAP-MOD15-36): a change to the same values queues no site build and is audited as before', async () => {
      const row = await json(await call(editor, 'GET', `/catalogues/languages/${languageCode}`));
      const res = await call(
        editor,
        'PATCH',
        `/catalogues/languages/${languageCode}`,
        { popularity: row.popularity, reason },
        { 'if-match': `"${row.etag as string}"` },
      );
      expect(res.status).toBe(200);
      expect((await json(res)).etag).toBe(row.etag);
      expect(await lastAudit(languageCode)).toEqual({
        action: 'catalogue.language.update',
        permissionKey: 'catalogues.manage',
        reason,
      });
      expect(await siteRuns(languageCode)).toEqual([]);
    });

    test('P-1176 (GAP-MOD15-36): when the site build cannot be queued, the change fails and is not kept or audited, as a CMS edit', async () => {
      const row = await json(await call(editor, 'GET', `/catalogues/languages/${languageCode}`));
      const auditBefore = await database.db.execute(
        sql`SELECT count(*)::int AS n FROM admin_audit_log WHERE target_id = ${languageCode}`,
      );
      const res = await call(
        editor,
        'PATCH',
        `/catalogues/languages/${languageCode}`,
        { popularity: Number(row.popularity) + 1, reason },
        { 'if-match': `"${row.etag as string}"` },
        failingQueueApp,
      );
      expect(res.status).toBe(500);
      const now = await json(await call(editor, 'GET', `/catalogues/languages/${languageCode}`));
      expect(now.popularity).toBe(row.popularity);
      expect(now.etag).toBe(row.etag);
      const auditAfter = await database.db.execute(
        sql`SELECT count(*)::int AS n FROM admin_audit_log WHERE target_id = ${languageCode}`,
      );
      expect(auditAfter).toEqual(auditBefore);
      expect(await siteRuns(languageCode)).toEqual([]);
    });

    test(
      'P-1176 (GAP-MOD15-36): a language the site lists queues one site build per change that reaches the site',
      lockingSiteQueue('shared', async () => {
        // The website lists the test language for this test only (put back after), so its
        // catalogue changes reach `GET /public/v1/config` `locales`.
        const [setting] = await database.db.execute<{ value: unknown }>(
          sql`SELECT value FROM site_settings WHERE key = 'locales'`,
        );
        const original = JSON.stringify(setting?.value ?? []);
        const patch = async (body: Record<string, unknown>) => {
          const row = await json(
            await call(editor, 'GET', `/catalogues/languages/${languageCode}`),
          );
          const res = await call(
            editor,
            'PATCH',
            `/catalogues/languages/${languageCode}`,
            { ...body, reason },
            { 'if-match': `"${row.etag as string}"` },
          );
          expect(res.status).toBe(200);
        };
        const queued = { trigger: 'settings', status: 'queued', started_by: editor.adminId };
        await withAdminTx(database, (tx) =>
          tx.execute(sql`
          UPDATE site_settings SET value = value || ${JSON.stringify([languageCode])}::jsonb
           WHERE key = 'locales'`),
        );
        try {
          await patch({ is_active: false });
          expect(await siteRuns(languageCode)).toEqual([queued]);
          expect((await lastAudit(languageCode))?.action).toBe('catalogue.language.deactivate');
          await patch({ is_active: true });
          // Each change is its own queued run; site.publish builds once for all of them.
          expect(await siteRuns(languageCode)).toEqual([queued, queued]);
          // Aliases and popularity do not reach a listed language's entry.
          await patch({ aliases: ['Another name'], popularity: 8 });
          expect(await siteRuns(languageCode)).toEqual([queued, queued]);
          expect((await lastAudit(languageCode))?.action).toBe('catalogue.language.update');
        } finally {
          await withAdminTx(database, (tx) =>
            tx.execute(sql`
            UPDATE site_settings SET value = ${original}::jsonb WHERE key = 'locales'`),
          );
        }
      }),
      SITE_QUEUE_WAIT_MS,
    );

    test('an app language takes no catalogue edit (409)', async () => {
      const en = await json(await call(editor, 'GET', '/catalogues/languages/en'));
      const res = await call(
        editor,
        'PATCH',
        '/catalogues/languages/en',
        {
          popularity: 1,
          reason,
        },
        { 'if-match': `"${en.etag as string}"` },
      );
      expect(res.status).toBe(409);
      expect((await json(res)).reason).toBe('illegal_state');
    });

    test(
      'is_app_locale: only en, pcm, fr; never en off; through approval',
      lockingSiteQueue('shared', async () => {
        const ask = async (code: string, value: boolean) => {
          const row = await json(await call(editor, 'GET', `/catalogues/languages/${code}`));
          return call(
            ruler,
            'PATCH',
            `/catalogues/languages/${code}`,
            {
              is_app_locale: value,
              reason,
            },
            { 'if-match': `"${row.etag as string}"` },
          );
        };
        expect((await ask(languageCode, true)).status).toBe(422);
        expect((await ask('en', false)).status).toBe(409);
        // `pcm` is a seeded row: the db seeds test reads the app locales under the same lock, so it
        // never sees the moment `pcm` is off (P-0185).
        await withSharedTablesLock(async () => {
          const res = await ask('pcm', false);
          expect(res.status).toBe(202);
          await approve((await json(res)).approval_id as string);
          const pcm = await json(await call(editor, 'GET', '/catalogues/languages/pcm'));
          expect(pcm.is_app_locale).toBe(false);
          expect((await lastAudit('pcm'))?.action).toBe('language.app_locale.update');
          // P-1176 (GAP-MOD15-36): the approved change queues a site build only when it changes
          // pcm's entry in the public config. While `site_settings.locales` lists pcm (the seed),
          // the entry is the same either way, so none is queued; otherwise one per applied change.
          const [setting] = await database.db.execute<{ listed: boolean }>(sql`
          SELECT coalesce(value ? 'pcm', false) AS listed FROM site_settings WHERE key = 'locales'`);
          const queued = { trigger: 'settings', status: 'queued', started_by: ruler.adminId };
          const runs = (n: number) =>
            setting?.listed ? [] : Array.from({ length: n }, () => queued);
          expect(await siteRuns('pcm')).toEqual(runs(1));
          const back = await ask('pcm', true);
          expect(back.status).toBe(202);
          // Asking queues nothing; the approved change may.
          expect(await siteRuns('pcm')).toEqual(runs(1));
          await approve((await json(back)).approval_id as string);
          expect(
            (await json(await call(editor, 'GET', '/catalogues/languages/pcm'))).is_app_locale,
          ).toBe(true);
          expect(await siteRuns('pcm')).toEqual(runs(2));
        }, adminUrl);
      }),
      SITE_QUEUE_WAIT_MS,
    );
  });

  describe('languages under markets (GAP-MOD02-30)', () => {
    const base = '/config/markets/languages';
    let markets: Who;
    beforeAll(async () => {
      markets = await makeAdmin('markets', await role('markets', ['config.markets']));
    });
    const etagOf = async (code: string) =>
      (await call(markets, 'GET', `${base}/${code}`)).headers.get('etag') ?? '';
    const ask = async (code: string, body: Record<string, unknown>, etag?: string) =>
      call(markets, 'PATCH', `${base}/${code}`, body, {
        'if-match': etag ?? (await etagOf(code)),
      });

    test('the same rows as the catalogue, under config.markets only', async () => {
      const list = await json(await call(markets, 'GET', base));
      const items = list.items as { code: string; etag: string }[];
      const catalogue = (await json(await call(editor, 'GET', '/catalogues/languages'))).items as {
        code: string;
        etag: string;
      }[];
      expect(items).toEqual(catalogue);
      expect(items.map((item) => item.code)).toContain('en');
      const one = await call(markets, 'GET', `${base}/pcm`);
      expect(one.status).toBe(200);
      expect(one.headers.get('etag')).toBe(
        (await call(editor, 'GET', '/catalogues/languages/pcm')).headers.get('etag'),
      );
      expect((await call(markets, 'GET', `${base}/zz`)).status).toBe(404);
      expect((await call(markets, 'GET', `${base}/EN`)).status).toBe(422);
      expect((await call(editor, 'GET', base)).status).toBe(403);
      expect((await call(markets, 'GET', '/catalogues/languages')).status).toBe(403);
      expect((await call(bare, 'GET', `${base}/en`)).status).toBe(403);
    });

    test(
      'only is_app_locale, with If-Match, through the catalogue approval',
      lockingSiteQueue('shared', async () => {
        const path = `${base}/pcm`;
        expect((await call(markets, 'PATCH', path, { is_app_locale: false, reason })).status).toBe(
          428,
        );
        expect((await ask('pcm', { is_app_locale: false, reason }, '"stale"')).status).toBe(412);
        expect((await ask('pcm', { is_app_locale: false, aliases: [], reason })).status).toBe(422);
        expect((await ask('pcm', { reason })).status).toBe(422);
        expect((await ask('en', { is_app_locale: false, reason })).status).toBe(409);
        expect((await ask(languageCode, { is_app_locale: true, reason })).status).toBe(422);
        expect((await ask('zz', { is_app_locale: true, reason }, '"x"')).status).toBe(404);
        // `pcm` is seeded: off and on again under the lock the db seeds test reads it under.
        await withSharedTablesLock(async () => {
          const res = await ask('pcm', { is_app_locale: false, reason });
          expect(res.status).toBe(202);
          await approve((await json(res)).approval_id as string);
          expect((await json(await call(markets, 'GET', path))).is_app_locale).toBe(false);
          expect(await lastAudit('pcm')).toMatchObject({
            action: 'language.app_locale.update',
            permissionKey: 'config.markets',
          });
          const back = await ask('pcm', { is_app_locale: true, reason });
          expect(back.status).toBe(202);
          await approve((await json(back)).approval_id as string);
          expect((await json(await call(markets, 'GET', path))).is_app_locale).toBe(true);
        }, adminUrl);
        // There is no create here: a new language is added in the catalogue (TRX-027).
        expect((await call(markets, 'POST', base, { code: 'xx', reason })).status).toBe(404);
      }),
      SITE_QUEUE_WAIT_MS,
    );

    test('without wiring, the markets face answers 503', async () => {
      expect((await call(markets, 'GET', base, undefined, {}, unwiredApp)).status).toBe(503);
    });
  });

  describe('GET /v1/options/{type} (decisions 2–5)', () => {
    const get = (path: string, token = 'member-token', target = app) =>
      target.request(`/v1/options/${path}`, { headers: { authorization: `Bearer ${token}` } });

    test('a member token is required', async () => {
      expect((await get('languages', 'wrong')).status).toBe(401);
    });

    test('sign-up reads the lists; a suspended account does not (GAP-MOD03-62)', async () => {
      try {
        memberStatus = 'onboarding';
        expect((await get('languages')).status).toBe(200);
        memberStatus = 'suspended';
        expect((await get('languages')).status).toBe(403);
      } finally {
        memberStatus = 'active';
      }
    });

    test('languages: active only, popularity then code, no admin fields', async () => {
      const res = await get('languages?limit=100');
      expect(res.status).toBe(200);
      const page = await json(res);
      const items = page.items as Record<string, unknown>[];
      const [active] = (await database.db.execute(
        sql`SELECT count(*)::int AS n FROM languages WHERE is_active`,
      )) as unknown as { n: number }[];
      expect(items.length).toBe(Math.min(active?.n ?? 0, 100));
      expect(items[0]).not.toHaveProperty('popularity');
      expect(items[0]).not.toHaveProperty('etag');
      expect(page.type).toBe('languages');
      expect(page.prev_cursor).toBeNull();
    });

    test('pages join up through the cursor', async () => {
      const all = (await json(await get('cities?limit=100'))).items as { id: number }[];
      const first = await json(await get('cities?limit=25'));
      expect((first.items as unknown[]).length).toBe(Math.min(25, all.length));
      if (all.length > 25) {
        expect(first.has_more).toBe(true);
        const second = await json(
          await get(`cities?limit=25&cursor=${first.next_cursor as string}`),
        );
        const ids = [...(first.items as { id: number }[]), ...(second.items as { id: number }[])];
        expect(ids.map((item) => item.id)).toEqual(all.slice(0, ids.length).map((item) => item.id));
      }
      expect((await get('cities?cursor=bad')).status).toBe(422);
      expect((await get('cities?limit=30')).status).toBe(422);
    });

    test('q searches untranslated fields', async () => {
      const items = (await json(await get('languages?q=english'))).items as { code: string }[];
      expect(items.map((item) => item.code)).toContain('en');
    });

    test('message effects come with min_role', async () => {
      const items = (await json(await get('message-effects'))).items as { min_role: string }[];
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(['CLASSIC', 'SUPER']).toContain(item.min_role);
    });

    test('report reasons say whether a person reviews them within the hour (GAP-MOD09-10, P-0753)', async () => {
      const items = (await json(await get('report-reasons?limit=100'))).items as {
        key: string;
        human_within_1h: unknown;
      }[];
      expect(items.length).toBeGreaterThan(0);
      const stored = (await database.db.execute(
        sql`SELECT key, human_within_1h FROM report_reasons WHERE is_active`,
      )) as unknown as { key: string; human_within_1h: boolean }[];
      const byKey = new Map(stored.map((row) => [row.key, row.human_within_1h]));
      for (const item of items) {
        expect(typeof item.human_within_1h).toBe('boolean');
        expect([item.key, item.human_within_1h]).toEqual([item.key, byKey.get(item.key)]);
      }
    });

    test('an option set has its set fields; an inactive option is not served', async () => {
      const [row] = (await database.db.execute(
        sql`SELECT set_key FROM options WHERE key = ${optionKey}`,
      )) as unknown as { set_key: string }[];
      const setKey = row?.set_key ?? '';
      const page = await json(await get(`option-set.${setKey}?limit=100`));
      expect((page.set as { key: string }).key).toBe(setKey);
      const keys = (page.items as { key: string }[]).map((item) => item.key);
      expect(keys).toContain(optionKey);
      await withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE options SET is_active = false WHERE key = ${optionKey}`),
      );
      const after = await json(await get(`option-set.${setKey}?limit=100`));
      expect((after.items as { key: string }[]).map((item) => item.key)).not.toContain(optionKey);
    });

    test('unknown types and sets are 404; prompts are not an option type', async () => {
      expect((await get('option-set.no_such_set')).status).toBe(404);
      expect((await get('prompts')).status).toBe(404);
      expect((await get('nonsense')).status).toBe(404);
    });

    test('without wiring the route answers 503', async () => {
      expect((await get('languages', 'member-token', unwiredApp)).status).toBe(503);
    });
  });

  test('the content ETag the API serves is the one the definitions compute', async () => {
    const row = await json(await call(editor, 'GET', '/catalogues/report-reasons/spam'));
    if (row.reason === 'not_found') return;
    expect(row.etag).toBe(contentEtag(CATALOGUES['report-reasons'], row));
  });
});
