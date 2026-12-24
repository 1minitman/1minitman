import type { AnalyticsReportTab } from '@1minitman/contracts';

// Who may read an A34 tab, as its console read route guards it (P-0965; coordinator, 24 Dec 2026):
// the permission, and whether the route matches the admin's scopes itself (`scoped`). An unscoped
// route counts the permission in global scope only (the admin pipeline's rule), so its data is for
// a global grant alone: Revenue embeds A23's daily totals, read by `GET /reports/revenue` unscoped.
// An export (P-0965) and a scheduled run's creator and recipients (P-0956) pass the same check.

export interface TabAccess {
  permission: string;
  scoped: boolean;
}

export const TAB_ACCESS: Record<AnalyticsReportTab, TabAccess> = {
  funnel: { permission: 'analytics.read', scoped: true },
  retention: { permission: 'analytics.read', scoped: true },
  matching_health: { permission: 'analytics.read', scoped: true },
  safety: { permission: 'analytics.read', scoped: true },
  markets: { permission: 'analytics.read', scoped: true },
  revenue: { permission: 'analytics.read', scoped: false },
};

/** A grant's scope, as `adminScopes` gives it. */
export interface GrantScope {
  kind: string;
  value: string | null;
}

/**
 * Whether scopes held for a tab's permission allow its data: any grant for a scoped tab (the read
 * filters by them), a global one for an unscoped tab.
 */
export const tabAllows = (tab: AnalyticsReportTab, scopes: readonly GrantScope[]): boolean =>
  TAB_ACCESS[tab].scoped ? scopes.length > 0 : scopes.some((s) => s.kind === 'global');
