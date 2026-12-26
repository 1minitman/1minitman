import type { Database } from '@1minitman/db';
import {
  clampDownloadSeconds,
  DEFAULT_DOWNLOAD_URL_SECONDS,
  type ObjectStorage,
} from '../../platform/storage/port';
import type { RemoteConfigReader } from '../platform-config';
import type { QueueRegistry } from '../review-queue';
import { createSafetyAppeals, type SafetyAppeals } from './application/appeals';
import type { CreditPort, LiftPort } from './application/ports';
import { APPEAL_QUEUE, APPEALS_PERMISSION } from './domain/appeals';
import { postgresAppealStore } from './infrastructure/appeal-store';
import { pendingCredits, unavailableLift } from './infrastructure/placeholders';

// MOD-09-API-08 (P-0494, TRX-284): A16 appeals on the shared review queue (R29). Lifting a
// sanction and crediting paid days are MOD-05's and MOD-10's commands, behind ports.

/** A16's queue in the shared registry: the `appeal` case kind, worked under `appeals.decide`. */
export const registerAppealQueue = (registry: QueueRegistry): void => {
  registry.register({
    key: APPEAL_QUEUE,
    caseKinds: [APPEAL_QUEUE],
    permission: APPEALS_PERMISSION,
  });
};

export const createSafetyAppealsModule = ({
  database,
  config,
  registry,
  storage,
  evidenceStorage,
  lift = unavailableLift,
  credits = pendingCredits,
  historyItems,
}: {
  database: Database;
  config: Pick<RemoteConfigReader, 'getOr'>;
  registry: QueueRegistry;
  storage?: Pick<ObjectStorage, 'presignDownload'>;
  /** P-1055 (TRX-831): signs appeal evidence; `storage` does without it. */
  evidenceStorage?: Pick<ObjectStorage, 'presignDownload'>;
  /** MOD-05's lift and unban once merged; the 503 placeholder until then (GAP-MOD09-56). */
  lift?: LiftPort;
  /** MOD-10's credit command once built; until then owed days answer 503 (GAP-MOD09-57). */
  credits?: CreditPort;
  /** `cases.history_items` (P-1007), as the A14 case detail. */
  historyItems?: () => number;
}): SafetyAppeals => {
  registerAppealQueue(registry);
  return createSafetyAppeals({
    store: postgresAppealStore({
      database,
      lift,
      credits,
      ...(storage ? { storage } : {}),
      ...(evidenceStorage ? { evidenceStorage } : {}),
      ...(historyItems ? { historyItems } : {}),
      // P-0995: an evidence link lives `storage.download_url_seconds` (migration 0281).
      linkSeconds: async () =>
        clampDownloadSeconds(
          await config.getOr('storage.download_url_seconds', DEFAULT_DOWNLOAD_URL_SECONDS),
        ),
    }),
    config: {
      slaHours: () => config.getOr('appeals.sla_hours', 48),
      claimTimeoutMinutes: () => config.getOr('cases.claim_timeout_minutes', 30),
      viewerIdleMinutes: () => config.getOr('evidence.viewer_idle_minutes', 10),
    },
  });
};

export { createSafetyAppeals, type SafetyAppeals } from './application/appeals';
export type {
  AppealActor,
  AppealDecided,
  AppealStore,
  CreditPort,
  CreditWindow,
  LiftPort,
  LiftRequest,
  LiftResult,
} from './application/ports';
export { APPEAL_QUEUE, APPEALS_PERMISSION, appealVisible } from './domain/appeals';
export { mountAppealRoutes, type AppealRoutesDeps } from './http/appeal-routes';
export {
  appealQueueCounts,
  appealScopeSql,
  postgresAppealStore,
} from './infrastructure/appeal-store';
export { pendingCredits, unavailableLift } from './infrastructure/placeholders';
export { mod05Lift, type AppealLiftDeps } from './infrastructure/lift';
export { appealApprovalLink } from './infrastructure/approval-link';
