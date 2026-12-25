import { describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  cellRules,
  cellRulesAt,
  funnelWindowsDays,
  mauWindowDays,
  MAU_WINDOW_DAYS,
  SMALL_CELL,
} from './analytics-cells';
import { monthlyActiveCount } from './analytics-overview';
import { monthlyActiveMembers } from './analytics-reads';
import { createDatabase } from './client';
import { databaseReady } from './test-env';
import { type Tx, withAdminTx } from './transactions';

// P-1001 (TRX-777; GAP-MOD18-05): `analytics.min_cell_size`, `analytics.mau_window_days` and
// `analytics.funnel_windows_days` take effect in the reads that use them, and a value out of the
// key's rules falls back to the coded default. Each case sets the key inside a transaction that is
// rolled back, so the database keeps its seeded values.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

class Rollback extends Error {}

/** Runs `fn` with `key` set to `value` (JSON text), then rolls everything back. */
const withKey = async (key: string, value: string, fn: (tx: Tx) => Promise<void>) => {
  const owner = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
  try {
    await withAdminTx(owner, async (tx) => {
      await tx.execute(
        sql`UPDATE remote_config SET value = ${value}::text::jsonb WHERE key = ${key}`,
      );
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  } finally {
    await owner.close();
  }
};

describe('small-cell rules at a threshold (P-1001)', () => {
  test('a count under the threshold is suppressed, at it shown; rates follow the same rule', () => {
    const at20 = cellRulesAt(20);
    expect(at20.memberCell(15)).toEqual({ value: null, suppressed: true });
    expect(at20.memberCell(20)).toEqual({ value: 20, suppressed: false });
    expect(at20.memberCell(0)).toEqual({ value: 0, suppressed: false });
    expect(at20.isSmall(19)).toBe(true);
    expect(
      at20.rateCell({ numerator: 5, denominator: 15, denominatorMembers: 15 }).suppressed,
    ).toBe(true);
    expect(cellRulesAt(SMALL_CELL).memberCell(15)).toEqual({ value: 15, suppressed: false });
  });
});

describe.skipIf(!ready)('the analytics keys take effect (P-1001)', () => {
  test('analytics.min_cell_size: 20 suppresses 15; under 5 or not a whole number falls back to 10', async () => {
    await withKey('analytics.min_cell_size', '20', async (tx) => {
      const rules = await cellRules(tx);
      expect(rules.minCell).toBe(20);
      expect(rules.memberCell(15).suppressed).toBe(true);
    });
    for (const bad of ['3', '12.5', '"x"', 'null']) {
      await withKey('analytics.min_cell_size', bad, async (tx) => {
        expect((await cellRules(tx)).minCell).toBe(SMALL_CELL);
      });
    }
    await withKey('analytics.min_cell_size', '10', async (tx) => {
      expect((await cellRules(tx)).memberCell(15)).toEqual({ value: 15, suppressed: false });
    });
  });

  test('analytics.mau_window_days: 7 counts only the last week; out of 1..90 falls back to 30', async () => {
    const day = '2031-03-31';
    const country = 'TV';
    await withKey('analytics.mau_window_days', '7', async (tx) => {
      expect(await mauWindowDays(tx)).toBe(7);
      // One member active 3 days before `day`, another 20 days before: a 7-day window counts one.
      for (const back of [3, 20]) {
        await tx.execute(sql`
          INSERT INTO analytics_events (occurred_at, user_id, event_name, country)
          VALUES ((${day}::date - ${back}::int)::timestamp AT TIME ZONE 'UTC' + interval '1 hour',
                  ${crypto.randomUUID()}::uuid, 'app.open', ${country})`);
      }
      expect(await monthlyActiveCount(tx, day, [country])).toBe(1);
      expect((await monthlyActiveMembers(tx, day, country)).suppressed).toBe(true);
      await tx.execute(
        sql`UPDATE remote_config SET value = '30'::jsonb WHERE key = 'analytics.mau_window_days'`,
      );
      expect(await monthlyActiveCount(tx, day, [country])).toBe(2);
    });
    for (const bad of ['0', '91', '"30"', 'null']) {
      await withKey('analytics.mau_window_days', bad, async (tx) => {
        expect(await mauWindowDays(tx)).toBe(MAU_WINDOW_DAYS);
      });
    }
  });

  test('analytics.funnel_windows_days narrows 7, 30 and 90 and never widens them', async () => {
    await withKey('analytics.funnel_windows_days', '[30]', async (tx) => {
      expect(await funnelWindowsDays(tx)).toEqual([30]);
    });
    await withKey('analytics.funnel_windows_days', '[7, 14, 90]', async (tx) => {
      expect(await funnelWindowsDays(tx)).toEqual([7, 90]);
    });
    for (const bad of ['[]', '[14]', '{}', 'null']) {
      await withKey('analytics.funnel_windows_days', bad, async (tx) => {
        expect(await funnelWindowsDays(tx)).toEqual([7, 30, 90]);
      });
    }
  });
});
