import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0062_discovery_config_groups.sql (MOD-07-DB-01, P-0424; TRX-227, TRX-052) on a
// real database: every prefix of GAP-MOD07-09 puts its keys in the A24 group, a key that already
// had a group keeps it, and the three Spotlight schedule keys of GAP-MOD07-05 are seeded exactly.
// The file is also run a second time in a transaction that is rolled back, and changes nothing.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

/** One seeded key of each prefix of the gap row, with the group it now has. */
const SAMPLES: Record<string, string> = {
  'discovery.pass_undo_seconds': 'discovery',
  'discovery.scarcity_threshold': 'discovery',
  'intro.window_hours': 'intro',
  'presence.auto_away_minutes': 'presence',
  'media.clip_max_seconds': 'presence',
  'safety.sanctions_ladder': 'safety',
  'block.undo_seconds': 'safety',
  'checkin.max_snoozes': 'safety',
  'meetup.invite_expiry_hours': 'safety',
  'share_link.expiry_hours_after': 'safety',
  'trusted_contacts.max': 'safety',
  'gold.sim_swap_hold_hours': 'gold',
  'groups.max_members': 'groups',
  'direct_spec.note_max': 'groups',
  'billing.grace_days': 'billing',
  'lapse.hide_extras_days': 'billing',
  'deletion.grace_days': 'billing',
  // Moved to the privacy group by migration 0197 (MOD-16-API-03, P-0627).
  'export.link_valid_days': 'privacy',
  'badge.sla_hours': 'verification',
  'auth.session_absolute_days': 'auth',
  'notifications.quiet_start': 'notifications',
};

/** Keys that had a group before 0062 (baseline B13 and 0018): the UPDATEs leave them as they were. */
const KEPT: Record<string, string> = {
  'discovery.daily_cap.basic': 'discovery',
  'intro.text_max_chars': 'intro',
  'nickname.change_cooldown_days': 'nickname',
  'nickname.hold_days': 'nickname',
  'otp.resend_seconds': 'otp',
  'otp.ttl_minutes': 'otp',
  'spotlight.rotations_per_week': 'spotlight',
};

const groupsOf = async (sql: postgres.Sql | postgres.TransactionSql, keys: string[]) =>
  Object.fromEntries(
    (
      await sql<{ key: string; group_key: string | null }[]>`
        SELECT key, group_key FROM remote_config WHERE key IN ${sql(keys)}`
    ).map((row) => [row.key, row.group_key]),
  );

describe.skipIf(!ready)('migration 0062: the A24 config groups and the Spotlight keys', () => {
  test('GAP-MOD07-09: each prefix puts its keys in its group', async () => {
    expect(await groupsOf(owner, Object.keys(SAMPLES))).toEqual(SAMPLES);
  });

  test('every key of every prefix has a group', async () => {
    const [row] = await owner<{ ungrouped: string[] }[]>`
      SELECT coalesce(array_agg(key ORDER BY key), '{}') AS ungrouped FROM remote_config
       WHERE group_key IS NULL
         AND split_part(key, '.', 1) IN ('discovery', 'intro', 'presence', 'nickname', 'media',
             'safety', 'block', 'checkin', 'meetup', 'share_link', 'trusted_contacts', 'gold',
             'groups', 'direct_spec', 'billing', 'lapse', 'deletion', 'export', 'verification',
             'badge', 'auth', 'otp', 'login', 'notifications')`;
    expect(row?.ungrouped).toEqual([]);
  });

  test('a key that already had a group keeps it', async () => {
    expect(await groupsOf(owner, Object.keys(KEPT))).toEqual(KEPT);
  });

  test('GAP-MOD07-05: the three Spotlight schedule keys, exactly', async () => {
    const rows = await owner<
      {
        key: string;
        value: unknown;
        value_type: string;
        description: string;
        is_public: boolean;
        source_ref: string;
        group_key: string;
        min_value: string | null;
        max_value: string | null;
        unit: string | null;
      }[]
    >`
      SELECT key, value, value_type, description, is_public, source_ref, group_key,
             min_value, max_value, unit
        FROM remote_config
       WHERE key IN ('spotlight.rotation_weekdays', 'spotlight.peak_window', 'spotlight.turn_minutes')
       ORDER BY key`;
    const unbounded = { min_value: null, max_value: null, unit: null };
    expect([...rows]).toEqual([
      {
        key: 'spotlight.peak_window',
        value: null,
        value_type: 'json',
        description: 'Local start and end hour of the Spotlight window. Not set: owner to decide',
        is_public: false,
        source_ref: 'TR §11',
        group_key: 'spotlight',
        ...unbounded,
      },
      {
        key: 'spotlight.rotation_weekdays',
        value: [1, 3, 5],
        value_type: 'json',
        description: 'ISO weekdays of the Spotlight rotations',
        is_public: false,
        source_ref: 'OD-18',
        group_key: 'spotlight',
        ...unbounded,
      },
      {
        key: 'spotlight.turn_minutes',
        value: null,
        value_type: 'int',
        description: 'Length of one Spotlight turn. Not set: owner to decide',
        is_public: false,
        source_ref: 'TR §11',
        group_key: 'spotlight',
        ...unbounded,
      },
    ]);
    // "Not set" is JSON null, as the seeds test counts it, never SQL NULL (the column is NOT NULL).
    const [notSet] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM remote_config
       WHERE key IN ('spotlight.peak_window', 'spotlight.turn_minutes') AND value = 'null'::jsonb`;
    expect(notSet?.n).toBe(2);
  });

  test('run a second time, the file changes nothing', async () => {
    const file = await Bun.file(
      new URL('../migrations/0062_discovery_config_groups.sql', import.meta.url),
    ).text();
    const snapshot = (sql: postgres.TransactionSql) =>
      sql<{ key: string; group_key: string | null; value: unknown; version: number }[]>`
        SELECT key, group_key, value, version FROM remote_config
         WHERE NOT starts_with(key, 'test.') ORDER BY key`;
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
