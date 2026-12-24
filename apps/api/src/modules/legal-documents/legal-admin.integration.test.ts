import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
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
import { createLogger } from '../../platform/logger';
import { createMemberSetupModule } from '../member-identity';
import { postgresLegalDocuments } from '../member-identity/infrastructure/member-setup-store';
import { createLegalRepository, LEGAL_PUBLISH_ACTION, registerLegalExecutors } from './index';

// MOD-16-API-01 on PostgreSQL (P-0575, TRX-360): A30 authoring, diff, publish through MOD-01's
// approval engine, acceptance counts, and MOD-03's member read as extended (GAP-MOD16-03). Plan
// §4.3 rules 1–9 and 23, each named in a test title. The member read runs as app_api
// (DATABASE_URL); everything else as the admin API. Every version this file writes is unique to
// the run (`<run>.n`), so nothing seeded or made by another file is touched; the rows, the consent
// rows and `site_settings.consent.policy_version` are put back afterwards.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
// Clean-up only: `consent_records` is append-only (as in member-setup.integration.test.ts).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(adminUrl && memberUrl && ownerUrl);

const DAY = 86_400_000;

describe.skipIf(!ready)('A30 legal documents on PostgreSQL (MOD-16-API-01)', () => {
  let database: Database;
  let member: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = String(100_000 + Math.floor(Math.random() * 899_999));
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const version = (minor: number) => `${run}.${minor}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  const users: string[] = [];
  let consentBefore: unknown;

  interface Who {
    adminId: string;
    sessionId: string;
    cookie: string;
  }
  let editor: Who;
  let requester: Who;
  let decider: Who;
  let analyst: Who;
  let bare: Who;

  const role = async (name: string, permissions: string[]) => {
    const id = await withAdminTx(database, async (tx) => {
      const [row] = await tx
        .insert(adminRoles)
        .values({ key: `t_${name}_${letters}`, name: `Test ${name}`, description: 'legal test' })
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
          email: `legal.${label}.${run}@1minit.com`,
          fullName: 'Synthetic Legal Admin',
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

  const addMember = async (country: string) => {
    const [row] = (await database.db.execute(sql`
      INSERT INTO users (email, first_name, status, onboarding_step, onboarding_completed_at,
                         country)
      VALUES (${`legal.${run}.${users.length}@example.test`}, 'Ada', 'active', 10, now(),
              ${country})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    users.push(row!.id);
    return row!.id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: adminUrl ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    member = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerLegalExecutors(access.approvalRegistry);
    editor = await makeAdmin('editor', await role('edits', ['content.manage']));
    requester = await makeAdmin(
      'requester',
      await role('asks', ['content.manage', 'legal.publish']),
    );
    decider = await makeAdmin(
      'decider',
      await role('decides', ['approvals.decide', 'legal.publish', 'content.manage']),
    );
    analyst = await makeAdmin('analyst', await role('reads', ['analytics.read']));
    bare = await makeAdmin('bare');
    const [consent] = (await database.db.execute(
      sql`SELECT value FROM site_settings WHERE key = 'consent'`,
    )) as unknown as { value: unknown }[];
    consentBefore = consent?.value;
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        legalDocuments: createLegalRepository(database),
      },
    });
  });

  afterAll(async () => {
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM consent_records WHERE user_id = ANY(${`{${users.join(',')}}`}::uuid[])`;
    });
    await owner.end();
    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`DELETE FROM legal_documents WHERE version LIKE ${`${run}.%`}`);
      if (consentBefore !== undefined) {
        await tx.execute(sql`
          UPDATE site_settings SET value = ${JSON.stringify(consentBefore)}::jsonb
           WHERE key = 'consent'`);
      }
    });
    // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          if (users.length > 0) {
            await tx.execute(
              sql`DELETE FROM users WHERE id = ANY(${`{${users.join(',')}}`}::uuid[])`,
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
      adminUrl,
    );
    await Promise.all([database.close(), member.close()]);
  });

  const call = (
    who: Who,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(`/admin/v1${path}`, {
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
  const reason = 'a synthetic legal change for the test';

  const draft = async (over: Record<string, unknown>, who = editor) => {
    const res = await call(who, 'POST', '/legal', {
      kind: 'terms',
      locale: 'en',
      title: 'Terms of use',
      short_version_md: 'You agree to behave.',
      body_md: '# Terms\nBe kind.',
      counsel_review_ref: 'CR-TEST',
      reason,
      ...over,
    });
    expect(res.status).toBe(201);
    return (await json(res)) as { id: string; etag: string } & Record<string, unknown>;
  };
  /** The en row and the pcm and fr rows of a version, the two marked to show English. */
  const versionSet = async (minor: number, over: Record<string, unknown> = {}) => {
    const en = await draft({ version: version(minor), ...over });
    for (const locale of ['pcm', 'fr']) {
      await draft({ version: version(minor), locale, fallback_to_en: true, ...over });
    }
    return en;
  };
  const ask = (id: string, who = requester) =>
    call(who, 'POST', `/legal/${id}/publish`, { reason });
  const approve = (approvalId: string, who = decider) =>
    access.approvals.approve(
      {
        caller: { ip: '203.0.113.9', userAgent: 'legal-test' },
        adminId: who.adminId,
        sessionId: who.sessionId,
      },
      approvalId,
      null,
    );
  const audits = async (targetId: string) =>
    (
      await database.db
        .select({ action: adminAuditLog.action, adminId: adminAuditLog.adminId })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, targetId))
        .orderBy(asc(adminAuditLog.id))
    ).map((row) => row.action);
  const publish = async (id: string) => {
    const asked = await ask(id);
    expect(asked.status).toBe(202);
    const approved = await approve((await json(asked)).approval_id as string);
    expect(approved).toMatchObject({ ok: true });
  };

  test('create, list and edit a draft; rule 2: 600 characters of short version, never 601', async () => {
    const made = await draft({ version: version(1), short_version_md: 'x'.repeat(600) });
    expect(made).toMatchObject({
      status: 'draft',
      updated_by: editor.adminId,
      fallback_to_en: false,
    });
    expect(await audits(made.id)).toEqual(['legal.version.create']);
    const long = await call(editor, 'POST', '/legal', {
      kind: 'terms',
      locale: 'en',
      version: version(2),
      title: 'T',
      short_version_md: 'x'.repeat(601),
      body_md: 'B',
      reason,
    });
    expect(long.status).toBe(422);
    // The database refuses it too (`ck_legal_short`).
    await expect(
      withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE legal_documents SET short_version_md = ${'x'.repeat(601)}
                        WHERE id = ${made.id}::uuid`),
      ),
    ).rejects.toThrow();
    const duplicate = await call(editor, 'POST', '/legal', {
      kind: 'terms',
      locale: 'en',
      version: version(1),
      title: 'T',
      short_version_md: 'S',
      body_md: 'B',
      reason,
    });
    expect(duplicate.status).toBe(409);

    const list = await json(await call(editor, 'GET', '/legal?kind=terms&locale=en&limit=100'));
    expect((list.items as { id: string }[]).some((item) => item.id === made.id)).toBe(true);
    expect((await call(analyst, 'GET', '/legal')).status).toBe(403);

    const stale = await call(
      editor,
      'PATCH',
      `/legal/${made.id}`,
      { title: 'Changed', reason },
      { 'if-match': '"1"' },
    );
    expect(stale.status).toBe(412);
    const edited = await call(
      requester,
      'PATCH',
      `/legal/${made.id}`,
      { title: 'Changed', change_summary: 'Wording', reason },
      { 'if-match': `"${made.etag}"` },
    );
    expect(edited.status).toBe(200);
    expect(await json(edited)).toMatchObject({
      title: 'Changed',
      change_summary: 'Wording',
      updated_by: requester.adminId,
    });
    expect(edited.headers.get('etag')).not.toBe(`"${made.etag}"`);
    expect(await audits(made.id)).toEqual(['legal.version.create', 'legal.version.update']);
  });

  test('rules 3 and 1: publish through a second admin; then the row never changes', async () => {
    const en = await versionSet(10, { body_md: '# Terms\nBe kind.\nBe safe.' });
    // Rule 3: without legal.publish, and without a fresh step-up, nothing is asked.
    expect((await ask(en.id, editor)).status).toBe(403);
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date(Date.now() - DAY) })
        .where(eq(adminSessions.id, requester.sessionId)),
    );
    const stale = await ask(en.id);
    expect(stale.status).toBe(403);
    expect(await json(stale)).toMatchObject({ reason: 'reauth_required' });
    await withAdminTx(database, (tx) =>
      tx
        .update(adminSessions)
        .set({ reauthAt: new Date() })
        .where(eq(adminSessions.id, requester.sessionId)),
    );

    const asked = await ask(en.id);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    // Nothing is published yet.
    const [waiting] = (await database.db.execute(
      sql`SELECT status::text AS status FROM legal_documents WHERE id = ${en.id}::uuid`,
    )) as unknown as { status: string }[];
    expect(waiting?.status).toBe('draft');
    // The requester cannot approve; the row's last editor (here the editor) cannot either.
    expect(await approve(approvalId, requester)).toMatchObject({
      ok: false,
      code: 'approval_self',
    });
    const approved = await approve(approvalId);
    expect(approved).toMatchObject({ ok: true });
    const [row] = (await database.db.execute(sql`
      SELECT status::text AS status, approved_by::text AS approved_by,
             published_by::text AS published_by, published_at IS NOT NULL AS stamped,
             live_revision_id IS NOT NULL AS live
        FROM legal_documents WHERE id = ${en.id}::uuid`)) as unknown as Record<string, unknown>[];
    expect(row).toEqual({
      status: 'published',
      approved_by: decider.adminId,
      published_by: requester.adminId,
      stamped: true,
      live: true,
    });
    expect(await audits(en.id)).toEqual([
      'legal.version.create',
      `${LEGAL_PUBLISH_ACTION}.request`,
      LEGAL_PUBLISH_ACTION,
    ]);

    // Rule 1: a published row is 409 already_published, and the database refuses the text.
    const list = await json(await call(editor, 'GET', '/legal?kind=terms&locale=en&limit=100'));
    const etag = (list.items as { id: string; etag: string }[]).find((i) => i.id === en.id)!.etag;
    const edit = await call(
      editor,
      'PATCH',
      `/legal/${en.id}`,
      { title: 'Rewritten', reason },
      { 'if-match': `"${etag}"` },
    );
    expect(edit.status).toBe(409);
    expect(await json(edit)).toMatchObject({ reason: 'already_published' });
    await expect(
      withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE legal_documents SET body_md = 'x' WHERE id = ${en.id}::uuid`),
      ),
    ).rejects.toThrow();
    await expect(
      withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE legal_documents SET status = 'draft' WHERE id = ${en.id}::uuid`),
      ),
    ).rejects.toThrow();
    // Asking again is refused: it is published.
    const again = await ask(en.id);
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ reason: 'already_published' });
  });

  test("rule 3: the text's last editor may ask but not decide (the database's two-person rule)", async () => {
    const en = await versionSet(20);
    // The decider edits the draft last, then someone else asks: the decider is barred.
    const list = await json(await call(editor, 'GET', '/legal?kind=terms&locale=en&limit=100'));
    const etag = (list.items as { id: string; etag: string }[]).find((i) => i.id === en.id)!.etag;
    expect(
      (
        await call(
          decider,
          'PATCH',
          `/legal/${en.id}`,
          { title: 'Edited by the decider', reason },
          { 'if-match': `"${etag}"` },
        )
      ).status,
    ).toBe(200);
    const asked = await ask(en.id);
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(await approve(approvalId)).toMatchObject({ ok: false, code: 'permission' });
    // An edit after the request refuses the approval (rule 34 of MOD-01).
    const fresh = await json(await call(editor, 'GET', '/legal?kind=terms&locale=en&limit=100'));
    const tag = (fresh.items as { id: string; etag: string }[]).find((i) => i.id === en.id)!.etag;
    expect(
      (
        await call(
          editor,
          'PATCH',
          `/legal/${en.id}`,
          { body_md: '# Terms\nChanged after the request.', reason },
          { 'if-match': `"${tag}"` },
        )
      ).status,
    ).toBe(200);
    expect(await approve(approvalId)).toMatchObject({ ok: false, code: 'approval_target_changed' });
  });

  test('rule 4: Privacy is not published without counsel_review_ref', async () => {
    const en = await versionSet(30, { kind: 'privacy', counsel_review_ref: null });
    const asked = await ask(en.id);
    expect(asked.status).toBe(422);
    expect(await json(asked)).toMatchObject({
      errors: [{ path: 'counsel_review_ref', code: 'required' }],
    });
  });

  test('rule 4: Terms is not published without counsel_review_ref either; no approval is asked', async () => {
    const en = await versionSet(31, { counsel_review_ref: null });
    const asked = await ask(en.id);
    expect(asked.status).toBe(422);
    expect(await json(asked)).toMatchObject({
      errors: [{ path: 'counsel_review_ref', code: 'required' }],
    });
    const [pending] = (await database.db.execute(sql`
      SELECT count(*)::int AS n FROM admin_approvals
       WHERE target_id = ${en.id} AND status = 'pending'`)) as unknown as { n: number }[];
    expect(pending!.n).toBe(0);
  });

  test('rule 6: every locale exists or is marked fallback_to_en; pcm and fr need a native review', async () => {
    const alone = await draft({ version: version(40) });
    const asked = await ask(alone.id);
    expect(asked.status).toBe(422);
    expect(await json(asked)).toMatchObject({ errors: [{ path: 'locale', code: 'required' }] });

    const en = await versionSet(41);
    const [pcm] = (await database.db.execute(sql`
      SELECT id::text AS id FROM legal_documents
       WHERE version = ${version(41)} AND locale = 'pcm'`)) as unknown as { id: string }[];
    // A row marked to show English is not published itself.
    const marked = await ask(pcm!.id);
    expect(marked.status).toBe(422);
    expect(await json(marked)).toMatchObject({
      errors: [
        { path: 'fallback_to_en', code: 'not_allowed' },
        { path: 'native_reviewed_at', code: 'required' },
      ],
    });
    expect((await ask(en.id)).status).toBe(202);
  });

  test('rule 6: the native review of a pcm draft (MOD-16-API-01b, GAP-MOD16-18): recorded, voided by an edit, then published', async () => {
    const reviewer = await makeAdmin('reviewer', await role('reviews', ['content.review']));
    // Guidelines at its own version: publishing a pcm row here must not change what other tests
    // read for terms (the pcm fallback of rule 8) or take a version they use (the diff test).
    const en = await draft({ kind: 'guidelines', version: version(95) });
    const pcm = await draft({ kind: 'guidelines', version: version(95), locale: 'pcm' });
    await draft({ kind: 'guidelines', version: version(95), locale: 'fr', fallback_to_en: true });
    const review = (id: string, who = reviewer) =>
      call(who, 'POST', `/legal/${id}/native-review`, { reason });

    // `content.review` only (the help-article convention); content.manage is not enough.
    expect((await review(pcm.id, editor)).status).toBe(403);
    // An English row has no native review.
    const english = await review(en.id);
    expect(english.status).toBe(409);
    expect(await json(english)).toMatchObject({ reason: 'illegal_state' });

    const reviewed = await review(pcm.id);
    expect(reviewed.status).toBe(200);
    const row = await json(reviewed);
    expect(row).toMatchObject({
      native_reviewed_by: reviewer.adminId,
      status: 'draft',
      updated_by: editor.adminId, // a review is not an edit
    });
    expect(row.native_reviewed_at).not.toBeNull();
    expect(reviewed.headers.get('etag')).not.toBe(`"${pcm.etag}"`);

    // An edit voids it: the reviewed text changed.
    const edited = await call(
      editor,
      'PATCH',
      `/legal/${pcm.id}`,
      { title: 'Guidelines (pcm), changed', reason },
      { 'if-match': `"${row.etag as string}"` },
    );
    expect(edited.status).toBe(200);
    expect(await json(edited)).toMatchObject({
      native_reviewed_by: null,
      native_reviewed_at: null,
    });
    const unreviewed = await ask(pcm.id);
    expect(unreviewed.status).toBe(422);
    expect(await json(unreviewed)).toMatchObject({
      errors: [{ path: 'native_reviewed_at', code: 'required' }],
    });

    expect((await review(pcm.id)).status).toBe(200);
    await publish(pcm.id);
    const [published] = (await database.db.execute(sql`
      SELECT status::text AS status, native_reviewed_by::text AS by
        FROM legal_documents WHERE id = ${pcm.id}::uuid`)) as unknown as {
      status: string;
      by: string;
    }[];
    expect(published).toEqual({ status: 'published', by: reviewer.adminId });
    // A published row is never reviewed again (rule 1).
    const again = await review(pcm.id);
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ reason: 'already_published' });
    expect(await audits(pcm.id)).toEqual([
      'legal.version.create',
      'legal.version.native_review',
      'legal.version.update',
      'legal.version.native_review',
      'legal.publish.request',
      'legal.publish',
    ]);
  });

  test('rule 7: a material change is re-accepted from at least 14 days after publish', async () => {
    const thirteen = new Date(Date.now() + 13 * DAY).toISOString();
    const en = await versionSet(50, { is_material_change: true, reaccept_from: thirteen });
    const asked = await ask(en.id);
    expect(asked.status).toBe(422);
    expect(await json(asked)).toMatchObject({
      errors: [{ path: 'reaccept_from', code: 'out_of_range' }],
    });
    // The database refuses it as well (`ck_legal_reaccept`).
    await expect(
      withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE legal_documents SET published_at = now()
                        WHERE id = ${en.id}::uuid`),
      ),
    ).rejects.toThrow();
  });

  test('rule 8: the member read carries the re-accept fields and a named version; the public version list (GAP-MOD16-03, -19)', async () => {
    const reacceptFrom = new Date(Date.now() + 15 * DAY);
    const effectiveAt = new Date(Date.now() + 30 * DAY);
    const en = await versionSet(60, {
      is_material_change: true,
      reaccept_from: reacceptFrom.toISOString(),
      effective_at: effectiveAt.toISOString(),
      change_summary: 'A new safety section',
    });
    const legal = postgresLegalDocuments(member, 'production');
    // A draft is never served by version, in any environment.
    expect(await legal.version('terms', 'en', version(60))).toBeNull();
    await publish(en.id);
    const named = await legal.version('terms', 'en', version(60));
    expect(named).toMatchObject({
      id: en.id,
      status: 'published',
      isMaterialChange: true,
      changeSummary: 'A new safety section',
    });
    expect(named?.reacceptFrom?.toISOString()).toBe(reacceptFrom.toISOString());
    expect(named?.effectiveAt?.toISOString()).toBe(effectiveAt.toISOString());
    // Not in effect yet: the current read does not serve it (TRX-160), the list shows it.
    expect((await legal.current('terms', 'en'))?.id).not.toBe(en.id);
    const listed = await legal.published('terms', 'en');
    expect(listed.map((d) => d.id)).toContain(en.id);
    // The pcm and fr rows were never published: they fall back to English in the API.
    expect(await legal.version('terms', 'pcm', version(60))).toBeNull();
    // Over HTTP on the public surface (TRX-021), as app_api, cached 60 s; not on /v1.
    const base = testAppDeps();
    const site = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        memberSetup: createMemberSetupModule({
          database: member,
          logger: createLogger('error'),
          appEnv: 'production',
        }),
      },
    });
    const res = await site.request('/public/v1/legal/terms/versions?locale=pcm');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const body = (await res.json()) as { locale: string; versions: { id: string }[] };
    expect(body.locale).toBe('en');
    expect(body.versions.map((v) => v.id)).toContain(en.id);
    expect((await site.request('/v1/legal/terms/versions')).status).toBe(404);
    const read = await site.request(`/v1/legal/terms?version=${version(60)}`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      id: en.id,
      is_material_change: true,
      change_summary: 'A new safety section',
    });
  });

  test('rule 9 and acceptance: a grant is a new ledger row; counts only, never a member row', async () => {
    const en = await versionSet(70);
    await publish(en.id);
    const ng = await addMember('NG');
    const gh = await addMember('GH');
    await addMember('NG');
    await withAdminTx(database, async (tx) => {
      await tx.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, document_id, version, screen_code,
                                     user_agent)
        VALUES (${ng}::uuid, 'terms', 'granted', ${en.id}::uuid, ${version(70)}, 'C5',
                'Expo/1 (iPhone; iOS 18)'),
               (${gh}::uuid, 'terms', 'granted', ${en.id}::uuid, ${version(70)}, 'C5',
                'Mozilla/5.0 (Windows NT 10.0)')`);
    });
    // Rule 9: the rows are never updated or deleted.
    await expect(
      withAdminTx(database, (tx) =>
        tx.execute(sql`UPDATE consent_records SET version = '0.1' WHERE user_id = ${ng}::uuid`),
      ),
    ).rejects.toThrow();
    await expect(
      withAdminTx(database, (tx) =>
        tx.execute(sql`DELETE FROM consent_records WHERE user_id = ${ng}::uuid`),
      ),
    ).rejects.toThrow();

    const res = await call(analyst, 'GET', `/legal/${en.id}/acceptance`);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ id: en.id, kind: 'terms', version: version(70), accepted: 2 });
    expect(body.not_yet).toBe((body.must_accept as number) - 2);
    expect(body.by_platform).toEqual([
      { platform: 'ios', accepted: 1 },
      { platform: 'web', accepted: 1 },
    ]);
    expect(
      (body.by_country as { country: string; accepted: number }[]).filter((r) => r.accepted > 0),
    ).toEqual([
      expect.objectContaining({ country: 'GH', accepted: 1 }),
      expect.objectContaining({ country: 'NG', accepted: 1 }),
    ]);
    expect(body.daily).toEqual([{ date: new Date().toISOString().slice(0, 10), accepted: 2 }]);
    expect(JSON.stringify(body)).not.toContain(ng);
    expect((await call(bare, 'GET', `/legal/${en.id}/acceptance`)).status).toBe(403);

    // A draft has no acceptance.
    const other = await draft({ version: version(71) });
    expect((await call(analyst, 'GET', `/legal/${other.id}/acceptance`)).status).toBe(409);
  });

  test('rule 23: publishing a cookies version sets site_settings.consent.policy_version', async () => {
    const en = await versionSet(80, { kind: 'cookies', counsel_review_ref: null });
    await publish(en.id);
    const [consent] = (await database.db.execute(sql`
      SELECT value ->> 'policy_version' AS policy_version FROM site_settings
       WHERE key = 'consent'`)) as unknown as { policy_version: string }[];
    expect(consent?.policy_version).toBe(version(80));
  });

  test('offer terms are not published while offers.enabled is off (OD-01): 409, still a draft', async () => {
    const [flag] = (await database.db.execute(
      sql`SELECT enabled FROM feature_flags WHERE key = 'offers.enabled'`,
    )) as unknown as { enabled: boolean }[];
    expect(flag?.enabled).toBe(false);
    const en = await versionSet(82, { kind: 'offer_terms', counsel_review_ref: null });
    const asked = await ask(en.id);
    expect(asked.status).toBe(409);
    expect(await json(asked)).toMatchObject({ reason: 'illegal_state' });
    const [row] = (await database.db.execute(
      sql`SELECT status FROM legal_documents WHERE id = ${en.id}::uuid`,
    )) as unknown as { status: string }[];
    expect(row?.status).toBe('draft');
  });

  test('rule 23: with no consent settings row a cookies version is not published (failed, retryable)', async () => {
    const en = await versionSet(81, { kind: 'cookies', counsel_review_ref: null });
    // The key has a CHECK on its values, so the row is taken away whole and put back as it was,
    // as the owner, with triggers off for the restore (as afterAll does).
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [held] = await owner<{ row: unknown }[]>`
      DELETE FROM site_settings WHERE key = 'consent' RETURNING row_to_json(site_settings.*) AS row`;
    try {
      const asked = await ask(en.id);
      expect(asked.status).toBe(202);
      const approvalId = (await json(asked)).approval_id as string;
      expect(await approve(approvalId)).toMatchObject({ ok: false, code: 'illegal_state' });
      const [row] = (await database.db.execute(
        sql`SELECT status FROM legal_documents WHERE id = ${en.id}::uuid`,
      )) as unknown as { status: string }[];
      expect(row?.status).not.toBe('published');
    } finally {
      // `row_to_json` may come back as text or already parsed; send the JSON as text (a json-typed
      // parameter would be encoded a second time).
      const rowJson = typeof held!.row === 'string' ? held!.row : JSON.stringify(held!.row);
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`INSERT INTO site_settings
                 SELECT * FROM json_populate_record(NULL::site_settings, ${rowJson}::text::json)`;
      });
      await owner.end();
    }
  });

  test('diff: against the previous published version by default, or a named one of the same kind', async () => {
    const first = await versionSet(90, { body_md: '# Terms\nOne\nTwo' });
    await publish(first.id);
    const second = await draft({ version: version(91), body_md: '# Terms\nOne\nThree' });
    const res = await call(editor, 'GET', `/legal/${second.id}/diff?against=${first.id}`);
    expect(res.status).toBe(200);
    const diff = await json(res);
    expect(diff).toMatchObject({ id: second.id, against: first.id });
    expect((diff.fields as { field: string; added: number; removed: number }[])[2]).toMatchObject({
      field: 'body_md',
      added: 1,
      removed: 1,
    });
    expect(diff.summary).toContain('body_md: +1 −1 lines');
    const byDefault = await json(await call(editor, 'GET', `/legal/${second.id}/diff`));
    expect(byDefault.against).not.toBeNull();
    const privacy = await draft({ kind: 'privacy', version: version(92) });
    expect(
      (await call(editor, 'GET', `/legal/${second.id}/diff?against=${privacy.id}`)).status,
    ).toBe(422);
    expect((await call(editor, 'GET', `/legal/${crypto.randomUUID()}/diff`)).status).toBe(404);
  });
});
