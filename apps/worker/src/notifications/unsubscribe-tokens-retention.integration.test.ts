import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { unsubscribeTokensRetentionPart } from './unsubscribe-tokens-retention';

// P-0612 (TRX-397): MOD-11's `retention.purge` part removes member e-mail unsubscribe links past
// `expires_at` and keeps live ones. Every row is synthetic and goes with its fixture member.
const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('retention.purge · notifications.unsubscribe_tokens', () => {
  let worker: Database;
  let owner: postgres.Sql;
  let memberId = '';
  const run = randomUUID().slice(0, 8);
  const hash = () => createHash('sha256').update(randomBytes(32).toString('base64url')).digest();

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 1 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const [member] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name) VALUES (${`purge.${run}@example.test`}, 'Test')
      RETURNING id`;
    memberId = member!.id;
  });

  afterAll(async () => {
    await owner`DELETE FROM users WHERE id = ${memberId}`;
    await Promise.all([owner.end(), worker.close()]);
  });

  test('expired links go, live ones stay; a second run removes nothing', async () => {
    const expired = [hash(), hash(), hash()];
    const live = hash();
    for (const tokenHash of expired) {
      await owner`INSERT INTO email_unsubscribe_tokens (token_hash, user_id, category_key, created_at,
                                                        expires_at)
                  VALUES (${tokenHash}, ${memberId}, 'news', now() - interval '61 days',
                          now() - interval '1 day')`;
    }
    await owner`INSERT INTO email_unsubscribe_tokens (token_hash, user_id, category_key, expires_at)
                VALUES (${live}, ${memberId}, 'news', now() + interval '60 days')`;
    // About to expire, but not yet: it stays.
    const soon = hash();
    await owner`INSERT INTO email_unsubscribe_tokens (token_hash, user_id, category_key, expires_at)
                VALUES (${soon}, ${memberId}, 'news', now() + interval '1 minute')`;
    const part = unsubscribeTokensRetentionPart();
    expect(part).toMatchObject({ name: 'notifications.unsubscribe_tokens', owner: 'MOD-11' });
    const context = { database: worker, logger: recordingLogger() };
    const first = await part.run(context);
    expect(first.expired_links).toBeGreaterThanOrEqual(3);
    const left = await owner<{ live: boolean }[]>`
      SELECT expires_at > now() AS live FROM email_unsubscribe_tokens WHERE user_id = ${memberId}`;
    expect([...left]).toEqual([{ live: true }, { live: true }]);
    expect(await part.run(context)).toEqual({ expired_links: 0 });
  });

  test('a stopped run removes nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const part = unsubscribeTokensRetentionPart();
    expect(
      await part.run({
        database: worker,
        logger: recordingLogger(),
        signal: controller.signal,
      }),
    ).toEqual({ expired_links: 0 });
  });
});
