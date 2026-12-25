// Investor document grants (MOD-15-API-06 grants, P-0871; TRX-646): the admin's grants of an
// on-request investor document and the recipient's open by the W09 link.
export {
  mountInvestorDocumentOpenRoute,
  mountInvestorGrantsAdminRoutes,
  OPEN_FORM,
  type GrantsAdminDeps,
  type OpenRouteDeps,
} from './http/grants-routes';
export {
  DOCUMENT_URL_SECONDS,
  grantsOpen,
  postgresGrantsStore,
  postgresOpenStore,
  type GrantsStore,
  type OpenStore,
} from './infrastructure/grants-store';
