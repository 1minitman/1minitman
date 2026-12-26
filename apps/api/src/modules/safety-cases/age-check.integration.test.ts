import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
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
// The two seeded reasons (owner decision 14 Dec 2026, migration 0102) and their own member messages.
const CODE = 'possible_minor';
const OTHER_CODE = 'age_unclear';

describe.skipIf(!url)('A14 age check on PostgreSQL', () => {
  let database: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const members: string[] = [];
  const cases: string[] = [];
  let n = 0;
  const sanctions: SanctionRequest[] = [];
  let next: 'applied' | 'pending' = 'applied';
  const fakeApprovalId = crypto.randomUUID();
  const fakeRestrictions: RestrictionPort = {
    async apply(tx, actor, request) {
      sanctions.push(request);
      if (next === 'applied') return { kind: 'applied', actionId: crypto.randomUUID() };
      // P-0681: the case now waits on the request, so it must exist (the case's foreign key).
      await tx.execute(sql`
        INSERT INTO admin_approvals (id, permission_key, action, target_type, reason, requested_by,
                                     payload)
        VALUES (${fakeApprovalId}::uuid, 'users.ban', 'member.ban', 'user',
                'an age-check ban, for a second admin', ${actor.adminId}::uuid,
                '{"before":{},"after":{"reason_code":"minor"}}'::jsonb)
        ON CONFLICT (id) DO NOTHING`);
      return {
        kind: 'pending_approval',
        approvalId: fakeApprovalId,
        expiresAt: '2030-01-01T00:00:00.000Z',
      };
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

  /** Runs `body` with every age_check reason inactive, and puts them back. */
  const withoutReasons = async <T>(body: () => Promise<T>): Promise<T> => {
    await database.db.execute(
      sql`UPDATE decision_reasons SET is_active = false WHERE domain = 'age_check'`,
    );
    try {
      return await body();
    } finally {
      await database.db.execute(
        sql`UPDATE decision_reasons SET is_active = true WHERE domain = 'age_check'`,
      );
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

  const request = { reason_code: CODE, member_message_key: `age_check.${CODE}` };
  let extras: ReturnType<typeof createCaseExtras>;

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    extras = createCaseExtras(database, fakeRestrictions);
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const ids = (list: string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;
      await tx.execute(
        sql`DELETE FROM age_verification_requests WHERE user_id = ANY(${ids(members)})`,
      );
      await tx.execute(
        sql`DELETE FROM media_assets WHERE kind = 'evidence' AND user_id = ANY(${ids(members)})`,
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
    const noPeriod = await withRemoteConfigForTest({ [AGE_CHECK_DUE_DAYS_KEY]: null }, () =>
      refusal(extras.requestAgeCheck(actor(me), caseId, request)),
    );
    const noReason = await withoutReasons(() =>
      refusal(extras.requestAgeCheck(actor(me), caseId, request)),
    );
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

  test('as seeded: 7 days to send the ID, and either reason (possible_minor, age_unclear) with its own message', async () => {
    const me = await admin();
    const seen: Record<string, unknown>[] = [];
    for (const code of [CODE, OTHER_CODE]) {
      const subject = await member();
      const caseId = await reportCase(subject, me);
      const view = await extras.requestAgeCheck(actor(me), caseId, {
        reason_code: code,
        member_message_key: `age_check.${code}`,
      });
      const [row] = await database.db.execute<Record<string, unknown>>(sql`
        SELECT round(extract(epoch FROM due_at - created_at) / 86400) AS days, member_message_key
          FROM age_verification_requests WHERE id = ${view.id}::uuid`);
      seen.push({ ...row });
    }
    expect(seen).toEqual([
      { days: '7', member_message_key: 'age_check.possible_minor' },
      { days: '7', member_message_key: 'age_check.age_unclear' },
    ]);
  });

  test('rule 19: a request hides the profile as age_check, waits the case, writes the ledger and the audit', async () => {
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
      row: { days: '7', member_message_key: `age_check.${CODE}`, requested_by: me },
      profile: { hidden: true, reason: 'age_check' },
      case: 'awaiting_member',
      ledger: [{ action: 'request_age_check', reason_code: CODE }],
      audits: [{ action: 'case.decide', permission_key: 'cases.claim' }],
    });
  });

  test('a profile hidden already keeps its reason; a later lift keeps it hidden as age_check', async () => {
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

  test('rule 19: failed: banned with reason minor through MOD-05; the profile stays hidden; 202 when sent for approval', async () => {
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

  describe('the ID document (GAP-MOD09-23, GAP-MOD09-61)', () => {
    const signed: {
      bucket: string;
      key: string;
      seconds: number | undefined;
      mime?: string;
      disposition?: string;
    }[] = [];
    const storage = {
      presignDownload: (
        ref: { bucket: string; key: string },
        options?: {
          expiresInSeconds?: number;
          responseContentType?: string;
          responseContentDisposition?: string;
        },
      ) => {
        signed.push({
          bucket: ref.bucket,
          key: ref.key,
          seconds: options?.expiresInSeconds,
          mime: options?.responseContentType,
          // P-1055: the disposition is signed too.
          ...(options?.responseContentDisposition
            ? { disposition: options.responseContentDisposition }
            : {}),
        });
        return { url: `https://r2.test/${ref.bucket}/${ref.key}`, expiresAt: new Date(0) };
      },
    };
    const viewer = (adminId: string, scopes: Scope[] = GLOBAL): CaseActor => ({
      context: {
        actorKind: 'admin',
        adminId,
        permissionKey: 'age_checks.view_document',
        reason: 'Checking the ID sent',
      },
      adminId,
      scopes,
    });

    /** An open check whose ID is a media row with `status`, sent when `sent`. */
    const withDocument = async (me: string, status: string | null, sent = true) => {
      const subject = await member();
      const caseId = await reportCase(subject, me);
      const view = await extras.requestAgeCheck(actor(me), caseId, request);
      if (status) {
        const [media] = await database.db.execute<{ id: string }>(sql`
          INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status)
          VALUES (${subject}::uuid, 'evidence', ${`u/${subject}/id-${run}`}, 'image/jpeg', 10,
                  ${status}::media_status_t)
          RETURNING id::text AS id`);
        await database.db.execute(sql`
          UPDATE age_verification_requests
             SET media_id = ${media!.id}::uuid, submitted_at = ${sent ? sql`now()` : sql`NULL`}
           WHERE id = ${view.id}::uuid`);
      }
      return { ageCheckId: view.id, subject };
    };

    test('the link lives storage.download_url_seconds when it is read (P-0993)', async () => {
      const me = await admin();
      const { ageCheckId } = await withDocument(me, 'active');
      await createCaseExtras(database, undefined, storage, () =>
        Promise.resolve(120),
      ).openAgeCheckDocument(viewer(me), ageCheckId);
      expect(signed.at(-1)?.seconds).toBe(120);
    });

    test('an active, sent ID: a 5-minute link in originals at its key; one audit row naming the field only', async () => {
      const me = await admin();
      const { ageCheckId, subject } = await withDocument(me, 'active');
      const link = await createCaseExtras(database, undefined, storage).openAgeCheckDocument(
        viewer(me),
        ageCheckId,
      );
      const audits = await database.db.execute<Record<string, unknown>>(sql`
        SELECT action, permission_key, reason, after FROM admin_audit_log
         WHERE target_type = 'age_verification_request' AND target_id = ${ageCheckId}`);
      expect({ link, signed: signed.at(-1), audits: [...audits] }).toEqual({
        link: {
          url: `https://r2.test/originals/u/${subject}/id-${run}`,
          mime_type: 'image/jpeg',
          expires_at: new Date(0).toISOString(),
        },
        signed: {
          bucket: 'originals',
          key: `u/${subject}/id-${run}`,
          seconds: 300,
          mime: 'image/jpeg',
          disposition: 'inline',
        },
        audits: [
          {
            action: 'age_check.document.view',
            permission_key: 'age_checks.view_document',
            reason: 'Checking the ID sent',
            after: { revealed: ['document'] },
          },
        ],
      });
    });

    test("refusals: no ID, not sent, not processed, another member's media, out of scope, no storage; nothing is signed or audited", async () => {
      const me = await admin();
      const extrasWith = createCaseExtras(database, undefined, storage);
      const none = await withDocument(me, null);
      const unsent = await withDocument(me, 'active', false);
      const quarantined = await withDocument(me, 'quarantine');
      const processing = await withDocument(me, 'processing');
      const ready = await withDocument(me, 'active');
      const foreign = await withDocument(me, 'active');
      const other = await member();
      await database.db.execute(sql`
        UPDATE media_assets SET user_id = ${other}::uuid
         WHERE id = (SELECT media_id FROM age_verification_requests
                      WHERE id = ${foreign.ageCheckId}::uuid)`);
      const before = signed.length;
      const ghanaOnly = viewer(me, [{ kind: 'country', value: 'GH' }]);
      expect([
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), none.ageCheckId)),
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), unsent.ageCheckId)),
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), quarantined.ageCheckId)),
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), processing.ageCheckId)),
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), foreign.ageCheckId)),
        await refusal(extrasWith.openAgeCheckDocument(ghanaOnly, ready.ageCheckId)),
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), crypto.randomUUID())),
        await refusal(
          createCaseExtras(database).openAgeCheckDocument(viewer(me), ready.ageCheckId),
        ),
      ]).toEqual([
        'illegal_state',
        'illegal_state',
        'media_not_ready',
        'media_not_ready',
        'illegal_state',
        'not_found',
        'not_found',
        'dependency_unavailable',
      ]);
      const [row] = await database.db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM admin_audit_log
         WHERE action = 'age_check.document.view'
           AND target_id IN (${none.ageCheckId}, ${unsent.ageCheckId}, ${quarantined.ageCheckId},
                             ${processing.ageCheckId}, ${ready.ageCheckId}, ${foreign.ageCheckId})`);
      expect({ signed: signed.length - before, audits: row!.count }).toEqual({
        signed: 0,
        audits: 0,
      });
    });

    // P-1053 (TRX-829): DB-06 keeps the ID 12 months after the decision; retention.purge then
    // deletes it and clears media_id. Until then it opens; after, the route answers 404.
    test('P-1053: a decided ID still opens within its retention; once purged (media_id cleared or the asset gone) it is 404 not_found, nothing signed or audited', async () => {
      const me = await admin();
      const extrasWith = createCaseExtras(database, undefined, storage);
      const decide = (ageCheckId: string) =>
        database.db.execute(sql`
          UPDATE age_verification_requests
             SET status = 'passed', decided_at = now() - interval '200 days', decided_by = ${me}::uuid
           WHERE id = ${ageCheckId}::uuid`);
      const kept = await withDocument(me, 'active');
      await decide(kept.ageCheckId);
      const link = await extrasWith.openAgeCheckDocument(viewer(me), kept.ageCheckId);
      expect(link.url).toBe(`https://r2.test/originals/u/${kept.subject}/id-${run}`);

      const cleared = await withDocument(me, 'active');
      await decide(cleared.ageCheckId);
      await database.db.execute(sql`
        UPDATE age_verification_requests SET media_id = NULL WHERE id = ${cleared.ageCheckId}::uuid`);
      const released = await withDocument(me, 'active');
      await decide(released.ageCheckId);
      await database.db.execute(sql`
        UPDATE media_assets SET status = 'deleted', deleted_at = now(), purge_after = now()
         WHERE id = (SELECT media_id FROM age_verification_requests
                      WHERE id = ${released.ageCheckId}::uuid)`);
      const before = signed.length;
      expect([
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), cleared.ageCheckId)),
        await refusal(extrasWith.openAgeCheckDocument(viewer(me), released.ageCheckId)),
      ]).toEqual(['not_found', 'not_found']);
      const [row] = await database.db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM admin_audit_log
         WHERE action = 'age_check.document.view'
           AND target_id IN (${cleared.ageCheckId}, ${released.ageCheckId})`);
      expect({ signed: signed.length - before, audits: row!.count }).toEqual({
        signed: 0,
        audits: 0,
      });
    });
  });
});
