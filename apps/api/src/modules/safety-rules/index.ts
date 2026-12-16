import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import { postgresAbuseRuleSource } from '../safety';
import { createSafetyRules, type SafetyRules } from './application/rules';
import { postgresRuleStore } from './infrastructure/rule-store';

// MOD-09-API-09 (P-0498, TRX-287): A17 abuse rules: the list, hits, the dry-run test panel, and
// changes under approval. The evaluator and the pattern check are MOD-09-API-02's.

export const createSafetyRulesModule = ({
  database,
  logger,
}: {
  database: Database;
  logger: Logger;
}): SafetyRules =>
  createSafetyRules({
    store: postgresRuleStore(database),
    source: postgresAbuseRuleSource(database),
    logger,
  });

export {
  createSafetyRules,
  type RequestApproval,
  type SafetyRules,
  type SafetyRulesDeps,
  type TestCounts,
} from './application/rules';
export type { RuleStore, RuleView } from './application/ports';
export {
  outcomeOf,
  patternProblem,
  RULE_CREATE,
  RULE_DISABLE,
  RULE_UPDATE,
  RULES_MANAGE,
} from './domain/rules';
export { ABUSE_RULE_TEST_POLICY, mountRuleRoutes, type RuleRoutesDeps } from './http/rule-routes';
export {
  postgresRuleStore,
  registerRuleExecutors,
  ruleCreateExecutor,
  ruleDisableExecutor,
  ruleUpdateExecutor,
} from './infrastructure/rule-store';
