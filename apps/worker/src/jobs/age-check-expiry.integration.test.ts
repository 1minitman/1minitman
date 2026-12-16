import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  AGE_CHECK_EXPIRE_ACTION,
  createDatabase,
  expireAgeChecks,
  type Database,
} from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { ageCheckExpiryStep } from './cases-release-stale';

// The age-check expiry step of cases.release_stale as app_worker (MOD-09-WRK-01 part, P-0619;
// MOD-09 plan §4.2, §8; TRX-049, TRX-282, TRX-409). Every run is limited to this file's own requests
// (`onlyIds`); its members, cases and requests are removed after. The audit rows it writes stay: the
// log is append-only.

describe.skipIf(!databaseTestsReady)('age-check expiry (cases.release_stale)', () => {
  let worker: Database;
  let other: Database;
  const users: string[] = [];
  const cases: string[] = [];
  const req: Record<string, string> = {};
  const caseOf: Record<string, string> = {};
  const memberOf: Record<string, string> = {};
  /**
   * The admin who asked: an age check keeps their claim while the case waits (P-0490's store).
   * Inserted `invited` (no password needed); only its id is used.
   */
  let asker = '';

  /**
   * A member asked for an age check: hidden with `age_check`, a report case (status `caseStatus`),
   * and a request in `status`, due `dueIn` from now (negative: overdue), with an ID sent if `sent`.
   */
  const ask = async (
    tag: string,
    opts: { status?: string; dueIn: string; sent?: boolean; caseStatus?: string },
  ) => {
    const userId = crypto.randomUUID();
    await worker.sql`
      INSERT INTO users (id, email, first_name, status, onboarding_step)
      VALUES (${userId}, ${`ace-${tag.toLowerCase()}-${userId}@example.invalid`}, 'Test', 'active', 10)`;
    users.push(userId);
    memberOf[tag] = userId;
    await worker.sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                            is_hidden, hidden_reason)
      VALUES (${userId}, ${`Ace${tag}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              true, 'age_check')`;
    const caseStatus = opts.caseStatus ?? 'awaiting_member';
    const [kase] = await worker.sql<{ id: string }[]>`
      INSERT INTO moderation_cases (kind, source_table, source_id, subject_user_id, sla_due_at,
                                    status, decided_at, decision, claimed_by, claimed_at)
      VALUES ('report', 'reports', ${crypto.randomUUID()}, ${userId},
              now() - interval '9 days', ${caseStatus}::case_status_t,
              ${caseStatus === 'decided' ? new Date().toISOString() : null}::timestamptz,
              ${caseStatus === 'decided' ? 'dismiss' : null},
              ${caseStatus === 'awaiting_member' ? asker : null}::uuid,
              ${caseStatus === 'awaiting_member' ? new Date(Date.now() - 9 * 86_400_000).toISOString() : null}::timestamptz)
      RETURNING id::text AS id`;
    cases.push(kase!.id);
    caseOf[tag] = kase!.id;
    const status = opts.status ?? 'open';
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO age_verification_requests (user_id, case_id, status, due_at, decided_at,
                                             submitted_at, created_at)
      VALUES (${userId}, ${kase!.id}, ${status}, now() + ${opts.dueIn}::interval,
              ${status === 'open' ? null : new Date().toISOString()}::timestamptz,
              ${opts.sent ? new Date().toISOString() : null}::timestamptz,
              now() - interval '8 days')
      RETURNING id::text AS id`;
    req[tag] = row!.id;
  };

  const state = async (tag: string) => {
    const [row] = await worker.sql<
      {
        request: string;
        decided: boolean;
        kase: string;
        claimed: string | null;
        sla_kept: boolean;
      }[]
    >`
      SELECT r.status AS request, r.decided_at IS NOT NULL AS decided, c.status::text AS kase,
             c.claimed_by::text AS claimed, c.sla_due_at < now() - interval '8 days' AS sla_kept
        FROM age_verification_requests r JOIN moderation_cases c ON c.id = r.case_id
       WHERE r.id = ${req[tag]!}`;
    return row!;
  };

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 2 });
    other = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 1 });
    const [admin] = await worker.sql<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status)
      VALUES (${`ace.asker.${crypto.randomUUID().slice(0, 8)}@1minit.com`}, 'Synthetic Asker',
              'Asker', 'invited')
      RETURNING id::text AS id`;
    asker = admin!.id;
    await ask('A', { dueIn: '-1 hour' }); // overdue, no ID: expires, the case reopens
    await ask('B', { dueIn: '1 day' }); // not yet due
    await ask('C', { dueIn: '-1 hour', sent: true }); // ID sent: waits for review
    await ask('D', { status: 'passed', dueIn: '-1 hour', caseStatus: 'decided' });
    await ask('E', { status: 'failed', dueIn: '-1 hour', caseStatus: 'decided' });
    await ask('F', { dueIn: '-1 hour', caseStatus: 'decided' }); // overdue; its case already ended
    await ask('G', { dueIn: '-1 hour' }); // the member is sending an ID at that moment
  });

  afterAll(async () => {
    await worker.sql`DELETE FROM age_verification_requests WHERE user_id = ANY(${users}::uuid[])`;
    await worker.sql`DELETE FROM moderation_cases WHERE id = ANY(${cases}::uuid[])`;
    await withSharedTablesLock(
      () => worker.sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`,
    );
    if (asker) await worker.sql`DELETE FROM admin_users WHERE id = ${asker}`;
    await other.close();
    await worker.close();
  });

  // The stand-in for MOD-09-API-05's submit_age_check (#498, migration 0178), which locks the
  // member's newest request FOR UPDATE before it records the ID: when #498 merges up, this test
  // calls submit_age_check itself in place of the bare lock.
  test('submit_age_check stand-in: a request locked by the member’s submit is skipped, then expired by the next run', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = other.sql.begin(async (tx) => {
      await tx`SELECT id FROM age_verification_requests WHERE id = ${req.G!} FOR UPDATE`;
      locked();
      await held;
    });
    await isLocked;
    expect(await expireAgeChecks(worker.sql, { onlyIds: [req.G!] })).toEqual([]);
    release();
    await holder;
    expect(await expireAgeChecks(worker.sql, { onlyIds: [req.G!] })).toEqual([
      { id: req.G!, caseId: caseOf.G!, caseReopened: true },
    ]);
  });

  test('overdue with no ID: expired, the case back in the queue (claim cleared, SLA kept); the rest untouched; a rerun changes nothing', async () => {
    const scope = ['A', 'B', 'C', 'D', 'E', 'F'].map((tag) => req[tag]!);
    expect(await expireAgeChecks(worker.sql, { onlyIds: scope })).toEqual(
      [
        { id: req.A!, caseId: caseOf.A!, caseReopened: true },
        { id: req.F!, caseId: caseOf.F!, caseReopened: false },
      ].sort((x, y) => x.id.localeCompare(y.id)),
    );
    expect(await state('A')).toEqual({
      request: 'expired',
      decided: true,
      kase: 'queued',
      claimed: null,
      sla_kept: true,
    });
    expect((await state('B')).request).toBe('open');
    expect(await state('C')).toMatchObject({
      request: 'open',
      kase: 'awaiting_member',
      claimed: asker,
    });
    expect((await state('D')).request).toBe('passed');
    expect((await state('E')).request).toBe('failed');
    expect(await state('F')).toMatchObject({ request: 'expired', kase: 'decided' });

    // No ban, no restriction, no notification for silence.
    const [effects] = await worker.sql<{ restrictions: number; bells: number }[]>`
      SELECT (SELECT count(*)::int FROM account_restrictions WHERE user_id = ${memberOf.A!}) AS restrictions,
             (SELECT count(*)::int FROM notifications WHERE user_id = ${memberOf.A!}) AS bells`;
    expect(effects).toEqual({ restrictions: 0, bells: 0 });

    // The audit: one system row per expired request, ids and statuses only.
    const audit = await worker.sql<{ actor_kind: string; after: Record<string, unknown> }[]>`
      SELECT actor_kind::text AS actor_kind, after FROM admin_audit_log
       WHERE action = ${AGE_CHECK_EXPIRE_ACTION} AND target_id = ${req.A!}`;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toEqual({
      actor_kind: 'system',
      after: { status: 'expired', case_id: caseOf.A!, case_reopened: true },
    });

    expect(await expireAgeChecks(worker.sql, { onlyIds: scope })).toEqual([]);
  });

  test('after expiry the profile stays hidden (migration 0102’s guard): showing it is refused', async () => {
    await worker.sql`UPDATE profiles SET is_hidden = false, hidden_reason = NULL WHERE user_id = ${memberOf.A!}`;
    const [profile] = await worker.sql<{ is_hidden: boolean; hidden_reason: string | null }[]>`
      SELECT is_hidden, hidden_reason::text AS hidden_reason FROM profiles WHERE user_id = ${memberOf.A!}`;
    expect(profile).toEqual({ is_hidden: true, hidden_reason: 'age_check' });
  });

  test('the step counts what it expired', async () => {
    const before = await worker.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM age_verification_requests WHERE id = ${req.B!} AND status = 'open'`;
    expect(before[0]!.n).toBe(1);
    // The step runs unscoped over the shared database: a number, never a failure.
    const expired = await ageCheckExpiryStep.run(worker, { logger: recordingLogger() });
    expect(typeof expired).toBe('number');
    expect((await state('B')).request).toBe('open');
  });
});
