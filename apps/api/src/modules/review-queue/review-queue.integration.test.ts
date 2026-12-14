import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database, type Tx } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import { sql } from 'drizzle-orm';
import { CASE_QUEUE_ORDER, escalateCases } from './index';

// The shared queue order on PostgreSQL (MOD-04-API-followup-escalate-priority, P-0488, TRX-280):
// an escalated case goes back at the highest priority and comes out first. Every row written here
// is rolled back.
const url = process.env.ADMIN_DATABASE_URL;

describe.skipIf(!url)('the review-queue order on PostgreSQL', () => {
  let database: Database;
  beforeAll(() => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
  });
  afterAll(async () => {
    await database.close();
  });

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(database, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  /** A queued `media_review` case due `dueMinutes` from now, at the default priority. */
  const addCase = async (tx: Tx, dueMinutes: number): Promise<string> => {
    const [row] = await tx.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, source_table, source_id, sla_due_at)
      VALUES ('media_review', 'media_assets', uuid_v7(),
              now() + make_interval(mins => ${dueMinutes}))
      RETURNING id`);
    return row!.id;
  };

  test('the highest priority is the CHECK maximum, and the lowest its minimum', async () => {
    const [row] = await database.db.execute<{ definition: string }>(sql`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE conrelid = 'moderation_cases'::regclass AND contype = 'c'
         AND pg_get_constraintdef(oid) LIKE '%priority%'`);
    const bounds = /priority >= (\d+)\).*priority <= (\d+)\)/.exec(row!.definition);
    expect(bounds?.slice(1).map(Number)).toEqual([CASE_PRIORITY.lowest, CASE_PRIORITY.highest]);
  });

  test('an escalated case comes out before an older case at the default priority', async () => {
    const order = await rolledBack(async (tx) => {
      const older = await addCase(tx, 10);
      const escalated = await addCase(tx, 60);
      const [moved] = await escalateCases(tx, [escalated]);
      expect(moved).toMatchObject({ status: 'queued', priority: CASE_PRIORITY.highest });
      expect(moved!.escalated_at).not.toBeNull();
      const rows = await tx.execute<{ id: string }>(sql`
        SELECT id FROM moderation_cases WHERE id IN (${older}::uuid, ${escalated}::uuid)
         ORDER BY ${CASE_QUEUE_ORDER}`);
      return { ids: rows.map((r) => r.id), older, escalated };
    });
    expect(order.ids).toEqual([order.escalated, order.older]);
  });

  test('at one priority the earlier SLA comes first', async () => {
    const order = await rolledBack(async (tx) => {
      const later = await addCase(tx, 60);
      const sooner = await addCase(tx, 10);
      const rows = await tx.execute<{ id: string }>(sql`
        SELECT id FROM moderation_cases WHERE id IN (${later}::uuid, ${sooner}::uuid)
         ORDER BY ${CASE_QUEUE_ORDER}`);
      return { ids: rows.map((r) => r.id), later, sooner };
    });
    expect(order.ids).toEqual([order.sooner, order.later]);
  });
});
