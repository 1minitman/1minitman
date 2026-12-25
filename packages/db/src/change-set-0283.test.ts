import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0283_named_analytics_and_unset_keys.sql (P-1001, TRX-777; GAP-MOD18-05,
// GAP-MOD14-21, GAP-MOD15-11): the four analytics keys at the values the code used as literals,
// and the help and waitlist keys seeded unset (JSON null), all server-only and bounded.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });
const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

describe.skipIf(!ready)(
  '0283 · named analytics keys and the unset help and waitlist keys (P-1001)',
  () => {
    test('each key: its value, type, bounds, unit and group; none public', async () => {
      const rows = await owner<Record<string, unknown>[]>`
      SELECT key, value, value_type, is_public, min_value::int AS min, max_value::int AS max, unit,
             group_key
        FROM remote_config
       WHERE key IN ('analytics.min_cell_size', 'analytics.mau_window_days',
                     'analytics.funnel_windows_days', 'stats.refresh_minutes',
                     'help.min_votes_for_rate', 'waitlist.invite_valid_days')
       ORDER BY key`;
      const row = (
        key: string,
        value: unknown,
        type: string,
        min: number | null,
        max: number | null,
        unit: string | null,
        group: string,
      ) => ({
        key,
        value,
        value_type: type,
        is_public: false,
        min,
        max,
        unit,
        group_key: group,
      });
      expect([...rows]).toEqual([
        row('analytics.funnel_windows_days', [7, 30, 90], 'json', null, null, null, 'analytics'),
        row('analytics.mau_window_days', 30, 'int', 1, 90, 'days', 'analytics'),
        row('analytics.min_cell_size', 10, 'int', 5, 100, 'members', 'analytics'),
        row('help.min_votes_for_rate', null, 'int', 1, 1000, 'votes', 'support'),
        row(
          'stats.refresh_minutes',
          {
            mv_moderation_sla: 5,
            mv_admin_daily_kpis: 15,
            mv_admin_daily_kpis_by_country: 15,
            mv_revenue_daily: 15,
            mv_city_weekly_joins: 60,
            mv_active_users_daily: 60,
          },
          'json',
          null,
          null,
          null,
          'analytics',
        ),
        row('waitlist.invite_valid_days', null, 'int', 1, 90, 'days', 'cms'),
      ]);
    });
  },
);
