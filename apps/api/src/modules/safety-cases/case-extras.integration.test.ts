import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import type { CaseActor } from './application/ports';
import { createCaseExtras, listWatchers, watchersOnDecide } from './index';
import { CASE_DECIDED_NOTIFICATION } from './infrastructure/case-extras-store';

// MOD-09-API-06b (P-0490; GAP-MOD09-06, TRX-282) on PostgreSQL: watch and QA on A14 cases, and
// the watchers' bell rows on decide. Every row is synthetic and this run's own; `moderation_actions`
// is append-only, so the one ledger row the own-decision test writes stays, unread by others.

const url = process.env.ADMIN_DATABASE_URL;

type Scope = CaseActor['scopes'][number];

describe.skipIf(!url)('A14 watch and QA on PostgreSQL', () => {
  let database: Database;
  const run = crypto.randomUUID().slice(0, 8);
  const admins: string[] = [];
  const members: string[] = [];
  const cases: string[] = [];
  let n = 0;

  const admin = async (): Promise<string> => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
      VALUES (${`watch.${run}.${n}@1minit.com`}, 'Synthetic Reviewer', ${`R${n}`}, 'active',
              'synthetic-not-a-real-hash', now())
      RETURNING id::text AS id`);
    admins.push(row!.id);
    return row!.id;
  };

  const actor = (adminId: string, permission: string, scopes: Scope[]): CaseActor => ({
    context: { actorKind: 'admin', adminId, permissionKey: permission, reason: 'QA review test' },
    adminId,
    scopes,
  });
  const GLOBAL: Scope[] = [{ kind: 'global', value: null }];

  const member = async (country = 'NG'): Promise<string> => {
    n += 1;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, country) VALUES (${`watch.${run}.${n}@example.test`}, ${country})
      RETURNING id::text AS id`);
    members.push(row!.id);
    return row!.id;
  };

  const newCase = async (options: {
    kind?: string;
    country?: string;
    decided?: boolean;
    sampled?: boolean;
    claimedBy?: string | null;
    priority?: number;
  }): Promise<string> => {
    const subject = await member(options.country ?? 'NG');
    const decided = options.decided ?? true;
    const [row] = await database.db.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                    priority, status, sla_due_at, created_at, claimed_by,
                                    claimed_at, decided_at, decision, sampled_for_qa)
      VALUES (${options.kind ?? 'report'}::case_kind_t, ${subject}::uuid, 'reports', uuid_v7(),
              ${options.country ?? 'NG'}, ${options.priority ?? 3},
              ${decided ? 'decided' : 'queued'}::case_status_t,
              now() + interval '24 hours', now(), ${options.claimedBy ?? null}::uuid,
              ${options.claimedBy ? sql`now()` : sql`NULL`},
              ${decided ? sql`now()` : sql`NULL`},
              ${decided ? sql`'dismiss'::moderation_action_t` : sql`NULL`},
              ${options.sampled ?? true})
      RETURNING id::text AS id`);
    cases.push(row!.id);
    return row!.id;
  };

  const qaOf = async (caseId: string) => {
    const [row] = await database.db.execute<Record<string, unknown>>(sql`
      SELECT qa_verdict, qa_by::text AS qa_by, qa_reason, qa_followup_case_id::text AS followup
        FROM moderation_cases WHERE id = ${caseId}::uuid`);
    return row!;
  };

  const audits = async (caseId: string) =>
    database.db.execute<{ action: string; permission_key: string; reason: string }>(sql`
      SELECT action, permission_key, reason FROM admin_audit_log
       WHERE target_type = 'moderation_case' AND target_id = ${caseId}
       ORDER BY id`);

  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'ok';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      return error.details.cause ? `${error.code}:${error.details.cause}` : error.code;
    }
  };

  let extras: ReturnType<typeof createCaseExtras>;

  beforeAll(() => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    extras = createCaseExtras(database);
  });

  afterAll(async () => {
    await withAdminTx(database, async (tx) => {
      const ids = (list: string[]) => sql`${`{${list.join(',')}}`}::uuid[]`;
      await tx.execute(sql`DELETE FROM admin_notifications WHERE admin_id = ANY(${ids(admins)})`);
      await tx.execute(sql`
        DELETE FROM moderation_cases c
         WHERE (c.id = ANY(${ids(cases)}) OR c.source_id = ANY(${ids(cases)}))
           AND NOT EXISTS (SELECT 1 FROM moderation_actions a WHERE a.case_id = c.id)`);
      await tx.execute(sql`
        DELETE FROM users u WHERE u.id = ANY(${ids(members)})
           AND NOT EXISTS (SELECT 1 FROM moderation_cases c WHERE c.subject_user_id = u.id)`);
    });
    await database.close();
  });

  describe('watch', () => {
    test('watch, again (no-op), then stop; the list follows; each request audited (rule 37)', async () => {
      const me = await admin();
      const caseId = await newCase({ decided: false });
      const who = actor(me, 'cases.read', GLOBAL);
      expect(await extras.watch(who, caseId, true)).toEqual({ case_id: caseId, watching: true });
      expect(await extras.watch(who, caseId, true)).toEqual({ case_id: caseId, watching: true });
      const watched = await withAdminTx(database, (tx) => listWatchers(tx, caseId));
      expect(await extras.watch(who, caseId, false)).toEqual({ case_id: caseId, watching: false });
      expect(await extras.watch(who, caseId, false)).toEqual({ case_id: caseId, watching: false });
      expect({
        watched,
        after: await withAdminTx(database, (tx) => listWatchers(tx, caseId)),
        audits: (await audits(caseId)).map((row) => row.action),
      }).toEqual({
        watched: [me],
        after: [],
        audits: ['case.watch', 'case.watch', 'case.unwatch', 'case.unwatch'],
      });
    });

    test('outside scope or not an A14 case is 404, and nothing is written', async () => {
      const me = await admin();
      const ghana = await newCase({ country: 'GH', decided: false });
      const media = await newCase({ kind: 'media_review', decided: false });
      const ng: Scope[] = [{ kind: 'country', value: 'NG' }];
      expect([
        await refusal(extras.watch(actor(me, 'cases.read', ng), ghana, true)),
        await refusal(extras.watch(actor(me, 'cases.read', GLOBAL), media, true)),
        await refusal(extras.watch(actor(me, 'cases.read', GLOBAL), crypto.randomUUID(), true)),
      ]).toEqual(['not_found', 'not_found', 'not_found']);
      expect(await withAdminTx(database, (tx) => listWatchers(tx, ghana))).toEqual([]);
    });
  });

  describe('the watchers on decide', () => {
    test('each watcher but the decider gets one bell row; a repeat adds none', async () => {
      const [decider, first, second] = [await admin(), await admin(), await admin()];
      const caseId = await newCase({ decided: false });
      for (const who of [first, decider, second]) {
        await extras.watch(actor(who!, 'cases.read', GLOBAL), caseId, true);
      }
      const event = { caseId, decision: 'dismiss', actorId: decider! };
      await withAdminTx(database, (tx) => watchersOnDecide(tx, event));
      await withAdminTx(database, (tx) => watchersOnDecide(tx, event));
      const rows = await database.db.execute<Record<string, unknown>>(sql`
        SELECT admin_id::text AS admin_id, type, title, body, link FROM admin_notifications
         WHERE admin_id IN (${decider}::uuid, ${first}::uuid, ${second}::uuid)
         ORDER BY admin_id`);
      expect([...rows]).toEqual(
        [first!, second!].sort().map((adminId) => ({
          admin_id: adminId,
          type: CASE_DECIDED_NOTIFICATION,
          title: 'A case you watch was decided',
          body: 'dismiss',
          link: `/safety/cases/${caseId}`,
        })),
      );
    });

    test('no watchers: nothing is written', async () => {
      const decider = await admin();
      const caseId = await newCase({ decided: false });
      await withAdminTx(database, (tx) =>
        watchersOnDecide(tx, { caseId, decision: 'dismiss', actorId: decider }),
      );
      const [row] = await database.db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM admin_notifications WHERE link = ${`/safety/cases/${caseId}`}`);
      expect(row!.count).toBe(0);
    });
  });

  describe('QA', () => {
    test('agree: the verdict is recorded and audited case.qa under cases.assign; no follow-up', async () => {
      const [decider, reviewer] = [await admin(), await admin()];
      const caseId = await newCase({ claimedBy: decider });
      const answer = await extras.qa(actor(reviewer!, 'cases.assign', GLOBAL), caseId, {
        verdict: 'agree',
      });
      expect({ answer, qa: await qaOf(caseId), audits: [...(await audits(caseId))] }).toEqual({
        answer: { followupCaseId: null },
        qa: { qa_verdict: 'agree', qa_by: reviewer, qa_reason: null, followup: null },
        audits: [{ action: 'case.qa', permission_key: 'cases.assign', reason: 'QA review test' }],
      });
    });

    test('disagree opens one follow-up: same kind, subject and country, queued, one step up, the same SLA span', async () => {
      const [decider, reviewer] = [await admin(), await admin()];
      const caseId = await newCase({ claimedBy: decider, priority: 3, country: 'GH' });
      const answer = await extras.qa(actor(reviewer!, 'cases.assign', GLOBAL), caseId, {
        verdict: 'disagree',
        qa_reason: 'The evidence shows a threat.',
      });
      const [original] = await database.db.execute<Record<string, unknown>>(sql`
        SELECT kind::text AS kind, subject_user_id::text AS subject, country::text AS country
          FROM moderation_cases WHERE id = ${caseId}::uuid`);
      const [followup] = await database.db.execute<Record<string, unknown>>(sql`
        SELECT kind::text AS kind, subject_user_id::text AS subject, country::text AS country,
               status::text AS status, priority, source_table, source_id::text AS source_id,
               round(extract(epoch FROM sla_due_at - created_at) / 3600) AS sla_hours
          FROM moderation_cases WHERE id = ${answer.followupCaseId}::uuid`);
      expect({ qa: await qaOf(caseId), followup }).toEqual({
        qa: {
          qa_verdict: 'disagree',
          qa_by: reviewer,
          qa_reason: 'The evidence shows a threat.',
          followup: answer.followupCaseId,
        },
        followup: {
          ...original,
          status: 'queued',
          priority: 4,
          source_table: 'moderation_cases',
          source_id: caseId,
          sla_hours: '24',
        },
      });
    });

    test('the follow-up priority stops at CASE_PRIORITY.highest', async () => {
      const [decider, reviewer] = [await admin(), await admin()];
      const caseId = await newCase({ claimedBy: decider, priority: CASE_PRIORITY.highest });
      const { followupCaseId } = await extras.qa(actor(reviewer!, 'cases.assign', GLOBAL), caseId, {
        verdict: 'disagree',
        qa_reason: 'Wrong call on this one.',
      });
      const [row] = await database.db.execute<{ priority: number }>(sql`
        SELECT priority FROM moderation_cases WHERE id = ${followupCaseId}::uuid`);
      expect(row!.priority).toBe(CASE_PRIORITY.highest);
    });

    test('refusals: not decided, not sampled, already reviewed, own claim, own ledger row, out of scope', async () => {
      const [decider, reviewer] = [await admin(), await admin()];
      const open = await newCase({ decided: false });
      const unsampled = await newCase({ claimedBy: decider, sampled: false });
      const reviewed = await newCase({ claimedBy: decider });
      await extras.qa(actor(reviewer!, 'cases.assign', GLOBAL), reviewed, { verdict: 'agree' });
      const claimedByMe = await newCase({ claimedBy: reviewer });
      const ledgerMine = await newCase({ claimedBy: null });
      await database.db.execute(sql`
        INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_type, action, reason_code)
        VALUES (${ledgerMine}::uuid, 'admin', ${reviewer}::uuid, 'moderation_case', 'dismiss',
                'qa_test')`);
      const ghana = await newCase({ claimedBy: decider, country: 'GH' });
      const as = actor(reviewer!, 'cases.assign', GLOBAL);
      const ng = actor(reviewer!, 'cases.assign', [{ kind: 'country', value: 'NG' }]);
      expect([
        await refusal(extras.qa(as, open, { verdict: 'agree' })),
        await refusal(extras.qa(as, unsampled, { verdict: 'agree' })),
        await refusal(extras.qa(as, reviewed, { verdict: 'disagree', qa_reason: 'Second look.' })),
        await refusal(extras.qa(as, claimedByMe, { verdict: 'agree' })),
        await refusal(extras.qa(as, ledgerMine, { verdict: 'agree' })),
        await refusal(extras.qa(ng, ghana, { verdict: 'agree' })),
      ]).toEqual([
        'illegal_state',
        'illegal_state',
        'illegal_state',
        'illegal_state:own_decision',
        'illegal_state:own_decision',
        'not_found',
      ]);
      expect({
        reviewed: (await qaOf(reviewed)).qa_verdict,
        mine: (await qaOf(claimedByMe)).qa_verdict,
        ghana: (await qaOf(ghana)).qa_verdict,
        audits: (await audits(ghana)).length,
      }).toEqual({ reviewed: 'agree', mine: null, ghana: null, audits: 0 });
    });
  });
});
