import { describe, expect, test } from 'bun:test';
import { prorate } from './proration';

// TRX-079 (GAP-MOD10-10): seconds, rounded half up to the cent; the plan's example is the fixture.

const DAY = 86_400_000;
const start = new Date('2026-12-01T00:00:00Z');
const end = new Date(start.getTime() + 30 * DAY);

describe('prorate', () => {
  test('the fixture: Premium $2.50 with 20 of 30 days unused, to Gold $9.75: $9.75 − $1.67 = $8.08', () => {
    expect(
      prorate({
        currentPriceUsdCents: 250,
        newPriceUsdCents: 975,
        periodStart: start,
        periodEnd: end,
        at: new Date(start.getTime() + 10 * DAY),
      }),
    ).toEqual({ creditUsdCents: 167, dueUsdCents: 808 });
  });

  test('half a cent rounds up; just under half rounds down', () => {
    // 1¢ over a 2-second period with 1 second unused: 0.5¢ → 1¢.
    const two = new Date(start.getTime() + 2000);
    const at = new Date(start.getTime() + 1000);
    expect(
      prorate({
        currentPriceUsdCents: 1,
        newPriceUsdCents: 10,
        periodStart: start,
        periodEnd: two,
        at,
      }),
    ).toEqual({ creditUsdCents: 1, dueUsdCents: 9 });
    // 1¢ over 3 seconds with 1 second unused: 0.33¢ → 0¢.
    const three = new Date(start.getTime() + 3000);
    expect(
      prorate({
        currentPriceUsdCents: 1,
        newPriceUsdCents: 10,
        periodStart: start,
        periodEnd: three,
        at: new Date(start.getTime() + 2000),
      }),
    ).toEqual({ creditUsdCents: 0, dueUsdCents: 10 });
  });

  test('outside the period: all unused before it starts, none after it ends; never above the new price', () => {
    const base = {
      currentPriceUsdCents: 250,
      newPriceUsdCents: 975,
      periodStart: start,
      periodEnd: end,
    };
    expect(prorate({ ...base, at: new Date(start.getTime() - DAY) })).toEqual({
      creditUsdCents: 250,
      dueUsdCents: 725,
    });
    expect(prorate({ ...base, at: new Date(end.getTime() + DAY) })).toEqual({
      creditUsdCents: 0,
      dueUsdCents: 975,
    });
    expect(prorate({ ...base, newPriceUsdCents: 100, at: start })).toEqual({
      creditUsdCents: 100,
      dueUsdCents: 0,
    });
    expect(prorate({ ...base, periodEnd: start, at: start })).toEqual({
      creditUsdCents: 0,
      dueUsdCents: 975,
    });
  });
});
