import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0048_profile_media_pending_upgrade.sql (MOD-04-DB-01, TRX-068,
// GAP-MOD04-02): `profile_media.hidden_reason` takes `pending_upgrade` beside the baseline's
// three reasons, and the main-photo rule is untouched. The write paths are proven in
// schema/profile-models.test.ts.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)('migration 0048: pending_upgrade on profile_media', () => {
  test('the hidden-reason CHECK lists four reasons; the main-photo CHECK still forbids a hidden main', async () => {
    const checks = await owner<{ name: string; def: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'profile_media'::regclass AND contype = 'c' ORDER BY conname`;
    const reason = checks.find((c) => c.name === 'profile_media_hidden_reason_check');
    for (const value of ['plan_lapsed', 'moderation', 'member', 'pending_upgrade']) {
      expect(reason?.def).toContain(`'${value}'`);
    }
    expect(checks.some((c) => /is_main/.test(c.def) && /hidden_reason IS NULL/.test(c.def))).toBe(
      true,
    );
  });
});
