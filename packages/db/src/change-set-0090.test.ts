import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0090_chat_typing_policy.sql (MOD-08-API-10, P-0454; TRX-265): the `chat.typing`
// policy caps a member's typing frames at 20 in 10 seconds, with no lockout. The handlers' silent
// drop over it is proven in apps/api/src/modules/messaging/socket.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0090: the chat.typing policy', () => {
  test('per member, 20 frames in 10 seconds, no lockout, active', async () => {
    const [row] = await owner<
      {
        scope: string;
        max_requests: number;
        window_seconds: number;
        lockout_seconds: number | null;
        is_active: boolean;
      }[]
    >`
      SELECT scope::text AS scope, max_requests, window_seconds, lockout_seconds, is_active
        FROM rate_limit_policies WHERE key = 'chat.typing'`;
    expect(row).toEqual({
      scope: 'account',
      max_requests: 20,
      window_seconds: 10,
      lockout_seconds: null,
      is_active: true,
    });
  });
});
