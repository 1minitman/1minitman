import { describe, expect, test } from 'bun:test';
import { AdminPricesQuerySchema, AdminRevenueExportSchema } from './admin-billing';

// The A19/A23 export range (P-0529; TRX-311) and A21's price history switch, checked directly:
// at most 366 days, `from` not after `to`; `history` read from its query-string value.
describe('admin billing schemas', () => {
  const reason = 'month-end revenue for the finance review';

  test('an export range is from ≤ to and at most 366 days', () => {
    const ok = (from: string, to: string) =>
      AdminRevenueExportSchema.safeParse({ from, to, format: 'csv', reason }).success;
    expect(ok('2026-01-01', '2026-12-31')).toBe(true);
    expect(ok('2026-12-31', '2026-12-01')).toBe(false);
    expect(ok('2025-01-01', '2026-12-31')).toBe(false);
  });

  test('price history is a query-string boolean, false by default', () => {
    expect(AdminPricesQuerySchema.parse({}).history).toBe(false);
    expect(AdminPricesQuerySchema.parse({ history: 'true' }).history).toBe(true);
  });
});
