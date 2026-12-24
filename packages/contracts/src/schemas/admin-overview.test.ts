import { describe, expect, test } from 'bun:test';
import { AdminOverviewQuerySchema, AdminOverviewTileSchema } from './admin-overview';

// The A33 overview's query and tile (P-0970): rule 15's range, the interval, and a tile naming a
// registered metric only (rule 17).
describe('the overview contract', () => {
  test('a range of real days, at most 90, the interval day by default', () => {
    expect(AdminOverviewQuerySchema.parse({ from: '2026-12-01', to: '2026-12-07' })).toEqual({
      from: '2026-12-01',
      to: '2026-12-07',
      interval: 'day',
    });
    const refused = (q: Record<string, string>) => !AdminOverviewQuerySchema.safeParse(q).success;
    expect(refused({ from: '2026-12-07', to: '2026-12-01' })).toBe(true);
    expect(refused({ from: '2026-01-01', to: '2026-12-01' })).toBe(true);
    expect(refused({ from: '2026-12-01', to: '2026-12-07', interval: 'month' })).toBe(true);
    expect(refused({ from: '2026-12-01', to: '2026-12-07', country: 'NG', interval: 'week' })).toBe(
      false,
    );
  });

  test('a tile names a registered metric', () => {
    const tile = {
      definition_id: 'signup',
      value: 12,
      suppressed: false,
      overdue: null,
      comparison: null,
      series: null,
      as_of: null,
      link: '/analytics',
      all_markets_only: false,
    };
    expect(AdminOverviewTileSchema.safeParse({ ...tile, id: 'signup' }).success).toBe(true);
    expect(AdminOverviewTileSchema.safeParse({ ...tile, id: 'crash_free_rate' }).success).toBe(
      false,
    );
  });
});
