import { describe, expect, test } from 'bun:test';
import { ANALYTICS_REPORT_QUERY_SCHEMAS, ANALYTICS_REPORT_TABS } from './admin-analytics-reports';

// MOD-18 rule 11 (P-0955): each tab's saved filters are that tab's own and nothing else, so a
// report cannot carry a member id. Every tab is checked, so none can lose its strictness unseen.
describe('rule 11: every tab refuses a field it does not take (P-0955)', () => {
  const range = { from: '2026-12-01', to: '2026-12-07' };

  test('the six tabs are covered', () => {
    expect(Object.keys(ANALYTICS_REPORT_QUERY_SCHEMAS).sort()).toEqual(
      [...ANALYTICS_REPORT_TABS].sort(),
    );
  });

  for (const tab of ANALYTICS_REPORT_TABS) {
    test(`${tab}: its own filters pass; a member id or any other field is refused`, () => {
      const schema = ANALYTICS_REPORT_QUERY_SCHEMAS[tab];
      expect(schema.safeParse(range).success).toBe(true);
      for (const extra of [
        { user_id: '0193a0b4-0000-7000-8000-000000000001' },
        { member_id: 'x' },
        { anything: 1 },
      ]) {
        const parsed = schema.safeParse({ ...range, ...extra });
        expect(parsed.success).toBe(false);
      }
    });
  }
});
