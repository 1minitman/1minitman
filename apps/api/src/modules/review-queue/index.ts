// The shared review queue (MOD-04-API-05, TRX-206; rulings R16 and R29). A12 (MOD-06) and A14
// (MOD-09) register their queues in the registry and use these claim rules; the stale-claim
// release is the worker's `cases.release_stale` (`releaseStaleClaims` in @1minitman/db).

export {
  createQueueRegistry,
  QueueRegistryError,
  type QueueDefinition,
  type QueueRegistry,
} from './domain/registry';
export { reviewCaseInScope, reviewStreamVisible, type ReviewCaseScopeTarget } from './domain/scope';
export {
  CASE_QUEUE_ORDER,
  caseQueueOrderOf,
  caseQueueSort,
  casesFor,
  claimCases,
  decideCases,
  escalateCases,
  moderationCaseReassigner,
  openCasesFor,
  releaseCases,
  scopeCondition,
  type CaseRow,
} from './infrastructure/case-claims';
