import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { createAppealService, type AppealService } from './application/appeals';
import { createStandingService, type StandingService } from './application/standing';
import { postgresStandingStore } from './infrastructure/standing-store';

// MOD-05-API-07 (P-0394) on PostgreSQL: the live-sanction filter, the reason category, rule 19's
// one-appeal-per-sanction (also under concurrency), the `appeal` case and its SLA.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !adminUrl)(
  'standing and appeals on PostgreSQL (MOD-05-API-07)',
  () => {
    let database: Database;
    let admin: Database;
    let standing: StandingService;
    let appeals: AppealService;

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
      const store = postgresStandingStore(database);
      // The legal block is member-setup's (member-setup.integration.test.ts); none is due here.
      standing = createStandingService({
        store,
        legal: { pendingFor: () => Promise.resolve({ pending: [] }) },
        logger: createLogger('error'),
      });
      appeals = createAppealService({ store });
    });
    afterAll(async () => {
      await admin.db.execute(sql`
      DELETE FROM moderation_cases WHERE kind = 'appeal' AND source_table = 'appeals'
         AND source_id IN (SELECT a.id FROM appeals a JOIN users u ON u.id = a.user_id
                            WHERE u.email LIKE ${`standing.${run}.%`})`);
      await admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`standing.${run}.%`}`);
      await database.close();
      await admin.close();
    });

    let n = 0;
    const newMember = async (status = 'suspended') => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step)
      VALUES (${`standing.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${status}::account_status_t, 10)
      RETURNING id::text AS id`);
      return row!.id;
    };
    const sanction = async (
      member: string,
      kind: 'restricted' | 'suspended' | 'banned',
      extra: { ends?: string | null; lifted?: boolean; ageDays?: number; credited?: number } = {},
    ) => {
      const ends = extra.ends === undefined ? (kind === 'banned' ? null : '7 days') : extra.ends;
      const age = extra.ageDays ?? 0;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO account_restrictions
        (user_id, kind, source, reason_code, member_message_key, starts_at, ends_at, created_at,
         lifted_at, paid_days_credited)
      VALUES (${member}::uuid, ${kind}::restriction_kind_t, 'moderator', 'harassment',
              'sanction.harassment', now() - make_interval(days => ${age}::int),
              ${ends === null ? null : sql`now() - make_interval(days => ${age}::int) + ${ends}::interval`},
              now() - make_interval(days => ${age}::int),
              ${extra.lifted ? sql`now()` : null}, ${extra.credited ?? 0})
      RETURNING id::text AS id`);
      return row!.id;
    };
    const problemOf = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof ProblemError) return error;
        throw error;
      }
      throw new Error('expected a problem');
    };

    test('the most severe live sanction is shown with its reason category', async () => {
      const member = await newMember('banned');
      await sanction(member, 'restricted');
      const ban = await sanction(member, 'banned');
      const view = await standing.read(member);
      expect(view).toMatchObject({
        status: 'banned',
        restriction: {
          id: ban,
          kind: 'banned',
          scope: ['new_conversations', 'direct_specs', 'group_posts', 'discovery', 'spotlight'],
          ends_at: null,
          message_key: 'sanction.harassment',
          reason_category: 'harass',
        },
        appeal: null,
        can_appeal: true,
        appeal_reply_hours: 48,
        credited_days: 0,
        actions: ['appeal', 'export', 'help', 'sign_out'],
      });
    });

    test('lifted and ended sanctions are not live; a recent lift shows the credited days', async () => {
      const member = await newMember('active');
      await sanction(member, 'suspended', { lifted: true, credited: 4, ageDays: 3 });
      await sanction(member, 'restricted', { ends: '1 day', ageDays: 3 });
      expect(await standing.read(member)).toMatchObject({
        status: 'active',
        restriction: null,
        can_appeal: false,
        credited_days: 4,
        actions: ['delete'],
      });
    });

    test('a sanction that starts later is not live yet', async () => {
      const member = await newMember('active');
      await admin.db.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, source, reason_code, starts_at, ends_at)
      VALUES (${member}::uuid, 'restricted', 'moderator', 'harassment',
              now() + interval '1 day', now() + interval '8 days')`);
      expect(await standing.read(member)).toMatchObject({ restriction: null, can_appeal: false });
    });

    test('an appeal opens an appeal case due within appeals.sla_hours, linked both ways', async () => {
      const member = await newMember();
      const id = await sanction(member, 'suspended');
      const appeal = await appeals.submit(member, {
        restriction_id: id,
        text: 'Please look again.',
      });
      expect(appeal.public_ref).toMatch(/^A-\d+$/);
      expect(appeal.status).toBe('submitted');
      const [row] = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT a.text, a.public_ref, c.kind::text AS kind, c.source_table, c.subject_user_id::text AS subject,
             c.status::text AS status, c.priority,
             round(extract(epoch FROM (c.sla_due_at - c.created_at)) / 3600) AS sla_hours
        FROM appeals a JOIN moderation_cases c ON c.id = a.case_id AND c.source_id = a.id
       WHERE a.restriction_id = ${id}::uuid`);
      expect(row).toMatchObject({
        text: 'Please look again.',
        public_ref: appeal.public_ref,
        kind: 'appeal',
        source_table: 'appeals',
        subject: member,
        status: 'queued',
        priority: 3,
      });
      expect(Number(row!.sla_hours)).toBe(48);
      expect((await standing.read(member)).appeal).toEqual(appeal);
      expect((await standing.read(member)).can_appeal).toBe(false);
    });

    test('one appeal per sanction, also when two arrive at once', async () => {
      const member = await newMember();
      const id = await sanction(member, 'suspended');
      const results = await Promise.allSettled([
        appeals.submit(member, { restriction_id: id, text: 'one' }),
        appeals.submit(member, { restriction_id: id, text: 'two' }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect((refused.reason as ProblemError).code).toBe('already_requested');
      const [count] = await admin.db.execute<{ appeals: number; cases: number }>(sql`
      SELECT (SELECT count(*)::int FROM appeals WHERE restriction_id = ${id}::uuid) AS appeals,
             (SELECT count(*)::int FROM moderation_cases c JOIN appeals a ON a.id = c.source_id
               WHERE c.kind = 'appeal' AND a.restriction_id = ${id}::uuid) AS cases`);
      expect(count).toEqual({ appeals: 1, cases: 1 });
      expect(
        (await problemOf(appeals.submit(member, { restriction_id: id, text: 'three' }))).code,
      ).toBe('already_requested');
    });

    test('another member’s sanction is not_found; a sanction past the window is window_closed', async () => {
      const owner = await newMember();
      const other = await newMember();
      const id = await sanction(owner, 'suspended');
      expect((await problemOf(appeals.submit(other, { restriction_id: id, text: 'x' }))).code).toBe(
        'not_found',
      );
      const old = await sanction(owner, 'restricted', { ends: '60 days', ageDays: 31 });
      const closed = await problemOf(appeals.submit(owner, { restriction_id: old, text: 'x' }));
      expect(closed.code).toBe('window_closed');
      const [left] = await admin.db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM appeals WHERE user_id IN (${owner}::uuid, ${other}::uuid)`,
      );
      expect(left!.n).toBe(0);
    });
  },
);
