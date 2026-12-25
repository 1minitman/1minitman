import { createDatabase, type Database } from '@1minitman/db';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { createLogger } from '../../platform/logger';
import type { MemberPrincipal } from '../../platform/auth/principals';
import { createAnalyticsModule } from './index';

// P-0986 (TRX-761): `POST /v1/events`' write through the member pool, as `main.ts` composes it
// (`createAnalyticsModule` on the member database, each batch in the member's transaction). The
// other analytics suite drives the store on the admin connection, so this is the test that holds
// the member API's login to what an event insert needs: the event id's sequence
// (`analytics_events_id_seq`, P-0976) and the table's INSERT. Rows are this run's and removed after.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(memberUrl && ownerUrl && redisUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'The member ingest test needs DATABASE_URL, DATABASE_MIGRATION_URL and REDIS_URL in CI',
  );
}

describe.skipIf(!ready)('product events through the member pool (P-0986)', () => {
  let member: Database;
  let owner: postgres.Sql;
  let redis: RedisClient;
  const run = crypto.randomUUID().slice(0, 8);
  let memberId = '';

  beforeAll(async () => {
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    redis = new RedisClient(redisUrl!);
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, locale, country)
      VALUES (${`ingest.${run}@example.test`}, 'en', 'NG') RETURNING id::text AS id`;
    memberId = row!.id;
    // Rule 1: events are kept only with analytics consent.
    await owner`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code)
      VALUES (${memberId}::uuid, 'analytics', 'granted', 'v1', 'LG6')`;
  });

  afterAll(async () => {
    // Clean-up only: consent_records and analytics_events refuse deletes from the app logins.
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM analytics_events WHERE user_id = ${memberId}::uuid`;
      await tx`DELETE FROM consent_records WHERE user_id = ${memberId}::uuid`;
      await tx`DELETE FROM users WHERE id = ${memberId}::uuid`;
    });
    await owner.end();
    redis.close();
    await member.close();
  });

  test("a consenting member's event is stored, as the member API's login", async () => {
    const analytics = createAnalyticsModule({
      database: member,
      redis,
      logger: createLogger('error'),
      remoteConfig: {} as never,
      limit: { max: () => Promise.resolve(10) },
    });
    const principal = {
      memberId,
      sessionId: crypto.randomUUID(),
      clientKind: 'app',
    } as unknown as MemberPrincipal;
    const id = crypto.randomUUID();
    const answer = await analytics.ingest.ingest(principal, [
      { id, name: 'd1.reaction.like', occurred_at: new Date().toISOString() },
    ]);
    expect(answer).toMatchObject({ accepted: 1 });
    const rows = await owner<{ id: string; name: string }[]>`
      SELECT id::text AS id, event_name AS name FROM analytics_events WHERE user_id = ${memberId}::uuid`;
    expect(rows.map((row) => row.name)).toEqual(['d1.reaction.like']);
    // The id is the server's, drawn from the table's sequence.
    expect(Number(rows[0]!.id)).toBeGreaterThan(0);
  });
});
