import type {
  AdminAbuseRuleCreateSchema,
  AdminAbuseRuleDraftTestSchema,
  AdminAbuseRuleHitsQuerySchema,
  AdminAbuseRuleHitsSchema,
  AdminAbuseRuleListQuerySchema,
  AdminAbuseRulePageSchema,
  AdminAbuseRulePatchSchema,
  AdminAbuseRuleSchema,
  AdminAbuseRuleTestResultSchema,
  AdminAbuseRuleTestSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { AuditContext } from '../../admin-access';

// The ports of A17 abuse rules (MOD-09-API-09, P-0498; TRX-287).

export type RuleView = z.input<typeof AdminAbuseRuleSchema>;
export type RulePage = z.input<typeof AdminAbuseRulePageSchema>;
export type RuleListQuery = z.output<typeof AdminAbuseRuleListQuerySchema>;
export type RuleHitsQuery = z.output<typeof AdminAbuseRuleHitsQuerySchema>;
export type RuleHitsPage = z.input<typeof AdminAbuseRuleHitsSchema>;
export type RuleCreateInput = z.output<typeof AdminAbuseRuleCreateSchema>;
export type RulePatchInput = z.output<typeof AdminAbuseRulePatchSchema>;
export type RuleTestInput = z.output<typeof AdminAbuseRuleTestSchema>;
/** GAP-MOD09-90 (P-1205): a rule not yet saved, on a sample. */
export type RuleDraftTestInput = z.output<typeof AdminAbuseRuleDraftTestSchema>;
export type RuleTestResult = z.input<typeof AdminAbuseRuleTestResultSchema>;

/** A17's reads (infrastructure/rule-store.ts). Changes go through the approval executors. */
export interface RuleStore {
  list(query: RuleListQuery): Promise<RulePage>;
  one(id: string): Promise<RuleView>;
  hits(id: string, query: RuleHitsQuery): Promise<RuleHitsPage>;
  /**
   * One `abuse_rule.test` audit row per run: counts only, never the sample (rule 31). A draft not
   * yet saved has no rule, so its row has no target (P-1205).
   */
  recordTest(
    context: AuditContext,
    ruleId: string | null,
    counts: { sample_length: number; matched_rules: number },
  ): Promise<void>;
}
