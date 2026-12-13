import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0092_chat_action_limits.sql (P-0472; TRX-267): the `chat.actions` policy and the
// admin-managed per-socket frame cap, in group realtime. The routes and the gateway that apply them
// are proven in apps/api (actions.test.ts, intro-routes.test.ts, gateway.test.ts).
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0092: chat action limits', () => {
  test('chat.actions: per member, 120 a minute, no lockout, active', async () => {
    const [row] = await owner<
      {
        scope: string;
        max_requests: number;
        window_seconds: number;
        lockout_seconds: number | null;
        is_active: boolean;
      }[]
    >`SELECT scope, max_requests, window_seconds, lockout_seconds, is_active
        FROM rate_limit_policies WHERE key = 'chat.actions'`;
    expect(row).toEqual({
      scope: 'account',
      max_requests: 120,
      window_seconds: 10 * 6,
      lockout_seconds: null,
      is_active: true,
    });
  });

  test('the frame cap is an admin-managed int in group realtime, not public, bounded', async () => {
    const [row] = await owner<
      {
        value: unknown;
        value_type: string;
        is_public: boolean;
        group_key: string;
        unit: string;
        min_value: number;
        max_value: number;
      }[]
    >`SELECT value, value_type, is_public, group_key, unit, min_value::int AS min_value, max_value::int AS max_value
        FROM remote_config WHERE key = 'realtime.socket_frames_per_minute'`;
    expect(row).toEqual({
      value: 300,
      value_type: 'int',
      is_public: false,
      group_key: 'realtime',
      unit: 'frames',
      min_value: 30,
      max_value: 3000,
    });
  });
});
