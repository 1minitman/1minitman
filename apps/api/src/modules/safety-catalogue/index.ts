import type { Database } from '@1minitman/db';
import { createSafetyCatalogue, type SafetyCatalogue } from './application/catalogue';
import { postgresMacroStore, postgresReasonStore } from './infrastructure/catalogue-store';

// MOD-09-API-09c (P-0501, TRX-290): A17 sanction reason codes (by approval) and A14 safety macros
// (audited), on #471's contracts.

export const createSafetyCatalogueModule = ({
  database,
}: {
  database: Database;
}): SafetyCatalogue =>
  createSafetyCatalogue({
    reasons: postgresReasonStore(database),
    macros: postgresMacroStore(database),
  });

export {
  createSafetyCatalogue,
  type RequestApproval,
  type SafetyCatalogue,
} from './application/catalogue';
export type {
  MacroStore,
  MacroView,
  ReasonChange,
  ReasonStore,
  ReasonView,
} from './application/ports';
export {
  isBundledKey,
  MACRO_CREATE,
  MACRO_DELETE,
  MACRO_UPDATE,
  MACROS_MANAGE,
  permanentProblem,
  REASON_CREATE,
  REASON_ETAG_FIELDS,
  REASON_UPDATE,
  reasonEtag,
  SANCTIONS_MANAGE,
} from './domain/catalogue';
export { mountCatalogueRoutes, type CatalogueRoutesDeps } from './http/catalogue-routes';
export {
  postgresMacroStore,
  postgresReasonStore,
  reasonCreateExecutor,
  reasonUpdateExecutor,
  registerReasonExecutors,
} from './infrastructure/catalogue-store';
