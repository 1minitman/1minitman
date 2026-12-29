import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { checkRulePattern } from '@1minitman/contracts';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminMfaFactors,
  adminRolePermissions,
  adminRoles,
  adminSessions,
  adminUserRoles,
  adminUsers,
} from '@1minitman/db/schema';
import { withRemoteConfigForTest, withSharedTablesLock } from '@1minitman/db/test-support';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createAdminGuards } from '../../platform/auth';
import { testAppDeps } from '../../platform/observability/test-support';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  postgresPolicySource,
} from '../../platform/rate-limit';
import { createAdminAccess, type AdminAccess } from '../admin-access';
import { sessionCookie } from '../admin-access/infrastructure/session-cookie';
import { createSafetyRulesModule, registerRuleExecutors } from './index';

// MOD-09-API-09 (P-0498) on PostgreSQL: A17 abuse rules, rules 28–31 (TRX-287). Rules made here
// have keys starting `test_p0498_<run>`, are inactive or match only a token of this run, and are
// removed after with their hits; other suites' evaluator runs never meet them.

const url = process.env.ADMIN_DATABASE_URL;

type Who = { adminId: string; sessionId: string; cookie: string };
type Json = Record<string, unknown>;

describe.skipIf(!url)('A17 abuse rules on PostgreSQL', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const prefix = `test_p0498_${letters}`;
  // P-1007: the hits page's top-members length, set by the test that reads it.
  let topMembers = 20;
  const token = `zq${letters}qz`;
  const admins: string[] = [];
  const roleIds: string[] = [];
  let lead: Who;
  let second: Who;
  let reader: Who;
  /** No `cases.read`: the dry run is refused (P-1205). */
  let outsider: Who;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_rul_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'Abuse rules test role',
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
          fullName: 'Synthetic Rules',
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
    registerRuleExecutors(access.approvalRegistry);
    const manage = ['abuse_rules.manage', 'cases.read', 'approvals.decide'];
    lead = await makeAdmin('lead', manage);
    second = await makeAdmin('second', manage);
    reader = await makeAdmin('reader', ['cases.read']);
    outsider = await makeAdmin('outsider', ['approvals.decide']);
    const base = testAppDeps();
    // The policies as stored, so 0107's `admin.abuse_rule_test` is the one applied.
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        rateLimits: { policies, limiter: createMemoryRateLimiter() },
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, approvals: access.approvals },
        safetyRules: createSafetyRulesModule({
          database,
          logger: base.logger,
          topMembers: () => topMembers,
        }),
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          const adminIds = sql`${`{${admins.join(',')}}`}::uuid[]`;
          await tx.execute(sql`DELETE FROM abuse_rules WHERE key LIKE ${`${prefix}%`}`);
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
        ...(method === 'GET' || path.endsWith('/test')
          ? {}
          : { 'idempotency-key': crypto.randomUUID() }),
        ...(ifMatch ? { 'if-match': ifMatch } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const reason = 'quarterly review of the filters';
  const actor = (who: Who) => ({
    caller: { ip: '203.0.113.9', userAgent: 'rules-test' },
    adminId: who.adminId,
    sessionId: who.sessionId,
  });
  const ruleOf = async (key: string) =>
    (
      await database.db.execute<Json>(sql`
        SELECT id::text AS id, version, is_active, kind::text AS kind, pattern
          FROM abuse_rules WHERE key = ${key}`)
    )[0];
  /** Asks for a new rule and has the second lead approve it; its row. */
  const created = async (key: string, fields: Json) => {
    const asked = await call(lead, 'POST', '/abuse-rules', { key, reason, ...fields });
    expect(asked.status).toBe(202);
    const id = (await json(asked)).approval_id as string;
    expect((await access.approvals.approve(actor(second), id, null)).ok).toBe(true);
    return (await ruleOf(key))!;
  };
  const keyword = (extra: Json = {}) => ({
    name: 'Test keyword',
    kind: 'keyword',
    pattern: token,
    applies_to: ['status_note'],
    action: 'flag',
    is_active: false,
    ...extra,
  });

  test('rule 28: a new rule is an approval; the requester never approves it; a key in use is 409', async () => {
    const key = `${prefix}_one`;
    const asked = await call(lead, 'POST', '/abuse-rules', { key, reason, ...keyword() });
    expect(asked.status).toBe(202);
    const approvalId = (await json(asked)).approval_id as string;
    expect(await ruleOf(key)).toBeUndefined();
    // Q6: the existing approvals rule keeps the requester out.
    expect((await access.approvals.approve(actor(lead), approvalId, null)).ok).toBe(false);
    expect((await access.approvals.approve(actor(second), approvalId, null)).ok).toBe(true);
    expect(await ruleOf(key)).toMatchObject({ version: 1, is_active: false, kind: 'keyword' });
    const again = await call(lead, 'POST', '/abuse-rules', { key, reason, ...keyword() });
    expect(again.status).toBe(409);
    expect((await json(again)).type).toContain('duplicate');
    // cases.read alone may read but not change.
    expect(
      (await call(reader, 'POST', '/abuse-rules', { key: `${prefix}_two`, reason, ...keyword() }))
        .status,
    ).toBe(403);
  });

  test('rule 29: a refused regex is 422 on pattern before any request; rule 30 holds', async () => {
    const res = await call(lead, 'POST', '/abuse-rules', {
      key: `${prefix}_bad`,
      reason,
      ...keyword({ kind: 'regex', pattern: '(a+)+$' }),
    });
    expect(res.status).toBe(422);
    // P-1206 (TRX-980; GAP-MOD09-91): the refusal's reason and position, as checkRulePattern has them.
    const refused = checkRulePattern('(a+)+$');
    expect(refused.ok).toBe(false);
    const where = refused.ok ? {} : { reason: refused.reason, position: refused.position };
    expect(where).toEqual({ reason: 'nested_quantifier', position: 0 });
    expect((await json(res)).errors).toEqual([
      {
        path: 'pattern',
        code: 'invalid_format',
        message: 'Refused (nested_quantifier) at position 0',
        ...where,
      },
    ]);
    // A keyword error carries neither.
    const blank = await call(lead, 'POST', '/abuse-rules', {
      key: `${prefix}_blank`,
      reason,
      ...keyword({ pattern: ' | ' }),
    });
    expect(blank.status).toBe(422);
    expect((await json(blank)).errors).toEqual([
      { path: 'pattern', code: 'invalid_format', message: 'At least one term' },
    ]);
    expect(
      (
        await call(lead, 'POST', '/abuse-rules', {
          key: `${prefix}_auto`,
          reason,
          ...keyword({ action: 'auto_restrict' }),
        })
      ).status,
    ).toBe(422);
    const pending = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM admin_approvals
       WHERE requested_by = ${lead.adminId}::uuid AND action = 'abuse_rule.create'
         AND payload::text LIKE ${`%${prefix}_bad%`}`);
    expect(pending[0]!.n).toBe(0);
  });

  test('rule 29 total: activating a regex past the surface cap is 422 on is_active', async () => {
    // `nickname` runs one active regex rule (the seeded contact_details); with a cap of 1 it is full.
    await withRemoteConfigForTest({ 'abuse_rules.max_active_regex_per_surface': 1 }, async () => {
      const res = await call(lead, 'POST', '/abuse-rules', {
        key: `${prefix}_cap`,
        reason,
        ...keyword({
          kind: 'regex',
          pattern: `${token}\\d{2}`,
          applies_to: ['nickname'],
          is_active: true,
        }),
      });
      expect(res.status).toBe(422);
      expect(JSON.stringify(await json(res))).toContain('is_active');
    });
  });

  test('rule 29 total: a rule is not counted against itself; switching off always passes; approval checks again', async () => {
    const surface = 'group_rule';
    const [row] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM abuse_rules
       WHERE is_active AND kind = 'regex' AND ${surface} = ANY (applies_to)`);
    const n = row!.n;
    const regex = (pattern: string, is_active: boolean) =>
      keyword({ kind: 'regex', pattern, applies_to: [surface], is_active });
    const capped = <T>(cap: number, fn: () => Promise<T>) =>
      withRemoteConfigForTest({ 'abuse_rules.max_active_regex_per_surface': cap }, fn);
    const keyA = `${prefix}_capa`;
    const keyB = `${prefix}_capb`;
    // Room for one more: A goes active (the surface now holds n + 1); B, inactive, asks to go
    // active while there is still room.
    const asked = await capped(n + 2, async () => {
      await created(keyA, regex(`${token}\\d{2}`, true));
      const b = await created(keyB, regex(`${token}\\d{3}`, false));
      const res = await call(
        lead,
        'PATCH',
        `/abuse-rules/${b.id as string}`,
        { reason, ...regex(`${token}\\d{3}`, true) },
        '"1"',
      );
      expect(res.status).toBe(202);
      return (await json(res)).approval_id as string;
    });
    const a = (await ruleOf(keyA))!;
    await capped(n + 1, async () => {
      // A at the cap may still be edited: it is not counted against itself.
      const renamed = await call(
        lead,
        'PATCH',
        `/abuse-rules/${a.id as string}`,
        { reason, ...regex(`${token}\\d{2}`, true), name: 'Renamed at the cap' },
        '"1"',
      );
      expect(renamed.status).toBe(202);
      const id = (await json(renamed)).approval_id as string;
      expect((await access.approvals.approve(actor(second), id, null)).ok).toBe(true);
      // The cap is now full: B's request, asked with room, is refused when approved.
      expect((await access.approvals.approve(actor(second), asked, null)).ok).toBe(false);
      expect(await ruleOf(keyB)).toMatchObject({ is_active: false, version: 1 });
    });
    // Over the cap (lowered under it): switching A off still passes.
    await capped(n, async () => {
      const off = await call(
        lead,
        'PATCH',
        `/abuse-rules/${a.id as string}`,
        { reason, ...regex(`${token}\\d{2}`, false) },
        '"2"',
      );
      expect(off.status).toBe(202);
      const id = (await json(off)).approval_id as string;
      expect((await access.approvals.approve(actor(second), id, null)).ok).toBe(true);
      expect(await ruleOf(keyA)).toMatchObject({ is_active: false, version: 3 });
    });
  });

  test('rule 28: a change names its version; update and disable are their own approvals', async () => {
    const key = `${prefix}_edit`;
    const rule = await created(key, keyword({ is_active: true }));
    const id = rule.id as string;
    const patch = { reason, ...keyword({ is_active: true, name: 'Renamed' }) };
    // P-1206: a refused regex in an edit is 422 with the same reason and position.
    const badEdit = await call(
      lead,
      'PATCH',
      `/abuse-rules/${id}`,
      { reason, ...keyword({ kind: 'regex', pattern: 'a*b*', is_active: true }) },
      '"1"',
    );
    expect(badEdit.status).toBe(422);
    expect((await json(badEdit)).errors).toEqual([
      {
        path: 'pattern',
        code: 'invalid_format',
        message: 'Refused (unbounded_repeat) at position 2',
        reason: 'unbounded_repeat',
        position: 2,
      },
    ]);
    expect((await call(lead, 'PATCH', `/abuse-rules/${id}`, patch)).status).toBe(428);
    expect((await call(lead, 'PATCH', `/abuse-rules/${id}`, patch, '"9"')).status).toBe(412);
    const asked = await call(lead, 'PATCH', `/abuse-rules/${id}`, patch, '"1"');
    expect(asked.status).toBe(202);
    const update = (await json(asked)).approval_id as string;
    expect((await access.approvals.approve(actor(second), update, null)).ok).toBe(true);
    // The 0098 trigger bumps the version.
    expect(await ruleOf(key)).toMatchObject({ version: 2, is_active: true });
    const off = await call(
      lead,
      'PATCH',
      `/abuse-rules/${id}`,
      { reason, ...keyword({ is_active: false }) },
      '"2"',
    );
    expect(off.status).toBe(202);
    const disable = (await json(off)).approval_id as string;
    const [row] = await database.db.execute<{ action: string }>(sql`
      SELECT action FROM admin_approvals WHERE id = ${disable}::uuid`);
    expect(row!.action).toBe('abuse_rule.disable');
    expect((await access.approvals.approve(actor(second), disable, null)).ok).toBe(true);
    expect(await ruleOf(key)).toMatchObject({ version: 3, is_active: false });
  });

  test('an approval overtaken by another change is not executed', async () => {
    const key = `${prefix}_race`;
    const rule = await created(key, keyword());
    const id = rule.id as string;
    const first = await call(
      lead,
      'PATCH',
      `/abuse-rules/${id}`,
      { reason, ...keyword({ name: 'A' }) },
      '"1"',
    );
    const second_ = await call(
      lead,
      'PATCH',
      `/abuse-rules/${id}`,
      { reason, ...keyword({ name: 'B' }) },
      '"1"',
    );
    const a = (await json(first)).approval_id as string;
    const b = (await json(second_)).approval_id as string;
    expect((await access.approvals.approve(actor(second), a, null)).ok).toBe(true);
    expect((await access.approvals.approve(actor(second), b, null)).ok).toBe(false);
    expect(await ruleOf(key)).toMatchObject({ version: 2 });
  });

  test('the hits page names abuse_rules.hits_top_members members, the most hit first, read per request (P-1007)', async () => {
    const rule = await created(`${prefix}_top`, keyword());
    const id = rule.id as string;
    const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
      max: 1,
      onnotice: () => {},
    });
    const members: string[] = [];
    try {
      for (const n of [1, 2]) {
        const [row] = await owner<{ id: string }[]>`
          INSERT INTO users (email, first_name)
          VALUES (${`rules.${run}.top${n}@example.test`}, 'Synthetic')
          RETURNING id::text AS id`;
        members.push(row!.id);
      }
      const [most, next] = members as [string, string];
      await owner`
        INSERT INTO abuse_rule_hits (rule_id, user_id, surface, action_taken)
        VALUES (${id}, ${most}, 'bio', 'flag'), (${id}, ${most}, 'bio', 'flag'),
               (${id}, ${next}, 'bio', 'flag')`;
      const top = async () =>
        (
          (await json(await call(reader, 'GET', `/abuse-rules/${id}/hits?days=7&limit=25`)))
            .summary as { top_members: { member: { user_id: string } }[] }
        ).top_members.map((row) => row.member.user_id);
      topMembers = 1;
      expect(await top()).toEqual([most]);
      topMembers = 2;
      expect(await top()).toEqual([most, next]);
    } finally {
      topMembers = 20;
      if (members.length > 0) await owner`DELETE FROM users WHERE id IN ${owner(members)}`;
      await owner.end();
    }
  });

  test('the list: version, hits over 7 days, the pending change; filters', async () => {
    const key = `${prefix}_listed`;
    const rule = await created(key, keyword());
    const id = rule.id as string;
    const owner = postgres(process.env.DATABASE_MIGRATION_URL ?? '', {
      max: 1,
      onnotice: () => {},
    });
    try {
      await owner`
        INSERT INTO abuse_rule_hits (rule_id, surface, action_taken, created_at)
        VALUES (${id}, 'status_note', 'flag', now() - interval '1 day'),
               (${id}, 'status_note', 'flag', now() - interval '2 days'),
               (${id}, 'bio', 'flag', now() - interval '20 days'),
               (${id}, 'bio', 'flag', now() - interval '40 days')`;
    } finally {
      await owner.end();
    }
    await call(
      lead,
      'PATCH',
      `/abuse-rules/${id}`,
      { reason, ...keyword({ name: 'Pending' }) },
      '"1"',
    );
    const res = await call(reader, 'GET', `/abuse-rules?limit=100&sort=hits_7d:desc&kind=keyword`);
    expect(res.status).toBe(200);
    const items = (await json(res)).items as Json[];
    const item = items.find((r) => r.key === key)!;
    expect(item).toMatchObject({ version: 1, hits_7d: 2, is_active: false });
    expect(item.pending_approval_id).toEqual(expect.any(String));
    expect((item.updated_by as Json).admin_id).toBe(lead.adminId);
    // Ordered by hits.
    const hits = items.map((r) => r.hits_7d as number);
    expect(hits).toEqual([...hits].sort((x, y) => y - x));
    expect(
      (
        (await json(await call(reader, 'GET', '/abuse-rules?limit=100&kind=regex'))).items as Json[]
      ).map((r) => r.key),
    ).not.toContain(key);

    // Rule 31: the hits page holds ids, enums and counts, no text.
    const hitsRes = await call(reader, 'GET', `/abuse-rules/${id}/hits?days=30&limit=25`);
    const page = await json(hitsRes);
    expect({ status: hitsRes.status, body: hitsRes.status === 200 ? null : page }).toEqual({
      status: 200,
      body: null,
    });
    // Within 30 days, newest first.
    expect((page.items as Json[]).map((h) => h.surface)).toEqual([
      'status_note',
      'status_note',
      'bio',
    ]);
    expect(page.has_more).toBe(false);
    // The window: 7 days holds the two recent hits; 90 the one 40 days back as well.
    const week = await json(await call(reader, 'GET', `/abuse-rules/${id}/hits?days=7&limit=25`));
    expect((week.items as Json[]).map((h) => h.surface)).toEqual(['status_note', 'status_note']);
    expect((week.summary as Json).by_surface).toEqual([{ surface: 'status_note', count: 2 }]);
    const quarter = await json(
      await call(reader, 'GET', `/abuse-rules/${id}/hits?days=90&limit=25`),
    );
    expect((quarter.items as unknown[]).length).toBe(4);
    expect(page.summary).toMatchObject({
      by_surface: [
        { surface: 'status_note', count: 2 },
        { surface: 'bio', count: 1 },
      ],
      by_action: [{ action: 'flag', count: 3 }],
      top_members: [],
    });
    expect((await call(reader, 'GET', `/abuse-rules/${crypto.randomUUID()}/hits`)).status).toBe(
      404,
    );
  });

  test('rule 31: the test panel records nothing, keeps counts only, and is rate-limited', async () => {
    const key = `${prefix}_tested`;
    const rule = await created(key, keyword({ action: 'block_inline' }));
    const id = rule.id as string;
    const before = await database.db.execute<{ hits: number; failures: number }>(sql`
      SELECT (SELECT count(*)::int FROM abuse_rule_hits WHERE rule_id = ${id}::uuid) AS hits,
             (SELECT count(*)::int FROM abuse_rule_failures WHERE rule_id = ${id}::uuid) AS failures`);
    // The stored rule (inactive) alone matches; the live set does not run it.
    const stored = await call(reader, 'POST', `/abuse-rules/${id}/test`, {
      sample: `hello ${token} there`,
      surface: 'status_note',
    });
    expect(stored.status).toBe(200);
    expect(await json(stored)).toEqual({
      rule: 'block_inline',
      rule_set: 'no_match',
      matched_rule_keys: [],
    });
    // A draft takes its place in the live set.
    const draft = await call(reader, 'POST', `/abuse-rules/${id}/test`, {
      sample: `hello ${token} there`,
      surface: 'status_note',
      draft: {
        kind: 'keyword',
        pattern: token,
        action: 'warn_receiver',
        applies_to: ['status_note'],
      },
    });
    expect(await json(draft)).toEqual({
      rule: 'warn_receiver',
      rule_set: 'warn_receiver',
      matched_rule_keys: [key],
    });
    // A refused draft pattern is 422 on draft.pattern.
    const bad = await call(reader, 'POST', `/abuse-rules/${id}/test`, {
      sample: 'x',
      surface: 'status_note',
      draft: { kind: 'regex', pattern: '(a+)+$', action: 'flag', applies_to: ['status_note'] },
    });
    expect(bad.status).toBe(422);
    // P-1206 (GAP-MOD09-99): the dry run's refusal carries the reason and position too.
    expect((await json(bad)).errors).toEqual([
      {
        path: 'draft.pattern',
        code: 'invalid_format',
        message: 'Refused (nested_quantifier) at position 0',
        reason: 'nested_quantifier',
        position: 0,
      },
    ]);
    const after = await database.db.execute<{ hits: number; failures: number }>(sql`
      SELECT (SELECT count(*)::int FROM abuse_rule_hits WHERE rule_id = ${id}::uuid) AS hits,
             (SELECT count(*)::int FROM abuse_rule_failures WHERE rule_id = ${id}::uuid) AS failures`);
    expect(after).toEqual(before);
    const audit = await database.db.execute<{ after: Json | null }>(sql`
      SELECT after FROM admin_audit_log WHERE action = 'abuse_rule.test' AND target_id = ${id}
       ORDER BY id`);
    expect(audit.length).toBe(2);
    expect(JSON.stringify(audit.map((row) => row.after))).not.toContain(token);
    // 30 a minute per admin (0107): the 31st run in the window is refused.
    const statuses: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      statuses.push(
        (
          await call(lead, 'POST', `/abuse-rules/${id}/test`, {
            sample: 'x',
            surface: 'status_note',
          })
        ).status,
      );
    }
    expect(statuses.filter((s) => s === 200).length).toBe(30);
    expect(
      (await call(lead, 'POST', `/abuse-rules/${id}/test`, { sample: 'x', surface: 'status_note' }))
        .status,
    ).toBe(429);
    // P-1205: the new-rule dry run spends the same allowance.
    expect(
      (
        await call(lead, 'POST', '/abuse-rules/test', {
          sample: 'x',
          surface: 'status_note',
          draft: { kind: 'keyword', pattern: 'x', action: 'flag', applies_to: ['status_note'] },
        })
      ).status,
    ).toBe(429);
  });

  // GAP-MOD09-90 (P-1205, TRX-979): a rule not yet saved, tried before it is sent for approval.
  test('P-1205: a new rule is tried on a sample; nothing is kept but counts; a catastrophic pattern never runs', async () => {
    const draftAudits = async () =>
      database.db.execute<{ after: Json | null; target_type: string | null }>(sql`
        SELECT after, target_type FROM admin_audit_log
         WHERE action = 'abuse_rule.test' AND target_id IS NULL AND admin_id = ${second.adminId}::uuid
         ORDER BY id`);
    const failures = async () =>
      (
        await database.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM abuse_rule_failures`)
      )[0]!.n;
    const failuresBefore = await failures();
    const auditsBefore = (await draftAudits()).length;
    const tried = await call(second, 'POST', '/abuse-rules/test', {
      sample: `hello ${token} there`,
      surface: 'status_note',
      draft: {
        kind: 'keyword',
        pattern: token,
        action: 'warn_receiver',
        applies_to: ['status_note'],
      },
    });
    expect(tried.status).toBe(200);
    // No live rule here holds this run's token, so only the draft matches.
    expect(await json(tried)).toEqual({
      rule: 'warn_receiver',
      rule_set: 'warn_receiver',
      matched_rule_keys: [],
    });
    const elsewhere = await call(second, 'POST', '/abuse-rules/test', {
      sample: `hello ${token} there`,
      surface: 'status_note',
      draft: { kind: 'keyword', pattern: token, action: 'flag', applies_to: ['bio'] },
    });
    expect(await json(elsewhere)).toEqual({
      rule: 'flag',
      rule_set: 'no_match',
      matched_rule_keys: [],
    });
    // The coordinator's condition: a known catastrophic pattern is refused (422 on draft.pattern)
    // before any evaluation: no audit row (the run never happened) and no failure recorded.
    const catastrophic = await call(second, 'POST', '/abuse-rules/test', {
      sample: `${'a'.repeat(1999)}!`,
      surface: 'status_note',
      draft: { kind: 'regex', pattern: '(a+)+$', action: 'flag', applies_to: ['status_note'] },
    });
    expect(catastrophic.status).toBe(422);
    expect((await json(catastrophic)).errors).toEqual([
      expect.objectContaining({
        path: 'draft.pattern',
        code: 'invalid_format',
        message: 'Refused (nested_quantifier) at position 0',
      }),
    ]);
    // Over the length cap the body itself is refused.
    expect(
      (
        await call(second, 'POST', '/abuse-rules/test', {
          sample: 'x',
          surface: 'status_note',
          draft: {
            kind: 'keyword',
            pattern: 'x'.repeat(2001),
            action: 'flag',
            applies_to: ['status_note'],
          },
        })
      ).status,
    ).toBe(422);
    const audits = await draftAudits();
    expect(audits.length - auditsBefore).toBe(2);
    expect(audits.slice(auditsBefore).map((row) => row.target_type)).toEqual([
      'abuse_rules',
      'abuse_rules',
    ]);
    expect(audits.slice(auditsBefore).map((row) => row.after)).toEqual([
      { sample_length: token.length + 12, matched_rules: 1 },
      { sample_length: token.length + 12, matched_rules: 0 },
    ]);
    expect(JSON.stringify(audits.map((row) => row.after))).not.toContain(token);
    expect(await failures()).toBe(failuresBefore);
    // Staff who cannot read cases cannot try one.
    expect(
      (
        await call(outsider, 'POST', '/abuse-rules/test', {
          sample: 'x',
          surface: 'status_note',
          draft: { kind: 'keyword', pattern: 'x', action: 'flag', applies_to: ['status_note'] },
        })
      ).status,
    ).toBe(403);
  });
});
