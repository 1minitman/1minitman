import { describe, expect, test } from 'bun:test';
import { ANALYTICS_REPORT_TABS } from '@1minitman/contracts';
import {
  ADMIN_PERMISSION_EXTENSION,
  adminAnalyticsFunnelRoute,
  adminAnalyticsMarketsRoute,
  adminAnalyticsMatchingRoute,
  adminAnalyticsRetentionRoute,
  adminAnalyticsSafetyRoute,
  adminRevenueReportRoute,
} from '@1minitman/contracts/routes';
import { TAB_ACCESS, tabAllows } from './tab-access';

// P-0965 (coordinator, 24 Dec 2026): an export, and a scheduled run's creator and recipients
// (P-0956), pass the same check as the tab's console read route.
describe('TAB_ACCESS: each tab as its console read route guards it', () => {
  const ROUTE = {
    funnel: adminAnalyticsFunnelRoute,
    retention: adminAnalyticsRetentionRoute,
    matching_health: adminAnalyticsMatchingRoute,
    safety: adminAnalyticsSafetyRoute,
    markets: adminAnalyticsMarketsRoute,
    revenue: adminRevenueReportRoute,
  } as const;

  test('every tab is covered, and names the permission its route declares', () => {
    expect(Object.keys(TAB_ACCESS).sort()).toEqual([...ANALYTICS_REPORT_TABS].sort());
    for (const tab of ANALYTICS_REPORT_TABS) {
      const declared = (ROUTE[tab] as unknown as Record<string, string>)[
        ADMIN_PERMISSION_EXTENSION
      ];
      expect({ tab, permission: TAB_ACCESS[tab].permission }).toEqual({
        tab,
        permission: String(declared),
      });
    }
  });

  const country = [{ kind: 'country', value: 'NG' }];
  const global = [{ kind: 'global', value: null }];
  for (const tab of ANALYTICS_REPORT_TABS) {
    test(`${tab}: a global grant reads it; a country grant ${TAB_ACCESS[tab].scoped ? 'reads its own members' : 'does not (global only)'}; no grant never`, () => {
      expect(tabAllows(tab, global)).toBe(true);
      expect(tabAllows(tab, country)).toBe(TAB_ACCESS[tab].scoped);
      expect(tabAllows(tab, [])).toBe(false);
    });
  }
});
