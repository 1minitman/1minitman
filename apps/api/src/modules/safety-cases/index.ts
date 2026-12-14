import type { QueueRegistry } from '../review-queue';
import { QUEUE_PERMISSION, SAFETY_CASE_KINDS } from './domain/cases';

// MOD-09-API-06 (P-0487, TRX-279): A14 cases on the shared review queue (R29). MOD-09-API-06b
// (P-0490) adds watch, age check and QA beside these, through `http/routes.ts` and its own files.

/** A14's queues in the shared registry: one per case kind, worked under `cases.claim`. */
export const registerSafetyQueues = (registry: QueueRegistry): void => {
  for (const kind of SAFETY_CASE_KINDS) {
    registry.register({ key: kind, caseKinds: [kind], permission: QUEUE_PERMISSION });
  }
};

export type {
  CaseActor,
  CaseDecidedHook,
  CaseDecideAnswer,
  CaseView,
  RestrictionPort,
  SafetyCaseEvents,
  SafetyCases,
  SanctionRequest,
  SanctionResult,
} from './application/ports';
export {
  caseVisible,
  isSafetyCaseKind,
  QUEUE_PERMISSION,
  routeDecision,
  SAFETY_CASE_KINDS,
  type SafetyCaseKind,
} from './domain/cases';
export { CASES_ASSIGN, CASES_CLAIM, CASES_READ, type CaseRoutesDeps } from './http/case-routes';
export { mountSafetyCaseRoutes, type SafetyCaseRoutesDeps } from './http/routes';
export { caseInScope, caseRow } from './infrastructure/case-store';
export { unavailableRestrictions } from './infrastructure/restrictions';
export type {
  AgeCheckDecideAnswer,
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
