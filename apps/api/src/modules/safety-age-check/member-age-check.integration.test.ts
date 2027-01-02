import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import {
  createAppealService,
  createStandingService,
  postgresStandingStore,
  type AppealService,
  type StandingService,
} from '../member-administration';
import { postgresAgeCheckSubmitter, type AgeCheckSubmitter } from './index';
import { createLogger } from '../../platform/logger';

// MOD-09-API-05 (P-0502, TRX-291; GAP-MOD09-02, GAP-MOD09-03, GAP-MOD04-27) on PostgreSQL, through
// the member login: the account status's age check and warnings, an appeal of a warning, appeal
// evidence, and the member's ID for an age check. Every row is synthetic and this run's own; the
// ledger is append-only, so its rows (and the members they point at) stay, unread by others.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)('the member side of MOD-09 (MOD-09-API-05)', () => {
  let database: Database;
  let admin: Database;
  let standing: StandingService;
  let appeals: AppealService;
  let submitter: AgeCheckSubmitter;

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
    const store = postgresStandingStore(database);
    standing = createStandingService({
      store,
      legal: { pendingFor: () => Promise.resolve({ pending: [] }) },
      logger: createLogger('error'),
    });
    appeals = createAppealService({ store });
    submitter = postgresAgeCheckSubmitter(database);
  });
  afterAll(async () => {
    const mine = sql`(SELECT id FROM users WHERE email LIKE ${`agecm.${run}.%`})`;
    await admin.db.execute(sql`DELETE FROM age_verification_requests WHERE user_id IN ${mine}`);
    // appeal_evidence is read-only for the admin login (0097): its rows stay, synthetic, like the ledger's.
    await database.close();
    await admin.close();
  });

  const MAX = 'appeals.evidence_max';

  let n = 0;
  const newMember = async (status = 'active') => {
    n += 1;
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country)
      VALUES (${`agecm.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}::account_status_t,
              10, 'NG')
      RETURNING id::text AS id`);
    return row!.id;
  };
  /** A `warn` on the member, `ageDays` old, maybe reversed by a later action. */
  const warn = async (member: string, ageDays = 1, reversed = false, reason = 'harassment') => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (actor_kind, target_user_id, target_type, target_id, action,
                                      reason_code, created_at)
      VALUES ('system', ${member}::uuid, 'user', ${member}::uuid, 'warn', ${reason},
              now() - make_interval(days => ${ageDays}::int))
      RETURNING id::text AS id`);
    if (reversed) {
      await admin.db.execute(sql`
        INSERT INTO moderation_actions (actor_kind, target_user_id, target_type, target_id, action,
                                        reason_code, reverses_action_id)
        VALUES ('system', ${member}::uuid, 'user', ${member}::uuid, 'dismiss', 'harassment',
                ${row!.id}::uuid)`);
    }
    return row!.id;
  };
  const evidence = async (member: string, status = 'active', kind = 'evidence') => {
    const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO media_assets (user_id, kind, storage_key, mime_type, bytes, status, face_match,
                                moderation_status)
      VALUES (${member}::uuid, ${kind}::media_kind_t, ${`u/${member}/${crypto.randomUUID()}`},
              'image/jpeg', 10, ${status}::media_status_t,
              -- An active photo has passed its checks (media_assets CHECK); evidence keeps the defaults.
              ${kind === 'photo' ? 'match' : 'pending'}::face_match_t,
              ${kind === 'photo' ? 'approved' : 'pending'}::moderation_status_t)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      return error.code;
    }
  };

  test('account status: no age check is null; the newest one shows; warnings in the window, not reversed', async () => {
    const member = await newMember();
    const before = await standing.read(member);
    await admin.db.execute(sql`
      INSERT INTO age_verification_requests (user_id, status, decided_at, created_at)
      VALUES (${member}::uuid, 'passed', now(), now() - interval '10 days')`);
    await admin.db.execute(sql`
      INSERT INTO age_verification_requests (user_id, status, due_at)
      VALUES (${member}::uuid, 'open', now() + interval '14 days')`);
    const recent = await warn(member, 1);
    await warn(member, 2, true);
    await warn(member, 40);
    const after = await standing.read(member);
    expect({
      before: [before.age_check, before.warnings],
      check: { ...after.age_check, due_at: typeof after.age_check?.due_at },
      warnings: after.warnings.map((w) => ({ id: w.id, appeal: w.appeal, can: w.can_appeal })),
    }).toEqual({
      before: [null, []],
      check: { status: 'open', due_at: 'string', submitted_at: null },
      warnings: [{ id: recent, appeal: null, can: true }],
    });
  });

  test("P-1483 (GAP-MOD09-103): a warning carries its reason's own warning text beside the member text", async () => {
    const member = await newMember();
    const harassment = await warn(member, 1);
    const money = await warn(member, 2, false, 'money_request_repeat');
    // No member text and no warning text: both null, and the app shows its general line.
    const none = await warn(member, 3, false, 'no_breach');
    const keys = (await standing.read(member)).warnings.map((w) => ({
      id: w.id,
      message_key: w.message_key,
      member_warning_key: w.member_warning_key,
    }));
    expect(keys).toEqual([
      {
        id: harassment,
        message_key: 'sanction.harassment',
        member_warning_key: 'sanction.warning.harassment',
      },
      {
        id: money,
        message_key: 'sanction.money_request',
        member_warning_key: 'sanction.warning.money_request',
      },
      { id: none, message_key: null, member_warning_key: null },
    ]);
  });

  test('rules 22 and 23: a warning is appealed once, by its member, inside the window; a reversed or old one is not', async () => {
    const member = await newMember();
    const other = await newMember();
    const live = await warn(member, 1);
    const reversed = await warn(member, 1, true);
    const old = await warn(member, 40);
    const theirs = await warn(other, 1);
    const text = 'I did not send that message.';
    const appeal = await appeals.submit(member, { moderation_action_id: live, text });
    const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT a.moderation_action_id::text AS action, a.restriction_id, c.kind::text AS case_kind
        FROM appeals a LEFT JOIN moderation_cases c ON c.id = a.case_id
       WHERE a.public_ref = ${appeal.public_ref}`);
    expect({
      appeal: appeal.status,
      row: { ...row },
      again: await refusal(appeals.submit(member, { moderation_action_id: live, text })),
      reversed: await refusal(appeals.submit(member, { moderation_action_id: reversed, text })),
      old: await refusal(appeals.submit(member, { moderation_action_id: old, text })),
      theirs: await refusal(appeals.submit(member, { moderation_action_id: theirs, text })),
      shown: (await standing.read(member)).warnings.find((w) => w.id === live)?.can_appeal,
    }).toEqual({
      appeal: 'submitted',
      row: { action: live, restriction_id: null, case_kind: 'appeal' },
      again: 'already_requested',
      reversed: 'not_found',
      old: 'window_closed',
      theirs: 'not_found',
      shown: false,
    });
  });

  test('appeal evidence: 503 when appeals.evidence_max is cleared; own processed, undeleted evidence uploads only, at most the max', async () => {
    const member = await newMember();
    const other = await newMember();
    const text = 'Here is what really happened.';
    const [a, b, c] = [await evidence(member), await evidence(member), await evidence(member)];
    const processing = await evidence(member, 'processing');
    const foreign = await evidence(other);
    // Own and processed, but a profile photo, or an evidence upload since deleted: neither is evidence.
    const photo = await evidence(member, 'active', 'photo');
    const deleted = await evidence(member);
    await admin.db.execute(
      sql`UPDATE media_assets SET deleted_at = now() WHERE id = ${deleted}::uuid`,
    );
    const target = async () => ({ moderation_action_id: await warn(member, 1), text });
    const unset = await withRemoteConfigForTest({ [MAX]: null }, async () =>
      refusal(appeals.submit(member, { ...(await target()), evidence_media_ids: [a] })),
    );
    const { results, ok } = await withRemoteConfigForTest({ [MAX]: 2 }, async () => ({
      results: {
        unset,
        tooMany: await refusal(
          appeals.submit(member, { ...(await target()), evidence_media_ids: [a, b, c] }),
        ),
        foreign: await refusal(
          appeals.submit(member, { ...(await target()), evidence_media_ids: [a, foreign] }),
        ),
        processing: await refusal(
          appeals.submit(member, { ...(await target()), evidence_media_ids: [processing] }),
        ),
        photo: await refusal(
          appeals.submit(member, { ...(await target()), evidence_media_ids: [a, photo] }),
        ),
        deleted: await refusal(
          appeals.submit(member, { ...(await target()), evidence_media_ids: [a, deleted] }),
        ),
      },
      ok: await appeals.submit(member, { ...(await target()), evidence_media_ids: [a, b, a] }),
    }));
    const attached = await admin.db.execute<{ media: string }>(sql`
      SELECT e.media_id::text AS media FROM appeal_evidence e JOIN appeals p ON p.id = e.appeal_id
       WHERE p.public_ref = ${ok.public_ref} ORDER BY e.media_id`);
    const refusedAppeals = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM appeals WHERE user_id = ${member}::uuid`);
    expect({
      ...results,
      attached: attached.map((row) => row.media),
      appeals: refusedAppeals[0]!.n,
    }).toEqual({
      unset: 'dependency_unavailable',
      tooMany: 'validation',
      foreign: 'not_found',
      processing: 'media_not_ready',
      photo: 'not_found',
      deleted: 'not_found',
      attached: [a, b].sort(),
      appeals: 1,
    });
  });

  test('as seeded: an appeal carries up to 5 evidence files (owner, 14 Dec 2026); a sixth is refused', async () => {
    const member = await newMember();
    const files: string[] = [];
    for (let i = 0; i < 6; i += 1) files.push(await evidence(member));
    const text = 'Five screenshots of the conversation.';
    const six = await refusal(
      appeals.submit(member, {
        moderation_action_id: await warn(member, 1),
        text,
        evidence_media_ids: files,
      }),
    );
    const five = await appeals.submit(member, {
      moderation_action_id: await warn(member, 1),
      text,
      evidence_media_ids: files.slice(0, 5),
    });
    const [attached] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM appeal_evidence e JOIN appeals p ON p.id = e.appeal_id
       WHERE p.public_ref = ${five.public_ref}`);
    expect({ six, five: five.status, attached: attached!.n }).toEqual({
      six: 'validation',
      five: 'submitted',
      attached: 5,
    });
  });

  test('the ID for an age check: sent once; each refusal is the contract problem', async () => {
    const member = await newMember();
    const lonely = await newMember();
    const mine = await evidence(member);
    const processing = await evidence(member, 'processing');
    const lonelyMedia = await evidence(lonely);
    await admin.db.execute(sql`
      INSERT INTO age_verification_requests (user_id, status, due_at)
      VALUES (${member}::uuid, 'open', now() + interval '14 days')`);
    const results = {
      unknown: await refusal(submitter.submit(member, crypto.randomUUID())),
      processing: await refusal(submitter.submit(member, processing)),
      noRequest: await refusal(submitter.submit(lonely, lonelyMedia)),
    };
    const sent = await submitter.submit(member, mine);
    expect({
      ...results,
      sent: { status: sent.status, submitted: typeof sent.submitted_at },
      again: await refusal(submitter.submit(member, mine)),
    }).toEqual({
      unknown: 'not_found',
      processing: 'media_not_ready',
      noRequest: 'illegal_state',
      sent: { status: 'open', submitted: 'string' },
      again: 'already_requested',
    });
  });
});
