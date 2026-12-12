import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0065_config_groups_remaining.sql (MOD-07-DB-followup-config-groups, P-0426;
// GAP-MOD07-11, decided by the coordinator on 12 Dec 2026) on a real database: each of the 15
// prefixes 0062 left without a group takes its decided group, a key that already had a group keeps
// it, and after 0062 and 0065 every config key is in a group, as A24 lists them. The file is also
// run a second time in a transaction that is rolled back, and changes nothing.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

/** One seeded key of each of the 15 prefixes, with the group GAP-MOD07-11 decided for it. */
const SAMPLES: Record<string, string> = {
  'app.recommended_update_snooze_days': 'platform',
  'markets.beta_requires_invite': 'platform',
  'chat.gold_new_conversations_daily_soft_cap': 'chat',
  'calls.ring_timeout_seconds': 'chat',
  'dm_request.expiry_days': 'chat',
  'unmatch.cooldown_days': 'chat',
  'appeals.sla_hours': 'safety',
  'cases.claim_timeout_minutes': 'safety',
  'contact.safety_sla_minutes.normal': 'support',
  'help.stale_review_days': 'support',
  'support.first_response_hours': 'support',
  'email.footer.address': 'notifications',
  'newsletter.confirm_resend_hours': 'notifications',
  'privacy.ndpc_registration': 'privacy',
  'security.detect.admin_attack': 'auth',
};

/** Keys whose group was set before 0065 (0018, 0062): the UPDATEs leave them as they were. */
const KEPT: Record<string, string> = {
  'otp.resend_seconds': 'otp',
  'nickname.hold_days': 'nickname',
  'discovery.pass_undo_seconds': 'discovery',
};

const groupsOf = async (keys: string[]) =>
  Object.fromEntries(
    (
      await owner<{ key: string; group_key: string | null }[]>`
        SELECT key, group_key FROM remote_config WHERE key IN ${owner(keys)}`
    ).map((row) => [row.key, row.group_key]),
  );

describe.skipIf(!ready)('migration 0065: the remaining A24 config groups', () => {
  test('GAP-MOD07-11: each of the 15 prefixes puts its keys in its decided group', async () => {
    expect(await groupsOf(Object.keys(SAMPLES))).toEqual(SAMPLES);
  });

  test('a key that already had a group keeps it', async () => {
    expect(await groupsOf(Object.keys(KEPT))).toEqual(KEPT);
  });

  // A24 lists every key in its group: a key added later must come with its group (keys other
  // suites create under `test.` are theirs).
  test('every config key is in a group', async () => {
    const [row] = await owner<{ ungrouped: string[] }[]>`
      SELECT coalesce(array_agg(key ORDER BY key), '{}') AS ungrouped FROM remote_config
       WHERE group_key IS NULL AND NOT starts_with(key, 'test.')`;
    const ungrouped = row?.ungrouped ?? [];
    if (ungrouped.length > 0) {
      throw new Error(
        `remote_config keys without a group: ${ungrouped.join(', ')}. A24 lists every key in its ` +
          'group: a seed INSERT sets group_key explicitly (coordinator, 12 Dec 2026; GAP-MOD07-11).',
      );
    }
  });

  // 0049 (MOD-04-API-01) seeds profile.strength_weights on another branch: a profile key with no
  // group, inserted here and rolled back, takes `presence` when the file runs (review of #421).
  test('a profile.% key takes the presence group', async () => {
    const file = await Bun.file(
      new URL('../migrations/0065_config_groups_remaining.sql', import.meta.url),
    ).text();
    const rollback = new Error('rollback');
    await owner
      .begin(async (tx) => {
        await tx`
          INSERT INTO remote_config (key, value, value_type, description, is_public, source_ref)
          VALUES ('profile.test_0065', '1', 'int', 'A test key with no group', false, 'test')`;
        await tx.unsafe(file);
        const [row] = await tx<{ group_key: string | null }[]>`
          SELECT group_key FROM remote_config WHERE key = 'profile.test_0065'`;
        expect(row?.group_key).toBe('presence');
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
  });

  test('run a second time, the file changes nothing', async () => {
    const file = await Bun.file(
      new URL('../migrations/0065_config_groups_remaining.sql', import.meta.url),
    ).text();
    const snapshot = (sql: postgres.TransactionSql) =>
      sql<{ key: string; group_key: string | null }[]>`
        SELECT key, group_key FROM remote_config WHERE NOT starts_with(key, 'test.') ORDER BY key`;
    const rollback = new Error('rollback');
    // Repeatable read: another suite's committed change between the two reads cannot show up.
    await owner
      .begin('isolation level repeatable read', async (tx) => {
        const before = await snapshot(tx);
        await tx.unsafe(file);
        expect(await snapshot(tx)).toEqual(before);
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
  });
});
