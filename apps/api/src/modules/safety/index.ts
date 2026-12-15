// MOD-09 trust and safety (plan §4.4). Each task adds its own block of exports.

// MOD-09-API-02 (P-0482): the abuse-rule evaluator, hit and failure recording, the trust-signal
// writer. The evaluator's port was first built in MOD-03-API-03 (ruling R9); member-identity
// re-exports these names so its callers are unchanged.
export {
  createAbuseRuleEvaluator,
  EVALUATE_TIME_BUDGET_MS,
  RULE_TIME_BUDGET_MS,
  type AbuseCheck,
  type AbuseFailureRecorder,
  type AbuseHitRecorder,
  type AbuseRuleEvaluator,
  type AbuseRuleSource,
  type AbuseVerdict,
  type EvaluateOptions,
  type RestrictionPort,
  type VelocityCounter,
} from './application/abuse-rules';
export {
  blocksInline,
  compileRule,
  compileRuleChecked,
  isAllowedAction,
  isTextRule,
  matchRules,
  MAX_CHECKED_TEXT,
  parseVelocityThreshold,
  type AbuseRule,
  type AbuseRuleAction,
  type AbuseRuleFailureReason,
  type AbuseRuleKind,
  type AbuseRuleMatch,
  type AbuseSurface,
  type CompiledRule,
  type VelocityThreshold,
} from './domain/abuse-rules';
export {
  loggedRestrictions,
  postgresAbuseFailureRecorder,
  postgresAbuseHitRecorder,
  postgresAbuseRuleEvaluator,
  postgresAbuseRuleSource,
  rateLimiterVelocityCounter,
  velocityKeys,
} from './infrastructure/abuse-store';
// MOD-09-API-02b (P-0489): the client rule pack.
export {
  buildRulePack,
  packEtag,
  packVersion,
  type PackSourceRule,
  type RulePack,
} from './domain/rule-pack';
export { postgresRulePackSource, type RulePackSource } from './infrastructure/rule-pack-store';
export { mountRulePackRoutes, type RulePackRoutesDeps } from './http/rule-pack-routes';
// MOD-09-API-04 (P-0486): reports, H3 (rules 1–8).
export { createReports, type Reports, type ReportsDeps } from './application/reports';
export type { ReportStore, ReportTx } from './application/report-ports';
export { postgresReportStore } from './infrastructure/report-store';
export { mountReportRoutes, type ReportRoutesDeps } from './http/report-routes';
export {
  recordTrustSignal,
  TRUST_SIGNAL_KINDS,
  TrustSignalWeightMissing,
  type TrustSignalInput,
  type TrustSignalKind,
} from '@1minitman/db';
