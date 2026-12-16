// MOD-16 legal documents (MOD-16-API-01; TRX-360): A30 authoring, diff, publish through the
// approval engine, and acceptance counts. The member read is MOD-03's, extended in
// member-identity.
export { mountLegalAdminRoutes, type LegalAdminDeps } from './http/legal-admin-routes';
export { createLegalRepository } from './infrastructure/legal-repository';
export {
  LEGAL_PUBLISH_ACTION,
  legalPublishExecutor,
  registerLegalExecutors,
} from './infrastructure/legal-publish-executor';
export type { LegalRepository } from './application/ports';
