import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0369_briefing_expiry_no_default.sql (P-1377, TRX-1152; closes GAP-MOD10-47): the
// GD3 briefing's expiry has no coded 6-month default, so an insert must name it (the member API
// writes it from `gold.briefing_refresh_months`), and one that names it is stored as given.
const urls = {
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const worker = postgres(urls.worker ?? '', { max: 1, onnotice: () => {} });
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const made: string[] = [];

afterAll(async () => {
  if (ready && made.length > 0) await owner`DELETE FROM users WHERE id = ANY(${made})`;
  await Promise.all([worker.end(), owner.end()]);
});

/** The SQLSTATE a statement fails with, or 'ok'. */
const stateOf = async (work: Promise<unknown>) => {
  try {
    await work;
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

describe.skipIf(!ready)('0369 · safety_briefing_acks.expires_at has no default', () => {
  test('the column is NOT NULL with no default', async () => {
    const [column] = await owner<{ nullable: string; fallback: string | null }[]>`
      SELECT is_nullable AS nullable, column_default AS fallback
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'safety_briefing_acks'
         AND column_name = 'expires_at'`;
    expect({ ...column }).toEqual({ nullable: 'NO', fallback: null });
    // The table's dictionary text names the key, not a coded period (review of #1311).
    const [table] = await owner<{ comment: string }[]>`
      SELECT obj_description('safety_briefing_acks'::regclass, 'pg_class') AS comment`;
    expect(table!.comment).toContain('gold.briefing_refresh_months');
    expect(table!.comment).not.toContain('6 months');
  });

  test('an insert without the expiry fails (23502); one that names it is stored as given', async () => {
    const [user] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`p1377-${randomUUID()}@example.test`}, 'Synthetic', 'active', 10)
      RETURNING id::text AS id`;
    made.push(user!.id);
    expect(
      await stateOf(worker`
        INSERT INTO safety_briefing_acks (user_id, briefing_version, cards_viewed)
        VALUES (${user!.id}, 'v1', '{1,2,3,4}')`),
    ).toBe('23502');
    const [row] = await worker<{ months: number }[]>`
      INSERT INTO safety_briefing_acks (user_id, briefing_version, cards_viewed, expires_at)
      VALUES (${user!.id}, 'v1', '{1,2,3,4}', now() + make_interval(months => 3))
      RETURNING (extract(year FROM age(expires_at, acknowledged_at)) * 12
                 + extract(month FROM age(expires_at, acknowledged_at)))::int AS months`;
    expect(row!.months).toBe(3);
  });
});
