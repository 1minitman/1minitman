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
import { postgresResearch } from './index';

// A35 research on PostgreSQL (MOD-18-API-06, P-0954; MOD-18 plan §4.1, rules 21–28). Every study is
// this run's own (code `T954-…`) and removed after, with its tasks, participants, sessions and
// findings; the audit rows stay (append-only). Paths are written whole, as the contract freeze
// reads them.

type Json = Record<string, unknown>;
type Who = { adminId: string; cookie: string };

const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('A35 research on PostgreSQL (P-0954)', () => {
  let database: Database;
  let access: AdminAccess;
  let app: ReturnType<typeof createApp>;
  const run = crypto.randomUUID().slice(0, 8);
  const letters = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)] ?? 'a');
  const admins: string[] = [];
  const roleIds: string[] = [];
  const studies: string[] = [];
  let researcher: Who;
  let reader: Who;
  let n = 0;

  const makeAdmin = async (label: string, permissions: string[]): Promise<Who> => {
    const adminId = await withAdminTx(database, async (tx) => {
      const [role] = await tx
        .insert(adminRoles)
        .values({
          key: `t_research_${label}_${letters}`,
          name: `Test ${label}`,
          description: 'A35 test role',
        })
        .returning({ id: adminRoles.id });
      roleIds.push(role!.id);
      await tx
        .insert(adminRolePermissions)
        .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email: `a35.${label}.${run}@1minit.com`,
          fullName: 'Synthetic A35',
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
    return {
      adminId,
      cookie: sessionCookie('local', issued.token, new Date(Date.now() + 3_600_000)).split(';')[0]!,
    };
  };

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 6 });
    access = createAdminAccess({ appEnv: 'local', database });
    researcher = await makeAdmin('researcher', ['research.manage', 'analytics.read']);
    reader = await makeAdmin('reader', ['analytics.read']);
    const base = testAppDeps();
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe },
        research: postgresResearch(database),
      },
    });
  });

  afterAll(async () => {
    await withSharedTablesLock(
      () =>
        withAdminTx(database, async (tx) => {
          await tx.execute(
            sql`DELETE FROM research_studies WHERE id = ANY(${`{${studies.join(',')}}`}::uuid[])`,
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

  const reason = 'usability round set-up for the synthetic study';
  const call = (who: Who, method: string, path: string, body?: Json) =>
    app.request(path, {
      method,
      headers: {
        cookie: who.cookie,
        'cf-connecting-ip': '203.0.113.9',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify({ ...body, reason }) }),
    });
  const json = async (res: Response) => (await res.json()) as Json;
  const ok = async (res: Response, status = 200) => {
    if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(await res.json())}`);
    return json(res);
  };
  const auditOf = async (targetId: string) =>
    (
      await database.db.execute<{ action: string }>(sql`
        SELECT action FROM admin_audit_log WHERE target_id = ${targetId} ORDER BY id`)
    ).map((row) => row.action);

  /** A study with `tasks` tasks (task_no 1…). */
  const study = async (tasks = 2) => {
    n += 1;
    const made = await ok(
      await call(researcher, 'POST', '/admin/v1/research/studies', {
        code: `T954-${run}-${n}`,
        name: 'Synthetic round',
        target_sessions: 3,
      }),
      201,
    );
    const id = made.id as string;
    studies.push(id);
    const taskIds: string[] = [];
    for (let no = 1; no <= tasks; no += 1) {
      const task = await ok(
        await call(researcher, 'POST', `/admin/v1/research/studies/${id}/tasks`, {
          task_no: no,
          title: `Task ${no}`,
          success_criteria: 'reaches the end screen',
          target_time_s: 30,
        }),
        201,
      );
      taskIds.push(task.id as string);
    }
    return { id, taskIds };
  };
  const participant = async (studyId: string, pseudonym: string) =>
    (await ok(
      await call(researcher, 'POST', '/admin/v1/research/participants', {
        study_id: studyId,
        pseudonym,
        age_band: '23-27',
        network: 'wifi',
      }),
      201,
    )) as { id: string };
  const session = async (studyId: string, participantId: string) =>
    (await ok(
      await call(researcher, 'POST', '/admin/v1/research/sessions', {
        study_id: studyId,
        participant_id: participantId,
        started_at: new Date().toISOString(),
      }),
      201,
    )) as { id: string };
  const results = (sessionId: string, items: Json[]) =>
    call(researcher, 'PUT', `/admin/v1/research/sessions/${sessionId}/task-results`, {
      results: items,
    });
  const BEST = [5, 1, 5, 1, 5, 1, 5, 1, 5, 1];
  const WORST = [1, 5, 1, 5, 1, 5, 1, 5, 1, 5];

  // P-0994 (TRX-769): the research edits take an Idempotency-Key; without one, nothing runs.
  test('the research edits: without an Idempotency-Key each is 400 idempotency_key_required (P-0994)', async () => {
    const id = crypto.randomUUID();
    for (const [method, path] of [
      ['PATCH', `/admin/v1/research/studies/${id}`],
      ['PATCH', `/admin/v1/research/studies/${id}/tasks/${id}`],
      ['PATCH', `/admin/v1/research/participants/${id}`],
      ['PATCH', `/admin/v1/research/sessions/${id}`],
      ['PUT', `/admin/v1/research/sessions/${id}/task-results`],
      ['PATCH', `/admin/v1/research/findings/${id}`],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: {
          cookie: researcher.cookie,
          'cf-connecting-ip': '203.0.113.9',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ reason }),
      });
      expect([method, path, res.status]).toEqual([method, path, 400]);
      expect(((await res.json()) as Json).reason).toBe('idempotency_key_required');
    }
  });

  test('studies: added (a code used twice is 409), read, listed and edited, audited; a reader reads but cannot write', async () => {
    const { id } = await study(0);
    const code = `T954-${run}-${n}`;
    expect(
      (await call(researcher, 'POST', '/admin/v1/research/studies', { code, name: 'Again' }))
        .status,
    ).toBe(409);
    expect(await ok(await call(reader, 'GET', `/admin/v1/research/studies/${id}`))).toMatchObject({
      id,
      code,
      status: 'planned',
      target_sus: 80,
      target_trust: 8,
      target_task_success: 0.9,
      target_sessions: 3,
    });
    const list = await ok(await call(reader, 'GET', '/admin/v1/research/studies'));
    expect((list.items as Json[]).some((s) => s.id === id)).toBe(true);
    expect(
      await ok(
        await call(researcher, 'PATCH', `/admin/v1/research/studies/${id}`, {
          target_sus: 75,
          status: 'running',
        }),
      ),
    ).toMatchObject({ target_sus: 75, status: 'running' });
    expect(
      (await call(reader, 'PATCH', `/admin/v1/research/studies/${id}`, { status: 'closed' }))
        .status,
    ).toBe(403);
    expect(
      (await call(reader, 'POST', '/admin/v1/research/studies', { code: `${code}-x`, name: 'No' }))
        .status,
    ).toBe(403);
    expect(await auditOf(id)).toEqual(['research.study.create', 'research.study.update']);
  });

  test('tasks: added in order (a task number used twice is 409), listed and edited, audited on the study', async () => {
    const { id, taskIds } = await study(2);
    expect(
      (
        await call(researcher, 'POST', `/admin/v1/research/studies/${id}/tasks`, {
          task_no: 2,
          title: 'Twice',
          success_criteria: 'none',
        })
      ).status,
    ).toBe(409);
    await ok(
      await call(researcher, 'PATCH', `/admin/v1/research/studies/${id}/tasks/${taskIds[1]}`, {
        title: 'Read a spec',
        target_time_s: 45,
      }),
    );
    const listed = await ok(
      await call(researcher, 'GET', `/admin/v1/research/studies/${id}/tasks`),
    );
    expect((listed.items as Json[]).map((t) => [t.task_no, t.title, t.target_time_s])).toEqual([
      [1, 'Task 1', 30],
      [2, 'Read a spec', 45],
    ]);
    expect((await call(reader, 'GET', `/admin/v1/research/studies/${id}/tasks`)).status).toBe(403);
    expect(await auditOf(id)).toEqual([
      'research.study.create',
      'research.study.update',
      'research.study.update',
      'research.study.update',
    ]);
  });

  test('participants: pseudonyms only (rule 27), one per study, edited and audited', async () => {
    const { id } = await study(0);
    const p = await participant(id, 'P01');
    expect(
      (
        await call(researcher, 'POST', '/admin/v1/research/participants', {
          study_id: id,
          pseudonym: 'P01',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(researcher, 'POST', '/admin/v1/research/participants', {
          study_id: id,
          pseudonym: 'Ada',
        })
      ).status,
    ).toBe(422);
    await ok(
      await call(researcher, 'PATCH', `/admin/v1/research/participants/${p.id}`, {
        device_model: 'Tecno Spark',
        incentive_minor: 500000,
        incentive_currency: 'NGN',
      }),
    );
    const listed = await ok(
      await call(researcher, 'GET', `/admin/v1/research/participants?study_id=${id}`),
    );
    const [row] = listed.items as Json[];
    expect(Object.keys(row!).sort()).toEqual([
      'age_band',
      'consent_signed_at',
      'device_model',
      'gender',
      'id',
      'incentive_currency',
      'incentive_minor',
      'incentive_paid_at',
      'network',
      'pseudonym',
      'study_id',
    ]);
    expect(row).toMatchObject({
      pseudonym: 'P01',
      device_model: 'Tecno Spark',
      incentive_minor: 500000,
    });
    expect(await auditOf(p.id)).toEqual([
      'research.participant.create',
      'research.participant.update',
    ]);
  });

  test('sessions: one per participant per study (rule 28); ten SUS answers 1–5 or none (rule 21); completion needs every task (rule 22) and is final', async () => {
    const { id, taskIds } = await study(2);
    const other = await study(0);
    const p = await participant(id, 'P01');
    const stranger = await participant(other.id, 'P02');
    const s = await session(id, p.id);
    expect(
      (
        await call(researcher, 'POST', '/admin/v1/research/sessions', {
          study_id: id,
          participant_id: p.id,
          started_at: new Date().toISOString(),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(researcher, 'POST', '/admin/v1/research/sessions', {
          study_id: id,
          participant_id: stranger.id,
          started_at: new Date().toISOString(),
        })
      ).status,
    ).toBe(422);
    const patch = (body: Json) =>
      call(researcher, 'PATCH', `/admin/v1/research/sessions/${s.id}`, body);
    // Rule 21: nine answers, or an answer of 0 or 6, is refused; trust is 0–10.
    expect((await patch({ sus_responses: BEST.slice(0, 9) })).status).toBe(422);
    expect((await patch({ sus_responses: [0, ...BEST.slice(1)] })).status).toBe(422);
    expect((await patch({ sus_responses: [6, ...BEST.slice(1)] })).status).toBe(422);
    expect((await patch({ trust_score: 11 })).status).toBe(422);
    // A draft saves partial answers; the score is the database's (rule 23).
    expect(
      await ok(
        await patch({ draft: { step: 'sus', answered: 4 }, sus_responses: BEST, trust_score: 9 }),
      ),
    ).toMatchObject({ draft: { step: 'sus', answered: 4 }, sus_score: 100, completed_at: null });
    // Rule 22: one task without a result, the session cannot complete.
    await ok(await results(s.id, [{ task_id: taskIds[0], outcome: 'success' }]));
    const early = await patch({ complete: true });
    expect([early.status, (await json(early)).reason]).toEqual([409, 'illegal_state']);
    await ok(
      await results(s.id, [
        { task_id: taskIds[0], outcome: 'success' },
        { task_id: taskIds[1], outcome: 'fail', time_on_task_s: 50 },
      ]),
    );
    const done = await ok(await patch({ complete: true, promise_check: true }));
    expect(typeof done.completed_at).toBe('string');
    // Completed is final: neither the answers nor the results change.
    expect((await patch({ trust_score: 2 })).status).toBe(409);
    expect((await results(s.id, [])).status).toBe(409);
    expect(
      await ok(await call(researcher, 'GET', `/admin/v1/research/sessions/${s.id}`)),
    ).toMatchObject({
      sus_score: 100,
      trust_score: 9,
      promise_check: true,
    });
    const listed = await ok(
      await call(researcher, 'GET', `/admin/v1/research/sessions?study_id=${id}`),
    );
    expect((listed.items as Json[]).map((x) => x.id)).toEqual([s.id]);
    expect(await auditOf(s.id)).toEqual([
      'research.session.create',
      'research.session.update',
      'research.session.update',
      'research.session.update',
      'research.session.complete',
    ]);
  });

  test('task results: the full set replaces what was saved; a task of another study, or one task twice, is refused', async () => {
    const { id, taskIds } = await study(2);
    const other = await study(1);
    const p = await participant(id, 'P01');
    const s = await session(id, p.id);
    await ok(
      await results(s.id, [
        { task_id: taskIds[0], outcome: 'partial', error_count: 2, notes: 'hesitated' },
        { task_id: taskIds[1], outcome: 'success', time_on_task_s: 20 },
      ]),
    );
    const replaced = await ok(await results(s.id, [{ task_id: taskIds[1], outcome: 'fail' }]));
    expect((replaced.items as Json[]).map((r) => [r.task_id, r.outcome])).toEqual([
      [taskIds[1], 'fail'],
    ]);
    expect((await results(s.id, [{ task_id: other.taskIds[0], outcome: 'success' }])).status).toBe(
      422,
    );
    expect(
      (
        await results(s.id, [
          { task_id: taskIds[0], outcome: 'success' },
          { task_id: taskIds[0], outcome: 'fail' },
        ])
      ).status,
    ).toBe(422);
  });

  test('findings: added and edited; risk accepted only on a wont_fix finding (rule 26), cleared when it leaves wont_fix; audited', async () => {
    const { id } = await study(0);
    const f = await ok(
      await call(researcher, 'POST', '/admin/v1/research/findings', {
        study_id: id,
        theme: 'The 60-second timer feels rushed',
        severity: 'major',
        mentioned_by: 2,
        screen_codes: ['D3', 'D4'],
      }),
      201,
    );
    const fid = f.id as string;
    const patch = (body: Json) =>
      call(researcher, 'PATCH', `/admin/v1/research/findings/${fid}`, body);
    const refused = await patch({ accept_risk: true, risk_note: 'kept by design' });
    expect([refused.status, ((await json(refused)).errors as Json[])[0]]).toMatchObject([
      422,
      { path: 'accept_risk', code: 'not_allowed' },
    ]);
    expect(
      await ok(
        await patch({
          mentioned_by: 3,
          status: 'wont_fix',
          accept_risk: true,
          risk_note: 'kept by design',
        }),
      ),
    ).toMatchObject({
      mentioned_by: 3,
      status: 'wont_fix',
      risk_accepted_by: researcher.adminId,
      risk_note: 'kept by design',
    });
    expect(await ok(await patch({ status: 'fixing' }))).toMatchObject({
      status: 'fixing',
      risk_accepted_by: null,
      risk_accepted_at: null,
      risk_note: null,
    });
    const listed = await ok(
      await call(researcher, 'GET', `/admin/v1/research/findings?study_id=${id}`),
    );
    expect((listed.items as Json[]).map((x) => x.id)).toEqual([fid]);
    expect(await auditOf(fid)).toEqual([
      'research.finding.create',
      'research.finding.update',
      'research.finding.update',
    ]);
  });

  test('rule 25: the pass bar fails only on a finding raised by 3 or more and not fixed, and passes again once it is fixed', async () => {
    const { id } = await study(1);
    const bar = async () =>
      ((await ok(await call(reader, 'GET', `/admin/v1/research/studies/${id}/summary`))) as Json)
        .pass_bar_strict;
    const finding = async (theme: string, mentioned_by: number) =>
      (await ok(
        await call(researcher, 'POST', '/admin/v1/research/findings', {
          study_id: id,
          theme,
          severity: 'major',
          mentioned_by,
        }),
        201,
      )) as Json & { id: string };
    expect(await bar()).toBe(true);
    await finding('Raised by two', 2);
    expect(await bar()).toBe(true);
    const three = await finding('Raised by three', 3);
    expect(await bar()).toBe(false);
    await ok(
      await call(researcher, 'PATCH', `/admin/v1/research/findings/${three.id}`, {
        status: 'fixed',
      }),
    );
    expect(await bar()).toBe(true);
  });

  test('the scorecard: completed sessions only; all-best SUS is 100 and all-worst 0; success leaves out critical errors (rule 24); per-task median time; the pass bar both ways (rule 25)', async () => {
    const { id, taskIds } = await study(2);
    const complete = async (pseudonym: string, sus: number[], trust: number, items: Json[]) => {
      const p = await participant(id, pseudonym);
      const s = await session(id, p.id);
      await ok(await results(s.id, items));
      await ok(
        await call(researcher, 'PATCH', `/admin/v1/research/sessions/${s.id}`, {
          sus_responses: sus,
          trust_score: trust,
          explains_spec: true,
          complete: true,
        }),
      );
    };
    await complete('P01', BEST, 10, [
      { task_id: taskIds[0], outcome: 'success', time_on_task_s: 20 },
      { task_id: taskIds[1], outcome: 'success', time_on_task_s: 40 },
    ]);
    await complete('P02', WORST, 6, [
      { task_id: taskIds[0], outcome: 'success', critical_error: true, time_on_task_s: 30 },
      { task_id: taskIds[1], outcome: 'fail', time_on_task_s: 60 },
    ]);
    // A draft with all-best answers and two successes: left out of every figure.
    const draft = await participant(id, 'P03');
    const ds = await session(id, draft.id);
    await ok(
      await results(ds.id, [{ task_id: taskIds[0], outcome: 'success', time_on_task_s: 5 }]),
    );
    await ok(
      await call(researcher, 'PATCH', `/admin/v1/research/sessions/${ds.id}`, {
        sus_responses: BEST,
        trust_score: 10,
      }),
    );
    // A finding raised by 3, won't fix, risk accepted: strict fails, the other reading passes.
    const f = await ok(
      await call(researcher, 'POST', '/admin/v1/research/findings', {
        study_id: id,
        theme: 'Spec timer',
        severity: 'minor',
        mentioned_by: 3,
      }),
      201,
    );
    await ok(
      await call(researcher, 'PATCH', `/admin/v1/research/findings/${f.id as string}`, {
        status: 'wont_fix',
        accept_risk: true,
        risk_note: 'by design',
      }),
    );
    const summary = await ok(await call(reader, 'GET', `/admin/v1/research/studies/${id}/summary`));
    // By hand over P01 and P02: SUS (100 + 0) / 2 = 50; trust (10 + 6) / 2 = 8; task success 2 of 4
    // results (P02's task 1 had a critical error) = 0.5.
    expect(summary).toMatchObject({
      study_id: id,
      sessions: 2,
      target_sessions: 3,
      mean_sus: 50,
      mean_trust: 8,
      task_success_rate: 0.5,
      met: { sus: false, trust: true, task_success: false, sessions: false },
      per_task: [
        {
          task_no: 1,
          attempts: 2,
          successes: 1,
          success_rate: 0.5,
          median_time_s: 25,
          target_time_s: 30,
        },
        {
          task_no: 2,
          attempts: 2,
          successes: 1,
          success_rate: 0.5,
          median_time_s: 50,
          target_time_s: 30,
        },
      ],
      observations: {
        promise_check: { yes: 0, no: 0, unknown: 2 },
        explains_spec: { yes: 2, no: 0, unknown: 0 },
      },
      pass_bar_strict: false,
      pass_bar_with_accepted_risk: true,
    });
    expect((summary.accepted_risk_findings as Json[]).map((x) => x.id)).toEqual([f.id]);
    expect(
      (
        await call(
          reader,
          'GET',
          '/admin/v1/research/studies/00000000-0000-0000-0000-000000000000/summary',
        )
      ).status,
    ).toBe(404);
  });

  test('audit rows keep free text masked: a session comment and a risk note never appear as typed', async () => {
    const { id, taskIds } = await study(1);
    const p = await participant(id, 'P01');
    const s = await session(id, p.id);
    const comment = `P01 mentioned a friend called Zainab ${run}`;
    await ok(
      await call(researcher, 'PATCH', `/admin/v1/research/sessions/${s.id}`, { comments: comment }),
    );
    await ok(
      await results(s.id, [{ task_id: taskIds[0], outcome: 'success', notes: `note ${run}` }]),
    );
    const f = await ok(
      await call(researcher, 'POST', '/admin/v1/research/findings', {
        study_id: id,
        theme: `Theme ${run}`,
        severity: 'minor',
      }),
      201,
    );
    const note = `accepted after a call with Zainab ${run}`;
    await ok(
      await call(researcher, 'PATCH', `/admin/v1/research/findings/${f.id as string}`, {
        status: 'wont_fix',
        accept_risk: true,
        risk_note: note,
      }),
    );
    const rows = await database.db.execute<{ before: unknown; after: unknown }>(sql`
      SELECT before, after FROM admin_audit_log
       WHERE target_id IN (${s.id}, ${f.id as string}) ORDER BY id`);
    const text = JSON.stringify(rows);
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const typed of [comment, note, `Theme ${run}`, 'Zainab'])
      expect(text).not.toContain(typed);
    // The plain fields stay readable: the finding's status is written as it is.
    expect(text).toContain('wont_fix');
  });

  test('export: queued as the A35 research CSV for the study, audited research.export; an unknown study 404, another format 422', async () => {
    const { id } = await study(1);
    const queued = await call(researcher, 'POST', `/admin/v1/research/studies/${id}/export`, {
      format: 'csv',
    });
    expect(queued.status).toBe(202);
    const row = await json(queued);
    expect(row).toMatchObject({
      module: 'A35',
      kind: 'research_sessions',
      format: 'csv',
      status: 'queued',
    });
    const [stored] = await database.db.execute<{ filters: Json; permission_key: string }>(sql`
      SELECT filters, permission_key FROM admin_exports WHERE id = ${row.id as string}::uuid`);
    expect(stored).toEqual({ filters: { study_id: id }, permission_key: 'research.manage' });
    expect(await auditOf(row.id as string)).toEqual(['research.export']);
    expect(
      (
        await call(
          researcher,
          'POST',
          '/admin/v1/research/studies/00000000-0000-0000-0000-000000000000/export',
          { format: 'csv' },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(researcher, 'POST', `/admin/v1/research/studies/${id}/export`, {
          format: 'xlsx',
        })
      ).status,
    ).toBe(422);
    expect(
      (await call(reader, 'POST', `/admin/v1/research/studies/${id}/export`, { format: 'csv' }))
        .status,
    ).toBe(403);
    await database.db.execute(sql`DELETE FROM admin_exports WHERE id = ${row.id as string}::uuid`);
  });
});
