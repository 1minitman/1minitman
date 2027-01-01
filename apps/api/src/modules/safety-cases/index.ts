import { ADMIN_CASE_CLAIMED, ADMIN_CASE_UPDATED, ADMIN_QUEUE_COUNTS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { AdminStreamHub } from '../../platform/realtime/sse-hub';
import type { Scope } from '../admin-access';
import type { RemoteConfigReader } from '../platform-config';
import type { QueueRegistry } from '../review-queue';
import { createSafetyCases } from './application/cases';
import type {
  CaseDecidedHook,
  RestrictionPort,
  SafetyCaseEvents,
  SafetyCases,
} from './application/ports';
import { QUEUE_PERMISSION, SAFETY_CASE_KINDS } from './domain/cases';
import { CASES_READ } from './http/case-routes';
import { postgresCaseStore } from './infrastructure/case-store';
import { unavailableRestrictions } from './infrastructure/restrictions';

// MOD-09-API-06 (P-0487, TRX-279): A14 cases on the shared review queue (R29). MOD-09-API-06b
// (P-0490) adds watch, age check and QA beside these, through `http/routes.ts` and its own files,
// and its watchers' notices through `onDecided`.

/** A14's queues in the shared registry: one per case kind, worked under `cases.claim`. */
export const registerSafetyQueues = (registry: QueueRegistry): void => {
  for (const kind of SAFETY_CASE_KINDS) {
    registry.register({ key: kind, caseKinds: [kind], permission: QUEUE_PERMISSION });
  }
};

/**
 * The admin hub's `case.claimed`, `case.updated` and `queue.counts`, to `cases.read`. Each is
 * scoped by its case as rule 15 reads it (P-1236, TRX-1010): the queue, the country and who has it
 * claimed, so a reviewer receives what their reads show. `queue.counts` names no case or claimant.
 */
export const safetyCaseEvents = (hub: Pick<AdminStreamHub, 'publishToAll'>): SafetyCaseEvents => {
  const scope = (queue: string, country: string | null, owner: string | null = null) => ({
    rule: 'cases' as const,
    queue,
    ...(country ? { country } : {}),
    ...(owner ? { owner } : {}),
  });
  return {
    caseClaimed: async ({ queue, caseIds, claimedBy, country }) => {
      await hub.publishToAll({
        type: ADMIN_CASE_CLAIMED,
        data: { queue, case_ids: caseIds, media_id: null, claimed_by: claimedBy },
        permission: CASES_READ,
        scope: scope(queue, country, claimedBy),
      });
    },
    caseUpdated: async ({ queue, caseIds, status, country, claimedBy }) => {
      await hub.publishToAll({
        type: ADMIN_CASE_UPDATED,
        data: { queue, case_ids: caseIds, status },
        permission: CASES_READ,
        scope: scope(queue, country, claimedBy),
      });
    },
    queueCounts: async ({ queue, country }) => {
      await hub.publishToAll({
        type: ADMIN_QUEUE_COUNTS,
        data: { queue },
        permission: CASES_READ,
        scope: scope(queue, country),
      });
    },
  };
};

export const createSafetyCasesModule = ({
  database,
  config,
  scopesOf,
  registry,
  adminStream,
  restrictions = unavailableRestrictions,
  onDecided,
  logger,
  historyItems,
}: {
  database: Database;
  config: Pick<RemoteConfigReader, 'getOr'>;
  /** The scopes an admin holds for a permission (`adminScopes`). */
  scopesOf: (adminId: string, permission: string) => Promise<Scope[]>;
  registry: QueueRegistry;
  adminStream?: Pick<AdminStreamHub, 'publishToAll'>;
  /** MOD-05's commands once merged; the 503 placeholder until then (GAP-MOD09-40). */
  restrictions?: RestrictionPort;
  onDecided?: CaseDecidedHook;
  logger: Logger;
  /** `cases.history_items` (P-1007). */
  historyItems?: () => number;
}): SafetyCases => {
  registerSafetyQueues(registry);
  return createSafetyCases({
    store: postgresCaseStore({
      database,
      restrictions,
      scopesOf,
      ...(onDecided ? { onDecided } : {}),
      ...(historyItems ? { historyItems } : {}),
    }),
    claimTimeoutMinutes: () => config.getOr('cases.claim_timeout_minutes', 30),
    ...(adminStream ? { events: safetyCaseEvents(adminStream) } : {}),
    warn: (message, fields) => logger.warn(message, fields),
  });
};

export { createSafetyCases, type SafetyCasesDeps } from './application/cases';
export type {
  CaseActor,
  CaseDecidedHook,
  CaseDecideAnswer,
  CaseEffects,
  CaseStore,
  CaseView,
  RestrictionPort,
  SafetyCaseEvents,
  SafetyCases,
  SanctionRequest,
  SanctionResult,
} from './application/ports';
export {
  caseStreamVisible,
  caseVisible,
  isSafetyCaseKind,
  QUEUE_PERMISSION,
  caseReasonDecisions,
  MINOR_REASON_CATEGORY,
  routeDecision,
  SAFETY_CASE_KINDS,
  type SafetyCaseKind,
} from './domain/cases';
export { CASES_ASSIGN, CASES_CLAIM, CASES_READ, type CaseRoutesDeps } from './http/case-routes';
export { mountSafetyCaseRoutes, type SafetyCaseRoutesDeps } from './http/routes';
export {
  CASE_HISTORY_SETTINGS,
  caseInScope,
  caseQueueCounts,
  caseRow,
  caseScopeSql,
  postgresCaseStore,
  queueReportReviewedNotice,
} from './infrastructure/case-store';
export {
  mod05Restrictions,
  sanctionDurationsOn,
  unavailableRestrictions,
  type CaseRestrictionDeps,
} from './infrastructure/restrictions';
export { supportTicketCases } from './infrastructure/support-escalation';
export { caseApprovalLink } from './infrastructure/approval-link';
export type {
  AgeCheckDecideAnswer,
  AgeCheckDocumentView,
  AgeCheckRequestInput,
  AgeCheckView,
  CaseExtras,
  QaInput,
} from './application/case-extras';
export {
  createCaseExtras,
  listWatchers,
  watchersOnDecide,
} from './infrastructure/case-extras-store';
