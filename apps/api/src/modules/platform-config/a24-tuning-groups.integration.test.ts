import { createDatabase } from '@1minitman/db';
import { A24_TUNING_GROUPS, a24TuningGroupOf } from '@1minitman/contracts';
import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';

// A24's tuning screen groups (MOD-07-ADM-01, P-0892; coordinator, 24 Dec 2026) against the
// seeded `remote_config`: every key lands in exactly one group, and the keys A24's table names are
// in the group A24 names. Read through the admin surface, as the console's `GET /config/remote`.

const adminUrl = process.env.ADMIN_DATABASE_URL;
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !adminUrl) throw new Error('A24 tuning group tests need ADMIN_DATABASE_URL in CI');

const database = adminUrl
  ? createDatabase({ url: adminUrl, surface: 'admin', appEnv: 'local', max: 1 })
  : null;

/** [ADM A24] tuning table: each group's seeded keys, as A24 lists them. */
const A24_KEYS: Record<string, string[]> = {
  discovery: [
    'discovery.daily_cap.basic',
    'discovery.daily_cap.verified_free',
    'discovery.pass_undo_seconds',
    'discovery.pass_memory_days',
    'discovery.scarcity_threshold',
    'discovery.default_distance_km',
  ],
  intro: [
    'intro.seconds',
    'intro.extended_seconds',
    'intro.window_hours',
    'intro.voice_max_seconds',
    'intro.audio_retention_days',
  ],
  presence: [
    'presence.auto_away_minutes',
    'nickname.change_cooldown_days',
    'nickname.hold_days',
    'media.delete_undo_seconds',
    'media.soft_delete_days',
    'media.clip_max_seconds',
  ],
  safety: [
    'block.undo_seconds',
    'block.rematch_hours',
    'checkin.response_minutes',
    'meetup.invite_expiry_hours',
    'share_link.expiry_hours_after',
    'trusted_contacts.max',
  ],
  gold: [
    'gold.carrier_recheck_days',
    'gold.sim_swap_hold_hours',
    'gold.briefing_refresh_months',
    'gold.new_account_abroad_ds_7d',
  ],
  groups: ['groups.max_members', 'direct_spec.note_max'],
  billing: [
    'billing.grace_days',
    'billing.trial_days',
    'lapse.hide_extras_days',
    'deletion.grace_days',
    'export.link_valid_days',
  ],
  verification: ['badge.sla_hours', 'badge.liveness_attempts'],
  auth: ['otp.ttl_minutes', 'otp.resend_seconds'],
  notifications: ['notifications.quiet_start', 'notifications.quiet_end'],
};

/**
 * A24's Auth row also names these, which are not `remote_config` keys: they are the rate-limit
 * policies `otp.send`, `otp.send.email` and `login.account` (P-0892 finding; the screen points to
 * A31's Rate limits). If one is ever seeded as a key, this test asks for it to be placed.
 */
const A24_NOT_REMOTE_CONFIG = [
  'otp.max_sends_per_hour',
  'login.max_wrong_passwords',
  'login.lockout_minutes',
];

describe.skipIf(!database)('A24 tuning groups on the seeded remote_config (P-0892)', () => {
  afterAll(async () => {
    await database?.close();
  });

  const seeded = async () =>
    database!.db.execute<{ key: string; group_key: string | null }>(
      sql`SELECT key, group_key FROM remote_config ORDER BY key`,
    );

  test('every seeded key lands in exactly one group', async () => {
    const rows = [...(await seeded())];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const byKey = A24_TUNING_GROUPS.filter((group) =>
        (group.keys as readonly string[]).includes(row.key),
      );
      const byGroupKey = A24_TUNING_GROUPS.filter((group) =>
        (group.groupKeys as readonly string[]).includes(row.group_key ?? ''),
      );
      // Never two candidates of the same kind: the key's place is never ambiguous.
      expect({
        key: row.key,
        byKey: byKey.length <= 1,
        byGroupKey: byGroupKey.length <= 1,
      }).toEqual({ key: row.key, byKey: true, byGroupKey: true });
      // The key's own placing wins, then its group_key's, else `other`.
      expect({ key: row.key, group: a24TuningGroupOf(row) }).toEqual({
        key: row.key,
        group: byKey[0]?.id ?? byGroupKey[0]?.id ?? 'other',
      });
    }
    // The groups together, with `other`, hold each key once.
    const counts = new Map<string, number>();
    for (const row of rows) {
      const id = a24TuningGroupOf(row);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    expect([...counts.values()].reduce((a, b) => a + b, 0)).toBe(rows.length);
  });

  test("the keys A24's table names are seeded and in A24's group", async () => {
    const rows = new Map([...(await seeded())].map((row) => [row.key, row]));
    for (const [group, keys] of Object.entries(A24_KEYS)) {
      for (const key of keys) {
        const row = rows.get(key);
        expect({ key, seeded: row !== undefined }).toEqual({ key, seeded: true });
        expect({ key, group: a24TuningGroupOf(row!) as string }).toEqual({ key, group });
      }
    }
    for (const key of A24_NOT_REMOTE_CONFIG) expect(rows.has(key)).toBe(false);
  });
});
