import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { createCooldownsPurge } from './cooldowns-purge';
import { createQuotaReset } from './quota-reset';

// MOD-07-WRK-01 (P-0435, TRX-239) on PostgreSQL: `cooldowns.purge` removes only expired pair
// cooldowns, in batches; `quota.reset` queues N10 at 18:00 local to members who hit their daily cap
// on the previous local day, at most once (GAP-MOD07-27). Each run is limited to this file's own
// members (`onlyUsers`), as the suites share one database in CI.

describe.skipIf(!databaseTestsReady)('the MOD-07 discovery jobs on PostgreSQL (P-0435)', () => {
  let worker: Database;
  const run = crypto.randomUUID().slice(0, 8);

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  const members: string[] = [];
  afterAll(async () => {
    // Takes the shared-tables lock: the cascade must not deadlock with partition DDL.
    await locked(() => worker.sql`DELETE FROM users WHERE id = ANY(${members}::uuid[])`);
    await worker.close();
  });

  let n = 0;
  const newMember = async (
    options: { zone?: string; country?: string; role?: string; verified?: boolean } = {},
  ) => {
    n += 1;
    const verified = options.verified ?? false;
    const [row] = await worker.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, country, role, is_verified, verified_at)
      VALUES (${`jobs.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, ${options.country ?? 'NG'},
              ${options.role ?? 'BASIC'}::member_role_t, ${verified}, ${verified ? sql`now()` : null})
      RETURNING id::text AS id`);
    await worker.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, timezone)
      VALUES (${row!.id}::uuid, ${`Jb${n}x`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ${options.zone ?? 'Africa/Lagos'})`);
    members.push(row!.id);
    return row!.id;
  };

  describe('cooldowns.purge', () => {
    test('expired cooldowns go, in batches; live ones stay', async () => {
      const a = await newMember();
      const others = await Promise.all([1, 2, 3, 4, 5].map(() => newMember()));
      for (const [i, other] of others.entries()) {
        await worker.db.execute(sql`
          INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
          VALUES (${a}::uuid, ${other}::uuid, 'pass',
                  ${i < 4 ? sql`now() - interval '1 hour'` : sql`now() + interval '1 day'`})`);
      }
      await createCooldownsPurge({ batchSize: 3, onlyUsers: members }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
      const left = await worker.db.execute<{ other_id: string }>(
        sql`SELECT other_id::text AS other_id FROM pair_cooldowns WHERE user_id = ${a}::uuid`,
      );
      expect(left.map((row) => row.other_id)).toEqual([others[4]!]);
      // A rerun finds nothing to do.
      await createCooldownsPurge({ batchSize: 3, onlyUsers: members }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );
      expect(
        await worker.db.execute(sql`SELECT 1 FROM pair_cooldowns WHERE user_id = ${a}::uuid`),
      ).toHaveLength(1);
    });

    test('a stopped worker deletes nothing', async () => {
      const a = await newMember();
      const b = await newMember();
      await worker.db.execute(sql`
        INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
        VALUES (${a}::uuid, ${b}::uuid, 'pass', now() - interval '1 hour')`);
      const stopped = new AbortController();
      stopped.abort();
      // P-1336: stopped at once, so the rule's count is 0.
      expect(
        await createCooldownsPurge({ onlyUsers: members }).handle(
          {},
          { database: worker, logger: recordingLogger(), signal: stopped.signal },
        ),
      ).toEqual({ rows_affected: { pair_cooldowns: 0 } });
      expect(
        await worker.db.execute(sql`SELECT 1 FROM pair_cooldowns WHERE user_id = ${a}::uuid`),
      ).toHaveLength(1);
    });
  });

  test('migrations 0067 and 0195: the three MOD-07 jobs have their cron', async () => {
    const rows = await worker.db.execute<{ name: string; cron: string | null }>(sql`
      SELECT name, cron FROM worker_jobs
       WHERE name IN ('cooldowns.purge', 'quota.reset', 'feed.refill') ORDER BY name`);
    expect([...rows]).toEqual([
      { name: 'cooldowns.purge', cron: '30 3 * * *' },
      { name: 'feed.refill', cron: '* * * * *' },
      { name: 'quota.reset', cron: '0 * * * *' },
    ]);
  });

  describe('quota.reset', () => {
    // 17:00 UTC is 18:00 in Lagos (UTC+1, no daylight saving): the job's hour there.
    const LAGOS_SIX_PM = new Date('2026-12-12T17:00:00.000Z');
    const YESTERDAY = '2026-12-11';
    const counter = (memberId: string, day: string, count: number, limit: number | null) =>
      worker.db.execute(sql`
        INSERT INTO usage_counters (user_id, metric, period_start, period_kind, count, limit_snapshot)
        VALUES (${memberId}::uuid, 'specs_viewed', ${day}::date, 'day', ${count}, ${limit})`);
    const notices = async (memberId: string) =>
      worker.db.execute<{ template_code: string; dedupe_key: string; params: unknown }>(sql`
        SELECT template_code, dedupe_key, params FROM notifications WHERE user_id = ${memberId}::uuid
         ORDER BY dedupe_key`);
    const runAt = (at: Date) =>
      createQuotaReset({ now: () => at, onlyUsers: members }).handle(
        {},
        { database: worker, logger: recordingLogger() },
      );

    test('at 18:00 local, a member who hit the cap yesterday gets N10 once', async () => {
      const capped = await newMember();
      await counter(capped, YESTERDAY, 25, 25);
      await runAt(LAGOS_SIX_PM);
      // N10 goes to push and the inbox (P-0831, MOD-11 rule 3): one row per channel.
      expect([...(await notices(capped))]).toEqual(
        ['in_app', 'push'].map((channel) => ({
          template_code: 'N10',
          dedupe_key: `n10:${capped}:2026-12-12:${channel}`,
          params: { count: 25 },
        })),
      );
      await runAt(LAGOS_SIX_PM);
      expect(await notices(capped)).toHaveLength(2);
    });

    test('no N10: below the cap, no counter, an hour other than 18:00, not active, or no cap for the role', async () => {
      const below = await newMember();
      await counter(below, YESTERDAY, 10, 25);
      const none = await newMember();
      const early = await newMember({ zone: 'Europe/London' });
      await counter(early, YESTERDAY, 25, 25);
      const suspended = await newMember();
      await worker.db.execute(
        sql`UPDATE users SET status = 'suspended' WHERE id = ${suspended}::uuid`,
      );
      await counter(suspended, YESTERDAY, 25, 25);
      const premium = await newMember({ role: 'CLASSIC', verified: true });
      await counter(premium, YESTERDAY, 30, 30);
      await runAt(LAGOS_SIX_PM);
      for (const id of [below, none, early, suspended, premium])
        expect(await notices(id)).toHaveLength(0);
    });

    test('a zone PostgreSQL does not know falls back to the country’s', async () => {
      const unknownZone = await newMember({ zone: 'Mars/Olympus_Mons', country: 'NG' });
      await counter(unknownZone, YESTERDAY, 50, 50);
      await runAt(LAGOS_SIX_PM);
      expect(await notices(unknownZone)).toHaveLength(2);
    });
  });
});
