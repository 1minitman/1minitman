import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import type { CaseActor, RestrictionPort, SanctionRequest } from './application/ports';
import { createCaseExtras } from './index';
import { AGE_CHECK_DUE_DAYS_KEY } from './infrastructure/age-check-store';

// MOD-09-API-06b (P-0490; rule 19, [OD-33]; GAP-MOD09-46 to GAP-MOD09-49, TRX-282) on
// PostgreSQL: asking for and deciding an age check, its two placeholders (503), and migration
// 0102's guard seen through the console's own writes. Every row is synthetic and this run's own;
// the period key and the one age_check reason are set for the run and put back after. The ledger
// is append-only, so its rows stay, unread by others.

const url = process.env.ADMIN_DATABASE_URL;

type Scope = CaseActor['scopes'][number];
const GLOBAL: Scope[] = [{ kind: 'global', value: null }];
const CODE = `possible_minor_t`;

describe.skipIf(!url)('A14 age check on PostgreSQL', () => {
  let database: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const members: string[] = [];
  const cases: string[] = [];
  let n = 0;
  let savedDays: string;
  const sanctions: SanctionRequest[] = [];
  let next: 'applied' | 'pending' = 'applied';
  const fakeRestrictions: RestrictionPort = {
    apply(_tx, _actor, request) {
      sanctions.push(request);
      return Promise.resolve(
        next === 'applied'
          ? { kind: 'applied', actionId: crypto.randomUUID() }
          : {
              kind: 'pending_approval',
              approvalId: '00000000-0000-7000-8000-0000000000aa',
              expiresAt: '2030-01-01T00:00:00.000Z',
            },
      );
    },
  };

  const admin = async (): Promise<string> => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`age.${run}.${n}@1minit.com`}, 'Synthetic Reviewer', ${`R${n}`}, 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id::text AS id`);
    admins.push(row!.id);
    return row!.id;
  };

  const actor = (adminId: string, scopes: Scope[] = GLOBAL): CaseActor => ({
    context: {
      actorKind: 'admin',
      adminId,
      permissionKey: 'cases.claim',
      reason: 'Age check test',
    },
    adminId,
    scopes,
  });

  /** A member with a profile, shown or hidden as `hidden`. */
  const member = async (hidden: string | null = null): Promise<string> => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, country) VALUES (${`age.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`);
    await database.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                            is_hidden, hidden_reason)
      VALUES (${row!.id}::uuid, ${`Age${n}`}, DATE '1999-01-01', 'woman', 'men', 'long_term',
              ${hidden !== null}, ${hidden})`);
    members.push(row!.id);
    return row!.id;
  };

  /** A report case about `subject`, claimed by `claimedBy` (or queued). */
  const reportCase = async (
    subject: string,
    claimedBy: string | null,
    kind = 'report',
  ): Promise<string> => {
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    status, sla_due_at, claimed_by, claimed_at)
      VALUES (${kind}::case_kind_t, ${subject}::uuid, 'reports', uuid_v7(), 'NG',
              ${claimedBy ? 'claimed' : 'queued'}::case_status_t, now() + interval '24 hours',
              ${claimedBy}::uuid, ${claimedBy ? sql`now()` : sql`NULL`})
      RETURNING id::text AS id`);
    cases.push(row!.id);
    return row!.id;
  };

  const setDays = (value: string) =>
    database.db.execute(sql`
      UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${AGE_CHECK_DUE_DAYS_KEY}`);
  const setReason = async (present: boolean) => {
    await database.db.execute(
      sql`DELETE FROM decision_reasons WHERE domain = 'age_check' AND code = ${CODE}`,
    );
    if (present) {
      await database.db.execute(sql`
        INSERT INTO decision_reasons (domain, code, label_key, member_message_key)
        VALUES ('age_check', ${CODE}, 'reason.age_check.test', 'age_check.test')`);
    }
  };

  const profileOf = async (memberId: string) => {
    const [row] = await database.db.execute<{ hidden: boolean; reason: string | null }>(sql`
      SELECT is_hidden AS hidden, hidden_reason AS reason FROM profiles
       WHERE user_id = ${memberId}::uuid`);
    return { ...row! };
  };
  const caseOf = async (caseId: string) => {
    const [row] = await database.db.execute<{ status: string; claimed_by: string | null }>(sql`
      SELECT status::text AS status, claimed_by::text AS claimed_by FROM moderation_cases
       WHERE id = ${caseId}::uuid`);
    return { ...row! };
  };
  const sendId = (ageCheckId: string) =>
    database.db.execute(sql`
      UPDATE age_verification_requests SET submitted_at = now() WHERE id = ${ageCheckId}::uuid`);

  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      return error.code;
    }
  };

  const request = { reason_code: CODE, member_message_key: 'age_check.test' };
  let extras: ReturnType<typeof createCaseExtras>;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    extras = createCaseExtras(database, fakeRestrictions);
    const [row] = await database.db.execute<{ text: string }>(sql`
      SELECT value::text AS text FROM remote_config WHERE key = ${AGE_CHECK_DUE_DAYS_KEY}`);
    savedDays = row!.text;
  });

  afterAll(async () => {
    await setDays(savedDays);
    await setReason(false);
    await withAdminTx(database, async (tx) => {
      const ids = (list: string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;
      await tx.execute(
        sql`DELETE FROM age_verification_requests WHERE user_id = ANY(${ids(members)})`,
      );
      await tx.execute(sql`
        DELETE FROM moderation_cases c WHERE c.id = ANY(${ids(cases)})
           AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
      await tx.execute(sql`
        DELETE FROM users u WHERE u.id = ANY(${ids(members)})
           AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)
           AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.target_user_id = u.id)`);
    });
    await database.close();
  });

  test('placeholders: no period, or no age_check reason, is 503 and nothing changes', async () => {
    const me = await admin();
    const subject = await member();
    const caseId = await reportCase(subject, me);
    await setDays('null');
    await setReason(true);
    const noPeriod = await refusal(extras.requestAgeCheck(actor(me), caseId, request));
    await setDays('14');
    await setReason(false);
    const noReason = await refusal(extras.requestAgeCheck(actor(me), caseId, request));
    await setReason(true);
    expect({
      noPeriod,
      noReason,
      profile: await profileOf(subject),
      case: (await caseOf(caseId)).status,
    }).toEqual({
      noPeriod: 'dependency_unavailable',
      noReason: 'dependency_unavailable',
      profile: { hidden: false, reason: null },
      case: 'claimed',
    });
  });

  test('a request hides the profile as age_check, waits the case, writes the ledger and the audit', async () => {
    await setDays('14');
    await setReason(true);
    const me = await admin();
    const subject = await member();
    const caseId = await reportCase(subject, me);
    const view = await extras.requestAgeCheck(actor(me), caseId, request);
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT round(extract(epoch FROM due_at - created_at) / 86400) AS days, member_message_key,
             requested_by::text AS requested_by
        FROM age_verification_requests WHERE id = ${view.id}::uuid`);
    const ledger = await database.db.execute<{ action: string; reason_code: string }>(sql`
      SELECT action::text AS action, reason_code FROM moderation_actions WHERE case_id = ${caseId}::uuid`);
    const audits = await database.db.execute<{ action: string; permission_key: string }>(sql`
      SELECT action, permission_key FROM admin_audit_log
       WHERE target_type = 'moderation_case' AND target_id = ${caseId}`);
    expect({
      view: { ...view, due_at: typeof view.due_at },
      row: { ...row },
      profile: await profileOf(subject),
      case: (await caseOf(caseId)).status,
      ledger: [...ledger],
      audits: [...audits],
    }).toEqual({
      view: {
        id: view.id,
        case_id: caseId,
        status: 'open',
        due_at: 'string',
        submitted_at: null,
        decided_at: null,
        decided_by: null,
      },
      row: { days: '14', member_message_key: 'age_check.test', requested_by: me },
      profile: { hidden: true, reason: 'age_check' },
      case: 'awaiting_member',
      ledger: [{ action: 'request_age_check', reason_code: CODE }],
      audits: [{ action: 'case.decide', permission_key: 'cases.claim' }],
    });
  });

  test('a profile hidden already keeps its reason; a later lift keeps it hidden as age_check', async () => {
    await setDays('14');
    await setReason(true);
    const me = await admin();
    const subject = await member('main_photo');
    const caseId = await reportCase(subject, me);
    await extras.requestAgeCheck(actor(me), caseId, request);
    const kept = await profileOf(subject);
    // A13's main-photo approval (moderation-store.ts): lifts only `main_photo`.
    await database.db.execute(sql`
      UPDATE profiles SET is_hidden = false, hidden_reason = NULL
       WHERE user_id = ${subject}::uuid AND hidden_reason = 'main_photo'`);
    expect({ kept, after: await profileOf(subject) }).toEqual({
      kept: { hidden: true, reason: 'main_photo' },
      after: { hidden: true, reason: 'age_check' },
    });
  });

  test('refusals: open already, claimed by another, not claimed, not a report, out of scope', async () => {
    await setDays('14');
    await setReason(true);
    const [me, other] = [await admin(), await admin()];
    const asked = await member();
    await extras.requestAgeCheck(actor(me), await reportCase(asked, me), request);
    const again = await reportCase(asked, me);
    const theirs = await reportCase(await member(), other);
    const queued = await reportCase(await member(), null);
    const escalation = await reportCase(await member(), me, 'safety_escalation');
    const ghana = await reportCase(await member(), me);
    await database.db.execute(
      sql`UPDATE moderation_cases SET country = 'GH' WHERE id = ${ghana}::uuid`,
    );
    const ng = actor(me, [{ kind: 'country', value: 'NG' }]);
    expect([
      await refusal(extras.requestAgeCheck(actor(me), again, request)),
      await refusal(extras.requestAgeCheck(actor(me), theirs, request)),
      await refusal(extras.requestAgeCheck(actor(me), queued, request)),
      await refusal(extras.requestAgeCheck(actor(me), escalation, request)),
      await refusal(extras.requestAgeCheck(ng, ghana, request)),
      await refusal(
        extras.requestAgeCheck(actor(me), queued, { ...request, reason_code: 'not_a_code' }),
      ),
    ]).toEqual([
      'already_requested',
      'already_claimed',
      'illegal_state',
      'illegal_state',
      'not_found',
      'illegal_state',
    ]);
    expect((await caseOf(again)).status).toBe('claimed');
  });

  test('an unknown reason or another member message is 422', async () => {
    await setDays('14');
    await setReason(true);
    const me = await admin();
    const caseId = await reportCase(await member(), me);
    expect([
      await refusal(
        extras.requestAgeCheck(actor(me), caseId, { ...request, reason_code: 'nope_x' }),
      ),
      await refusal(
        extras.requestAgeCheck(actor(me), caseId, { ...request, member_message_key: 'other.key' }),
      ),
    ]).toEqual(['validation', 'validation']);
  });

  test('decide: only an open check with an ID sent; passed shows the profile and hands the case back', async () => {
    await setDays('14');
    await setReason(true);
    const [asker, decider] = [await admin(), await admin()];
    const subject = await member();
    const caseId = await reportCase(subject, asker);
    const view = await extras.requestAgeCheck(actor(asker), caseId, request);
    const notSent = await refusal(extras.decideAgeCheck(actor(decider), view.id, 'passed'));
    await sendId(view.id);
    const answer = await extras.decideAgeCheck(actor(decider), view.id, 'passed');
    const again = await refusal(extras.decideAgeCheck(actor(decider), view.id, 'failed'));
    expect({
      notSent,
      again,
      status: answer.kind === 'decided' ? answer.ageCheck.status : answer.kind,
      by: answer.kind === 'decided' ? answer.ageCheck.decided_by?.admin_id : null,
      profile: await profileOf(subject),
      case: await caseOf(caseId),
    }).toEqual({
      notSent: 'illegal_state',
      again: 'illegal_state',
      status: 'passed',
      by: decider,
      profile: { hidden: false, reason: null },
      case: { status: 'claimed', claimed_by: decider },
    });
  });

  test('failed: banned with reason minor through MOD-05; the profile stays hidden; 202 when sent for approval', async () => {
    await setDays('14');
    await setReason(true);
    const me = await admin();
    const results: unknown[] = [];
    for (const mode of ['applied', 'pending'] as const) {
      next = mode;
      const subject = await member();
      const caseId = await reportCase(subject, me);
      const view = await extras.requestAgeCheck(actor(me), caseId, request);
      await sendId(view.id);
      const answer = await extras.decideAgeCheck(actor(me), view.id, 'failed');
      // A lift by anything else afterwards: the guard keeps the profile hidden.
      await database.db.execute(sql`
        UPDATE profiles SET is_hidden = false, hidden_reason = NULL WHERE user_id = ${subject}::uuid`);
      const [row] = await database.db.execute<{ status: string }>(sql`
        SELECT status FROM age_verification_requests WHERE id = ${view.id}::uuid`);
      results.push({
        kind: answer.kind,
        status: row!.status,
        profile: await profileOf(subject),
        sanction: sanctions.at(-1)
          ? { action: sanctions.at(-1)!.action, reason: sanctions.at(-1)!.reasonCode }
          : null,
      });
    }
    const failed = { status: 'failed', profile: { hidden: true, reason: 'age_check' } };
    const ban = { action: 'ban', reason: 'minor' };
    expect(results).toEqual([
      { kind: 'decided', ...failed, sanction: ban },
      { kind: 'pending_approval', ...failed, sanction: ban },
    ]);
  });

  test('failed while MOD-05 is missing: 503 and nothing changes (the check stays open)', async () => {
    await setDays('14');
    await setReason(true);
    const me = await admin();
    const subject = await member();
    const caseId = await reportCase(subject, me);
    const unavailable = createCaseExtras(database);
    const view = await unavailable.requestAgeCheck(actor(me), caseId, request);
    await sendId(view.id);
    const answer = await refusal(unavailable.decideAgeCheck(actor(me), view.id, 'failed'));
    const [row] = await database.db.execute<{ status: string }>(sql`
      SELECT status FROM age_verification_requests WHERE id = ${view.id}::uuid`);
    expect({ answer, status: row!.status, profile: await profileOf(subject) }).toEqual({
      answer: 'dependency_unavailable',
      status: 'open',
      profile: { hidden: true, reason: 'age_check' },
    });
  });
});
