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
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createSafetyCatalogueModule, reasonEtag, registerReasonExecutors } from './index';

// MOD-09-API-09c (P-0501) on PostgreSQL: A17 sanction reason codes by approval and A14 safety
// macros (TRX-290; GAP-MOD09-72..76). Codes made here start `tcat_<run>`, macros end with the run's
// letters; both are removed after, except a macro the test ledger row keeps (switched off).

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; sessionId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('A17 reason codes and A14 safety macros on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const prefix = `tcat_${letters}`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  let lead: Who;
  let second: Who;
  let reader: Who;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_cat_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'Safety catalogue test role',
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
          fullName: 'Synthetic Catalogue',
          displayName: label,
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

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    access = createAdminAccess({ appEnv: 'local', database });
    registerReasonExecutors(access.approvalRegistry);
    const manage = ['sanctions.manage', 'macros.manage', 'cases.read', 'approvals.decide'];
    lead = await makeAdmin('lead', manage);
    second = await makeAdmin('second', manage);
    reader = await makeAdmin('reader', ['cases.read']);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        safetyCatalogue: createSafetyCatalogueModule({ database }),
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const adminIds = sql`${`{${admins.join(',')}}`}::uuid[]`;
          await tx.execute(sql`
            DELETE FROM admin_macros m WHERE m.name LIKE ${`%${letters}`}
               AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.macro_id = m.id)`);
          await tx.execute(sql`
            DELETE FROM decision_reasons WHERE domain = 'sanction'
               AND (code LIKE ${`${prefix}%`} OR code LIKE ${`permanent_${prefix}%`})`);
          await tx.execute(sql`DELETE FROM admin_approvals WHERE requested_by = ANY(${adminIds})`);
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

  const call = (who: Who, method: string, path: string, body?: unknown, ifMatch?: string) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(ifMatch ? { 'if-match': ifMatch } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'quarterly review of the catalogue';
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'catalogue-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const reasonOf = async (code: string) =>
    (
      await database.db.execute<Json>(sql`
        SELECT code, category, label_key, member_message_key, is_permanent, is_active,
               sort::int AS sort, member_warning_key
          FROM decision_reasons WHERE domain = 'sanction' AND code = ${code}`)
    )[0];
  const listed = async (who: Who = lead) => {
    const res = await call(who, 'GET', '/sanctions/reasons');
    expect(res.status).toBe(200);
    return (await json(res)).items as Json[];
  };
  const etagOf = async (code: string) =>
    `"${(await listed()).find((item) => item.code === code)!.etag as string}"`;
  const newReason = (code: string, extra: Json = {}) => ({
    code,
    category: 'other',
    label_key: 'reason.sanction.harassment',
    member_message_key: 'sanction.minor',
    sort: 900,
    reason,
    ...extra,
  });
  /** Asks for a new code and has the second lead approve it. */
  const madeReason = async (code: string) => {
    const asked = await call(lead, 'POST', '/sanctions/reasons', newReason(code));
    expect(asked.status).toBe(202);
    const id = (await json(asked)).approval_id as string;
    expect((await access.approvals.approve(actor(second), id, null)).ok).toBe(true);
  };
  const pendingFor = async (code: string) =>
    (
      await database.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM admin_approvals
         WHERE requested_by = ${lead.adminId}::uuid AND payload::text LIKE ${`%${code}%`}`)
    )[0]!.n;
  const macro = (name: string, extra: Json = {}) => ({
    name: `${name} ${letters}`,
    case_kinds: ['report'],
    decision: 'warn',
    reason_code: 'harassment',
    member_message_key: 'sanction.minor',
    note_template: 'Warned {nickname} ({public_ref})',
    reason,
    ...extra,
  });
  const auditOf = async (id: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${id} ORDER BY created_at, id`)
    ).map((row) => row.action);

  test('the list: sanction codes in sort order, each with its ETag; sanctions.manage only', async () => {
    const items = await listed();
    expect(items.length).toBeGreaterThan(0);
    const sorts = items.map((item) => item.sort as number);
    expect(sorts).toEqual([...sorts].sort((a, b) => a - b));
    const harassment = items.find((item) => item.code === 'harassment')!;
    const { etag, pending_approval_id: waiting, ...fields } = harassment;
    expect(etag).toBe(reasonEtag(fields as never));
    // P-1204 (GAP-MOD09-93): nothing waits for approval on it.
    expect(waiting).toBeNull();
    expect(fields).toEqual((await reasonOf('harassment'))!);
    expect((await call(reader, 'GET', '/sanctions/reasons')).status).toBe(403);
  });

  test('GAP-MOD09-72: a new code is an approval; the requester never approves it; 409 when in use', async () => {
    const code = `${prefix}_one`;
    const asked = await call(lead, 'POST', '/sanctions/reasons', newReason(code));
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(await reasonOf(code)).toBeUndefined();
    expect((await access.approvals.approve(actor(lead), approvalId, null)).ok).toBe(false);
    expect((await access.approvals.approve(actor(second), approvalId, null)).ok).toBe(true);
    expect(await reasonOf(code)).toEqual({
      code,
      category: 'other',
      label_key: 'reason.sanction.harassment',
      member_message_key: 'sanction.minor',
      is_permanent: false,
      is_active: true,
      sort: 900,
      // P-1483: none asked for, none set.
      member_warning_key: null,
    });
    const again = await call(lead, 'POST', '/sanctions/reasons', newReason(code));
    expect(again.status).toBe(409);
    expect((await json(again)).type).toContain('duplicate');
  });

  test('a permanent code starts with "permanent"; copy keys come from the catalogue; nothing filed', async () => {
    const plain = `${prefix}_perm`;
    const bad = await call(
      lead,
      'POST',
      '/sanctions/reasons',
      newReason(plain, { is_permanent: true }),
    );
    expect(bad.status).toBe(422);
    expect(JSON.stringify(await json(bad))).toContain('"code"');
    const label = await call(
      lead,
      'POST',
      '/sanctions/reasons',
      newReason(`${prefix}_label`, { label_key: 'reason.sanction.no_such_key' }),
    );
    expect(label.status).toBe(422);
    expect(JSON.stringify(await json(label))).toContain('label_key');
    const message = await call(
      lead,
      'POST',
      '/sanctions/reasons',
      newReason(`${prefix}_message`, { member_message_key: 'sanction.no_such_key' }),
    );
    expect(message.status).toBe(422);
    expect(JSON.stringify(await json(message))).toContain('member_message_key');
    // P-1483: the warning text too.
    const warning = await call(
      lead,
      'POST',
      '/sanctions/reasons',
      newReason(`${prefix}_warning`, { member_warning_key: 'sanction.no_such_key' }),
    );
    expect(warning.status).toBe(422);
    expect(JSON.stringify(await json(warning))).toContain('member_warning_key');
    for (const code of [plain, `${prefix}_label`, `${prefix}_message`, `${prefix}_warning`]) {
      expect(await pendingFor(code)).toBe(0);
    }
    const permanent = `permanent_${prefix}`;
    const ok = await call(
      lead,
      'POST',
      '/sanctions/reasons',
      newReason(permanent, { is_permanent: true }),
    );
    expect(ok.status).toBe(202);
  });

  test('GAP-MOD09-73: a change names the ETag it read; an overtaken approval is refused', async () => {
    const code = `${prefix}_two`;
    await madeReason(code);
    const path = `/sanctions/reasons/${code}`;
    expect((await call(lead, 'PATCH', path, { sort: 901, reason })).status).toBe(428);
    expect((await call(lead, 'PATCH', path, { sort: 901, reason }, '"stale"')).status).toBe(412);
    const tag = await etagOf(code);
    // P-1204 (GAP-MOD09-93): each code names the change to it waiting for approval, if any.
    const waiting = async (of = code) =>
      (await listed()).find((item) => item.code === of)!.pending_approval_id;
    expect(await waiting()).toBeNull();
    const first = await call(lead, 'PATCH', path, { sort: 901, reason }, tag);
    expect(first.status).toBe(202);
    const firstId = (await json(first)).approval_id as string;
    expect(await waiting()).toBe(firstId);
    const second2 = await call(lead, 'PATCH', path, { category: 'money', reason }, tag);
    expect(second2.status).toBe(202);
    const secondId = (await json(second2)).approval_id as string;
    // The newest one; another code's row is not touched.
    expect(await waiting()).toBe(secondId);
    expect(await waiting('harassment')).toBeNull();
    expect((await access.approvals.approve(actor(second), firstId, null)).ok).toBe(true);
    expect(await reasonOf(code)).toMatchObject({ sort: 901, category: 'other' });
    // The second was asked against the old tag: approving it now changes nothing.
    expect((await access.approvals.approve(actor(second), secondId, null)).ok).toBe(false);
    expect(await reasonOf(code)).toMatchObject({ sort: 901, category: 'other' });
    // One past its expiry can no longer be approved, so it does not count as waiting.
    const third = await call(lead, 'PATCH', path, { sort: 902, reason }, await etagOf(code));
    expect(third.status).toBe(202);
    const thirdId = (await json(third)).approval_id as string;
    expect(await waiting()).toBe(thirdId);
    await database.db.execute(sql`
      UPDATE admin_approvals SET expires_at = now() - interval '1 second'
       WHERE id = ${thirdId}::uuid`);
    // The overtaken second is still pending (its approval was refused, not decided) until an
    // approver rejects it or it expires, as the Approvals page shows it.
    expect(await waiting()).toBe(secondId);
    expect(await etagOf(code)).not.toBe(tag);
    // The code never changes, and a seeded code keeps its stored keys when another field moves.
    expect(
      (await call(lead, 'PATCH', path, { code: 'other', reason }, await etagOf(code))).status,
    ).toBe(422);
    const seeded = await call(
      lead,
      'PATCH',
      '/sanctions/reasons/harassment',
      { sort: 3, reason },
      await etagOf('harassment'),
    );
    expect(seeded.status).toBe(202);
    expect(
      (await call(lead, 'PATCH', '/sanctions/reasons/tcat_none', { sort: 1, reason }, tag)).status,
    ).toBe(404);
  });

  test('GAP-MOD09-74: a code an active macro uses cannot be retired until the macro is', async () => {
    const code = `${prefix}_three`;
    await madeReason(code);
    const made = await call(lead, 'POST', '/macros', macro('Uses three', { reason_code: code }));
    expect(made.status).toBe(201);
    const macroId = (await json(made)).id as string;
    const path = `/sanctions/reasons/${code}`;
    const refused = await call(
      lead,
      'PATCH',
      path,
      { is_active: false, reason },
      await etagOf(code),
    );
    expect(refused.status).toBe(409);
    expect((await json(refused)).type).toContain('illegal_state');
    expect(await pendingFor(code)).toBe(1); // the create only
    const switchedOff = await call(
      lead,
      'PATCH',
      `/macros/${macroId}`,
      { is_active: false, reason },
      made.headers.get('etag')!,
    );
    expect(switchedOff.status).toBe(200);
    const retire = await call(
      lead,
      'PATCH',
      path,
      { is_active: false, reason },
      await etagOf(code),
    );
    expect(retire.status).toBe(202);
    const id = (await json(retire)).approval_id as string;
    expect((await access.approvals.approve(actor(second), id, null)).ok).toBe(true);
    expect(await reasonOf(code)).toMatchObject({ is_active: false });
    // A retired code is no macro's reason any more, but an inactive macro keeps it.
    expect(
      (await call(lead, 'POST', '/macros', macro('Uses retired', { reason_code: code }))).status,
    ).toBe(422);
    const renamed = await call(
      lead,
      'PATCH',
      `/macros/${macroId}`,
      { name: `Still three ${letters}`, reason },
      switchedOff.headers.get('etag')!,
    );
    expect(renamed.status).toBe(200);
    // Switched back on while its reason is retired: refused, though the reason did not change.
    const back = await call(
      lead,
      'PATCH',
      `/macros/${macroId}`,
      { is_active: true, reason },
      renamed.headers.get('etag')!,
    );
    expect(back.status).toBe(422);
    expect(JSON.stringify(await json(back))).toContain('reason_code');
  });

  test('P-1483 (GAP-MOD09-103): a reason sets, changes and clears its warning text through approval; catalogue keys only', async () => {
    const code = `${prefix}_warn`;
    const asked = await call(
      lead,
      'POST',
      '/sanctions/reasons',
      newReason(code, { member_warning_key: 'sanction.minor' }),
    );
    expect(asked.status).toBe(202);
    const created = (await json(asked)).approval_id as string;
    expect((await access.approvals.approve(actor(second), created, null)).ok).toBe(true);
    expect(await reasonOf(code)).toMatchObject({ member_warning_key: 'sanction.minor' });
    const listedRow = (await listed()).find((item) => item.code === code)!;
    expect(listedRow.member_warning_key).toBe('sanction.minor');
    const path = `/sanctions/reasons/${code}`;
    // The tag covers it: clearing it changes the tag once approved.
    const before = await etagOf(code);
    const cleared = await call(lead, 'PATCH', path, { member_warning_key: null, reason }, before);
    expect(cleared.status).toBe(202);
    const clearedId = (await json(cleared)).approval_id as string;
    expect((await access.approvals.approve(actor(second), clearedId, null)).ok).toBe(true);
    expect(await reasonOf(code)).toMatchObject({ member_warning_key: null });
    expect(await etagOf(code)).not.toBe(before);
    // A key outside the catalogue is refused, nothing filed.
    const unknown = await call(
      lead,
      'PATCH',
      path,
      { member_warning_key: 'sanction.warning.no_such_key', reason },
      await etagOf(code),
    );
    expect(unknown.status).toBe(422);
    expect(JSON.stringify(await json(unknown))).toContain('member_warning_key');
    // A seeded reason keeps its warning key when another field moves.
    const seeded = await call(
      lead,
      'PATCH',
      '/sanctions/reasons/harassment',
      { sort: 3, reason },
      await etagOf('harassment'),
    );
    expect(seeded.status).toBe(202);
    expect((await reasonOf('harassment'))!.member_warning_key).toBe('sanction.warning.harassment');
  });

  test('GAP-MOD09-74: a stored key no longer in the catalogue does not block other edits', async () => {
    const code = `${prefix}_legacy`;
    await database.db.execute(sql`
      INSERT INTO decision_reasons (domain, code, category, label_key, member_message_key, sort)
      VALUES ('sanction', ${code}, 'other', 'reason.sanction.withdrawn_copy',
              'sanction.withdrawn_copy', 950)`);
    const path = `/sanctions/reasons/${code}`;
    const asked = await call(lead, 'PATCH', path, { sort: 951, reason }, await etagOf(code));
    expect(asked.status).toBe(202);
    const id = (await json(asked)).approval_id as string;
    expect((await access.approvals.approve(actor(second), id, null)).ok).toBe(true);
    expect(await reasonOf(code)).toMatchObject({
      sort: 951,
      label_key: 'reason.sanction.withdrawn_copy',
    });
    // Setting such a key is still refused.
    const set = await call(
      lead,
      'PATCH',
      path,
      { label_key: 'reason.sanction.other_withdrawn', reason },
      await etagOf(code),
    );
    expect(set.status).toBe(422);
  });

  test('macros: create, list, change with If-Match, each audited; cases.read reads only', async () => {
    const res = await call(lead, 'POST', '/macros', macro('Warn harassment'));
    expect(res.status).toBe(201);
    const made = await json(res);
    expect(made).toMatchObject({
      domain: 'safety',
      name: `Warn harassment ${letters}`,
      case_kinds: ['report'],
      decision: 'warn',
      reason_code: 'harassment',
      member_message_key: 'sanction.minor',
      duration_hours: null,
      restriction_scope: null,
      note_template: 'Warned {nickname} ({public_ref})',
      is_active: true,
    });
    expect(res.headers.get('etag')).toBe(`"${made.updated_at as string}"`);
    const dup = await call(lead, 'POST', '/macros', macro('Warn harassment'));
    expect(dup.status).toBe(409);
    expect((await json(dup)).type).toContain('duplicate');
    expect(
      (
        await call(
          lead,
          'POST',
          '/macros',
          macro('Unknown', { member_message_key: 'sanction.nope' }),
        )
      ).status,
    ).toBe(422);
    expect(
      (await call(lead, 'POST', '/macros', macro('No reason', { reason_code: 'not_a_code' })))
        .status,
    ).toBe(422);
    const every = await call(
      lead,
      'POST',
      '/macros',
      macro('Every kind', { case_kinds: [], is_active: false }),
    );
    expect(every.status).toBe(201);
    const ours = async (query: string) => {
      const list = await call(reader, 'GET', `/macros${query}`);
      expect(list.status).toBe(200);
      return ((await json(list)).items as Json[])
        .map((item) => item.name as string)
        .filter((name) => [`Every kind ${letters}`, `Warn harassment ${letters}`].includes(name));
    };
    expect(await ours('?case_kind=report')).toEqual([
      `Every kind ${letters}`,
      `Warn harassment ${letters}`,
    ]);
    expect(await ours('?case_kind=appeal')).toEqual([`Every kind ${letters}`]);
    expect(await ours('?case_kind=report&active=true')).toEqual([`Warn harassment ${letters}`]);
    // Support macros are MOD-15's: never listed or changed here.
    const [support] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO admin_macros (domain, name, case_kinds, decision, reason_code, body, is_active)
      VALUES ('support', ${`Support reply ${letters}`}, '{report}', 'warn', 'harassment',
              '{"en": "Thanks"}'::jsonb, true)
      RETURNING id::text AS id`);
    const all = await call(reader, 'GET', '/macros?case_kind=report');
    const listedItems = (await json(all)).items as Json[];
    expect(listedItems.map((item) => item.name)).not.toContain(`Support reply ${letters}`);
    expect(listedItems.every((item) => item.domain === 'safety')).toBe(true);
    expect((await call(lead, 'DELETE', `/macros/${support!.id}`, { reason })).status).toBe(404);
    expect((await call(reader, 'POST', '/macros', macro('Reader'))).status).toBe(403);

    const path = `/macros/${made.id as string}`;
    expect((await call(lead, 'PATCH', path, { decision: 'dismiss', reason })).status).toBe(428);
    const changed = await call(
      lead,
      'PATCH',
      path,
      { decision: 'dismiss', duration_hours: 24, reason },
      res.headers.get('etag')!,
    );
    expect(changed.status).toBe(200);
    const after = await json(changed);
    expect(after).toMatchObject({ decision: 'dismiss', duration_hours: 24, name: made.name });
    expect(changed.headers.get('etag')).toBe(`"${after.updated_at as string}"`);
    const stale = await call(
      lead,
      'PATCH',
      path,
      { is_active: false, reason },
      res.headers.get('etag')!,
    );
    expect(stale.status).toBe(412);
    expect(
      (
        await call(
          lead,
          'PATCH',
          path,
          { name: `Every kind ${letters}`, reason },
          changed.headers.get('etag')!,
        )
      ).status,
    ).toBe(409);
    expect(await auditOf(made.id as string)).toEqual(['macro.create', 'macro.update']);
    const [audit] = await database.db.execute<{ after: Json }>(sql`
      SELECT after FROM admin_audit_log
       WHERE action = 'macro.update' AND target_id = ${made.id as string}`);
    expect(JSON.stringify(audit?.after)).not.toContain('Warned');
  });

  test('P-0819: the macro list answers cases.read (the picker) or macros.manage (the page), either alone', async () => {
    const manager = await makeAdmin('macromanager', ['macros.manage']);
    const neither = await makeAdmin('macroneither', ['audit.read']);
    expect((await call(reader, 'GET', '/macros')).status).toBe(200);
    expect((await call(manager, 'GET', '/macros')).status).toBe(200);
    const refused = await call(neither, 'GET', '/macros');
    expect(refused.status).toBe(403);
    expect(JSON.stringify(await json(refused))).toContain('permission');
  });

  test('delete: an unused macro goes; one a decision used is kept and switched off', async () => {
    const unused = await json(await call(lead, 'POST', '/macros', macro('Unused')));
    const used = await json(await call(lead, 'POST', '/macros', macro('Used')));
    await database.db.execute(sql`
      INSERT INTO moderation_actions (actor_kind, target_type, action, reason_code, macro_id)
      VALUES ('system', 'test_p0501', 'warn', 'harassment', ${used.id as string}::uuid)`);
    for (const id of [unused.id, used.id] as string[]) {
      expect((await call(lead, 'DELETE', `/macros/${id}`, { reason })).status).toBe(204);
    }
    const rows = await database.db.execute<{ id: string; is_active: boolean }>(sql`
      SELECT id::text AS id, is_active FROM admin_macros
       WHERE id IN (${unused.id as string}::uuid, ${used.id as string}::uuid)`);
    expect([...rows]).toEqual([{ id: used.id as string, is_active: false }]);
    expect(await auditOf(unused.id as string)).toEqual(['macro.create', 'macro.delete']);
    const [audit] = await database.db.execute<{ after: Json }>(sql`
      SELECT after FROM admin_audit_log
       WHERE action = 'macro.delete' AND target_id = ${used.id as string}`);
    expect(audit?.after).toMatchObject({ outcome: 'deactivated' });
    expect((await call(lead, 'DELETE', `/macros/${crypto.randomUUID()}`, { reason })).status).toBe(
      404,
    );
  });
});
