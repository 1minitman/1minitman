import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0084_send_message.sql (MOD-08-API-06, P-0450; TRX-257): send_message(),
// record_message_failure() and acquire_conversation_slot() run as their owner with pg_temp last, only app_api may call them
// (roles.sql), the member API login with no member set is refused, and the three PLACEHOLDER
// config keys are seeded in group chat. What send_message() writes and refuses is proven in
// apps/api/src/modules/messaging/send.integration.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const member = postgres(urls.member ?? '', { max: 1, onnotice: () => {} });

const SEND =
  'send_message(uuid, uuid, uuid, message_kind_t, text, uuid, text, uuid[], safety_verdict_t, text[], int)';
const FAILURE = 'record_message_failure(uuid, uuid, uuid, send_failure_t, uuid[], bytea)';
const SLOT = 'acquire_conversation_slot(uuid, uuid, int)';

afterAll(async () => {
  await owner.end();
  await member.end();
});

describe.skipIf(!ready || !urls.member)('migration 0084: the chat send functions', () => {
  test('both run as their owner, pin pg_temp last, and only app_api may execute them', async () => {
    for (const signature of [SEND, FAILURE, SLOT]) {
      const [fn] = await owner<{ definer: boolean; config: string[] | null }[]>`
        SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
         WHERE oid = ${signature}::regprocedure`;
      expect([signature, fn]).toEqual([
        signature,
        { definer: true, config: ['search_path=public, pg_temp'] },
      ]);
      const roles = [
        'app_api',
        'app_admin_api',
        'app_worker',
        'app_queue',
        'app_readonly',
        'public',
      ];
      const rows = await owner<{ role: string; ok: boolean }[]>`
        SELECT r AS role, has_function_privilege(r, ${signature}, 'EXECUTE') AS ok
          FROM unnest(${roles}::text[]) AS r`;
      expect([signature, Object.fromEntries(rows.map((row) => [row.role, row.ok]))]).toEqual([
        signature,
        {
          app_api: true,
          app_admin_api: false,
          app_worker: false,
          app_queue: false,
          app_readonly: false,
          public: false,
        },
      ]);
    }
  });

  test('the member API login with no member set is refused by all three', async () => {
    const id = crypto.randomUUID();
    await expect(
      member`SELECT * FROM send_message(${id}::uuid, ${id}::uuid, ${id}::uuid, 'text', 'x', NULL,
                                        NULL, '{}'::uuid[], 'clean', '{}'::text[], 20)`,
    ).rejects.toMatchObject({ code: '42501', message: 'member context required' });
    await expect(
      member`SELECT record_message_failure(${id}::uuid, NULL, ${id}::uuid, 'rate_limited',
                                           '{}'::uuid[], NULL)`,
    ).rejects.toMatchObject({ code: '42501', message: 'member context required' });
    await expect(
      member`SELECT acquire_conversation_slot(${id}::uuid, ${id}::uuid, 20)`,
    ).rejects.toMatchObject({ code: '42501', message: 'member context required' });
  });

  test('the three PLACEHOLDER keys are seeded in group chat, the two composer caps public', async () => {
    const rows = await owner<
      { key: string; value: unknown; is_public: boolean; group_key: string; unit: string }[]
    >`
      SELECT key, value, is_public, group_key, unit FROM remote_config
       WHERE key IN ('chat.early_message_count', 'chat.voice_max_seconds',
                     'chat.images_per_message_max')
       ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'chat.early_message_count',
        value: 20,
        is_public: false,
        group_key: 'chat',
        unit: 'messages',
      },
      {
        key: 'chat.images_per_message_max',
        value: 10,
        is_public: true,
        group_key: 'chat',
        unit: 'images',
      },
      {
        key: 'chat.voice_max_seconds',
        value: 60,
        is_public: true,
        group_key: 'chat',
        unit: 'seconds',
      },
    ]);
  });
});
