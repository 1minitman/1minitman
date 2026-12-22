import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0229_chat_image_rejected_rule.sql (P-0804, TRX-579) on a real database: the
// `chat_image_rejected` rule is seeded as a classifier on the chat surface whose action is flag,
// never auto_restrict, active. The worker's hit and the no-restriction proof are
// media-process.integration.test.ts. Reads only.

const urls = {
  migration: process.env.DATABASE_MIGRATION_URL,
  api: process.env.DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0229 · the chat_image_rejected rule (P-0804)', () => {
  test('a classifier rule on the chat surface, action flag (never auto_restrict), active, with no pattern', async () => {
    const [rule] = await owner<Record<string, unknown>[]>`
      SELECT kind::text AS kind, pattern, applies_to, action::text AS action, is_active, name
        FROM abuse_rules WHERE key = 'chat_image_rejected'`;
    expect({ ...rule }).toEqual({
      kind: 'classifier',
      pattern: null,
      applies_to: ['message'],
      action: 'flag',
      is_active: true,
      name: 'Chat image rejected by image moderation',
    });
  });
});
