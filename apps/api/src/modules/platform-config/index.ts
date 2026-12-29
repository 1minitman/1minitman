// Public face of the module: other code imports from here, never from inner folders.
// MOD-02-API-01: the config domain. The remote-config reader with the `cfg:*` cache, JSON null as
// "not set", the public filter, and the flag evaluator (GAP-MOD02-14). API-02 adds `GET /v1/config`.
import type { RedisClient } from 'bun';
import type { Database } from '@1minitman/db';
import type { Logger } from '../../platform/logger';
import type { LiveNumber } from '../../platform/settings';
import {
  createConfigBootstrap,
  NO_PUBLISHES,
  type CatalogueVersions,
  type OAuthClientIds,
  type SignInMethods,
  type ConfigBootstrapReader,
} from './application/bootstrap';
import { createPlatformConfig, type PlatformConfig } from './application/platform-config';
import { createReadOnlyGate, type ReadOnlyGate } from './application/read-only';
import { createSiteConfig, type SiteConfig } from './application/site-config';
import { createPostgresBootstrapSource } from './infrastructure/postgres-bootstrap-source';
import { createPostgresConfigSource } from './infrastructure/postgres-config-source';
import { createPostgresSiteConfigSource } from './infrastructure/postgres-site-config-source';
import { createRedisConfigCache } from './infrastructure/redis-config-cache';

export {
  createConfigBootstrap,
  NO_PUBLISHES,
  type BootstrapSource,
  type CatalogueVersions,
  type ConfigBootstrapReader,
} from './application/bootstrap';
export {
  activeMaintenance,
  isOsBelow,
  isWindowActive,
  parseOsVersion,
  updateState,
  type AppVersionRow,
  type MaintenanceWindowRow,
  type UpdateState,
} from './domain/bootstrap';
export { mountConfigRoute, unwiredConfigBootstrap } from './http/routes';
export {
  NEVER_READ_ONLY,
  READ_ONLY_EXEMPT_ROUTES,
  readOnlyGuard,
  WRITE_METHODS,
} from './http/read-only';
export { createReadOnlyGate, READ_ONLY_CACHE_MS, type ReadOnlyGate } from './application/read-only';
export {
  clientPlatform,
  READ_ONLY_RETRY_AFTER_SECONDS,
  readOnlyState,
  type ReadOnlyState,
} from './domain/read-only';
export { createPostgresBootstrapSource } from './infrastructure/postgres-bootstrap-source';
export type { FlagReader, PlatformConfig, RemoteConfigReader } from './application/platform-config';
export { wholeWithin, type WholeSetting } from './domain/whole-setting';
export { createPlatformConfig } from './application/platform-config';
export {
  evaluateFlag,
  MEMBER_ROLES,
  parseFlagRules,
  parseVersion,
  PLATFORMS,
  rolloutBucket,
  type FlagCaller,
  type FlagRow,
  type FlagRules,
  type MemberRole,
  type Platform,
} from './domain/flags';
export type { ConfigCache, ConfigSource, SiteConfigSource } from './domain/ports';
export {
  createSiteConfig,
  OFFERS_FLAG,
  type FormGate,
  type PublicSiteConfig,
  type SiteConfig,
} from './application/site-config';
export { DEFAULT_RETRY_AFTER_SECONDS, siteLocales, type LanguageRow } from './domain/site-config';
export { createPostgresSiteConfigSource } from './infrastructure/postgres-site-config-source';
export {
  mountSiteConfigRoutes,
  PUBLIC_CONFIG_CACHE_CONTROL,
  unavailableSiteConfig,
  websiteFormGuard,
} from './http/site-config-routes';
export { publicConfig, valueIfSet, type RemoteConfigRow } from './domain/remote-config';
export { createPostgresConfigSource } from './infrastructure/postgres-config-source';
export {
  CONFIG_CACHE_TIMEOUT_MS,
  CONFIG_CACHE_TTL_SECONDS,
  createRedisConfigCache,
  FLAGS_CACHE_KEY,
  REMOTE_CONFIG_CACHE_KEY,
} from './infrastructure/redis-config-cache';

// MOD-02-API-05: the admin config endpoints (GAP-MOD02-18 to GAP-MOD02-22, TRX-133).
export {
  compareVersions,
  flagPatchKind,
  isWindowInForce,
  PREVIEW_WINDOW_DAYS,
  remoteValueProblem,
  versionPreview,
} from './domain/config-admin';
export {
  CONFIG_CHANGED_EVENT,
  createConfigAdminRepository,
  FLAG_KILL_NOTIFICATION,
  type ConfigAdminRepository,
} from './infrastructure/config-admin-repository';
export {
  flagCreateExecutor,
  flagUpdateExecutor,
  maintenanceStartExecutor,
  registerConfigExecutors,
  REMOTE_CONFIG_PERMISSIONS,
  remoteUpdateAction,
  remoteUpdateExecutor,
} from './infrastructure/config-executors';
export { mountConfigAdminRoutes, type ConfigAdminDeps } from './http/admin-routes';
// MOD-02-API-06: rate limits, markets, vendors, webhook health and jobs.
export { mountPlatformAdminRoutes, type PlatformAdminDeps } from './http/platform-routes';
export {
  createPlatformAdminRepository,
  QueueUnavailableError,
  type PlatformAdminRepository,
} from './infrastructure/platform-admin-repository';
export {
  registerPlatformExecutors,
  VENDOR_ROTATE_NOTIFICATION,
  type PolicyPublisher,
} from './infrastructure/platform-executors';

/** Builds the module on the member database login and the shared Redis. */
export const createPlatformConfigModule = (deps: {
  database: Database;
  redis: RedisClient;
  logger: Logger;
  /** The live `vendors.redis.command_timeout_ms` (P-1006); the coded 100 ms without it. */
  redisTimeoutMs?: LiveNumber;
}): PlatformConfig & { siteConfig: SiteConfig } => {
  const config = createPlatformConfig({
    source: createPostgresConfigSource(deps.database),
    cache: createRedisConfigCache(deps.redis, { timeoutMs: deps.redisTimeoutMs }),
    logger: deps.logger,
  });
  return {
    ...config,
    siteConfig: createSiteConfig({
      source: createPostgresSiteConfigSource(deps.database),
      flags: config.flags,
      remoteConfig: config.remoteConfig,
    }),
  };
};

/**
 * `GET /v1/config` on the member login (MOD-02-API-02). `catalogueVersions` is the translations
 * module's `versions` (MOD-02-API-08); without it every locale reads 0.
 */
export const createConfigBootstrapModule = (deps: {
  database: Database;
  config: PlatformConfig;
  catalogueVersions?: CatalogueVersions;
  /** The public OAuth client ids (TRX-171); absent, both read null. */
  oauthClientIds?: OAuthClientIds;
  /** Whether phone sign-in is offered (TRX-194); absent, it reads false. */
  signInMethods?: () => SignInMethods;
}): ConfigBootstrapReader =>
  createConfigBootstrap({
    config: deps.config,
    source: createPostgresBootstrapSource(deps.database),
    catalogueVersions: deps.catalogueVersions ?? NO_PUBLISHES,
    ...(deps.oauthClientIds ? { oauthClientIds: deps.oauthClientIds } : {}),
    ...(deps.signInMethods ? { signInMethods: deps.signInMethods } : {}),
  });

/** Read-only mode for member writes (MOD-02-API-04, rule 12) on the member login. */
export const createReadOnlyGateModule = (deps: {
  database: Database;
  logger: Logger;
}): ReadOnlyGate =>
  createReadOnlyGate({ source: createPostgresBootstrapSource(deps.database), logger: deps.logger });
export {
  changedTitle,
  configChangedEvent,
  withConfigNews,
  type ConfigKind,
  type ConfigNews,
} from './infrastructure/config-news';
export { requestApproval, type ApprovalRequester } from './http/approval-request';
