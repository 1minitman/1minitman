import { describe, expect, test } from 'bun:test';
import { billingPeriodEnd } from '../jobs/billing-jobs';
import { jobs } from '../jobs/index';
import { endedKindOf, periodEndNoticeKey } from './period-end';

// P-1285 (TRX-1059; GAP-MOD10-52): the pure parts of `billing.period_end`. The database cases are
// in period-end.integration.test.ts.

describe('billing.period_end', () => {
  test('what ended: a downgrade when a lower plan was scheduled, otherwise a cancel', () => {
    expect(endedKindOf(null)).toBe('cancel');
    expect(endedKindOf('premium')).toBe('downgrade');
    expect(endedKindOf('free')).toBe('downgrade');
  });

  test('N17 once per subscription and period end', () => {
    const id = '0d6c1a52-9c39-4f51-9a52-0f8ee2b4d6a1';
    const end = new Date('2027-01-14T10:00:00.000Z');
    expect(periodEndNoticeKey(id, end)).toBe(`n17:${id}:2027-01-14T10:00:00.000Z`);
    // A later period of the same subscription is another notice.
    expect(periodEndNoticeKey(id, new Date('2027-02-14T10:00:00.000Z'))).not.toBe(
      periodEndNoticeKey(id, end),
    );
  });

  test('the job is registered under its catalogue name (migration 0350)', () => {
    expect(billingPeriodEnd.name).toBe('billing.period_end');
    expect(jobs.filter((job) => job.name === 'billing.period_end')).toHaveLength(1);
  });
});
