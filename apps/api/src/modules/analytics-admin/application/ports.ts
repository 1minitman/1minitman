import type {
  AdminAnalyticsFunnel,
  AdminAnalyticsFunnelQuery,
  AdminAnalyticsMarkets,
  AdminAnalyticsMarketsQuery,
  AdminAnalyticsMatching,
  AdminAnalyticsRangeQuery,
  AdminAnalyticsRetention,
  AdminAnalyticsRetentionQuery,
  AdminAnalyticsSafety,
} from '@1minitman/contracts';
import type { Scope } from '../../admin-access';

// MOD-18-API-04b (P-0607): the A34 tabs as the routes see them. Each read takes the admin's scopes
// for `analytics.read` and answers in the contract's shape; the counts arrive as cells from
// `packages/db` (P-0606), so nothing here can unwrap a suppressed value.

export interface AdminAnalytics {
  funnel(scopes: Scope[], query: AdminAnalyticsFunnelQuery): Promise<AdminAnalyticsFunnel>;
  retention(scopes: Scope[], query: AdminAnalyticsRetentionQuery): Promise<AdminAnalyticsRetention>;
  matching(scopes: Scope[], query: AdminAnalyticsRangeQuery): Promise<AdminAnalyticsMatching>;
  safety(scopes: Scope[], query: AdminAnalyticsRangeQuery): Promise<AdminAnalyticsSafety>;
  markets(scopes: Scope[], query: AdminAnalyticsMarketsQuery): Promise<AdminAnalyticsMarkets>;
}
