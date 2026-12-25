import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0285_dm_request_spam_weights.sql (P-1002, TRX-778): the Direct Spec spam
// score's numbers in one server-only JSON key, seeded at P-0782's values.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('0285 · dm_request.spam_weights (P-1002)', () => {
  test("P-0782's numbers, json, not public, group chat", async () => {
    const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, group_key FROM remote_config
       WHERE key = 'dm_request.spam_weights'`;
    expect([...rows]).toEqual([
      {
        key: 'dm_request.spam_weights',
        value: {
          new_account_hours: 168,
          hour_burst: 5,
          day_burst: 12,
          recent_answer_days: 30,
          min_answered: 5,
          weights: {
            new_account: 0.2,
            hour_burst: 0.25,
            day_burst: 0.15,
            decline_share: 0.35,
            note_flagged: 0.5,
          },
        },
        value_type: 'json',
        is_public: false,
        group_key: 'chat',
      },
    ]);
  });
});
