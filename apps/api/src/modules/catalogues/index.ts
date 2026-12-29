// Public face of the module: other code imports from here, never from inner folders.
// MOD-02-API-07: the catalogue API. Admin `/catalogues/{type}` [ADM A24] and member
// `GET /v1/options/{type}`, as decided in GAP-MOD02-16 (TRX-130).
export {
  auditVerb,
  CATALOGUES,
  contentEtag,
  editableColumns,
  patchKind,
  type CatalogueDef,
} from './domain/definitions';
export {
  BadCursorError,
  matchesQuery,
  OPTION_SORTS,
  pageOptions,
  parseOptionType,
  SEARCH_FIELDS,
  type OptionTarget,
} from './domain/member-options';
export {
  createCatalogueRepository,
  type CatalogueRepository,
  type CatalogueRepositoryOptions,
  type CatalogueRow,
} from './infrastructure/catalogue-repository';
export {
  changesSite,
  queueLanguageSiteBuild,
  type LanguageSiteQueue,
} from './infrastructure/site-rebuild';
export {
  languageAppLocaleExecutor,
  registerCatalogueExecutors,
  reportReasonCreateExecutor,
  reportReasonUpdateExecutor,
} from './infrastructure/catalogue-executors';
export {
  createMemberOptionsSource,
  type MemberOptionsSource,
} from './infrastructure/member-options-repository';
export {
  mountCatalogueAdminRoutes,
  mountMemberOptionRoutes,
  type CatalogueAdminDeps,
} from './http/routes';
