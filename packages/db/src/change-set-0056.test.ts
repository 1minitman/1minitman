import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0056_profile_hidden_main_photo.sql (P-0398, TRX-212, GAP-MOD04-16):
// `profiles.hidden_reason` takes `main_photo` beside the baseline's seven reasons. The write paths
// are proven in apps/api media-moderation/moderation.integration.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0056: main_photo on profiles.hidden_reason', () => {
  test('the hidden-reason CHECK lists the seven baseline reasons and main_photo', async () => {
    const [check] = await owner<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'profiles'::regclass AND conname = 'profiles_hidden_reason_check'`;
    for (const value of [
      'member_break',
      'deletion_pending',
      'restricted',
      'suspended',
      'banned',
      'unverified_consent',
      'age_check',
      'main_photo',
    ]) {
      expect(check?.def).toContain(`'${value}'`);
    }
  });
});
