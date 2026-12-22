import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import { withMemberTx } from './transactions';

// Proves migration 0236_meetup_feedback.sql (P-0768, TRX-543) on a real database:
// record_meetup_feedback() refuses another member's id (the 0007 actor guard) and an unknown
// feeling, and only the member API may execute it. Its behaviour (rule 22: the signal, once,
// after the end, participants only, groups name no one) is apps/api's
// feedback.integration.test.ts.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);

describe.skipIf(!ready)('0236 · record_meetup_feedback (P-0768)', () => {
  let member: Database;
  let owner: postgres.Sql;
  const made: string[] = [];

  beforeAll(() => {
    member = createDatabase({ url: urls.api!, surface: 'member', appEnv: 'local', max: 1 });
    owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (made.length > 0) await owner`DELETE FROM users WHERE id = ANY(${made}::uuid[])`;
    await owner.end();
    await member.close();
  });

  const user = async () => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`p0768-${randomUUID()}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    made.push(row!.id);
    return row!.id;
  };
  const refusal = (actor: string, as: string, feeling: string) =>
    withMemberTx(member, as, (tx) =>
      tx.execute(
        sql`SELECT record_meetup_feedback(${actor}::uuid, ${randomUUID()}::uuid, ${feeling})`,
      ),
    ).then(
      () => 'none',
      (error: { cause?: { code?: string; message?: string } }) =>
        `${error.cause?.code} ${error.cause?.message}`,
    );

  test('the actor guard and the feeling check come first; an unknown meet-up is not found', async () => {
    const [ada, ben] = [await user(), await user()];
    expect(await refusal(ben, ada, 'great')).toBe('42501 actor mismatch');
    expect(await refusal(ada, ada, 'meh')).toBe('22023 invalid');
    expect(await refusal(ada, ada, 'great')).toBe('P0002 not found');
  });

  test('EXECUTE is the member API’s only', async () => {
    const [grants] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', 'record_meetup_feedback(uuid, uuid, text)', 'EXECUTE') AS api,
             has_function_privilege('app_worker', 'record_meetup_feedback(uuid, uuid, text)', 'EXECUTE') AS worker,
             has_function_privilege('app_admin_api', 'record_meetup_feedback(uuid, uuid, text)', 'EXECUTE') AS admin,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.proname = 'record_meetup_feedback' AND x.grantee = 0) AS public`;
    expect({ ...grants }).toEqual({ api: true, worker: false, admin: false, public: false });
  });
});
