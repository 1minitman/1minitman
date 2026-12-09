// MOD-03 member identity. Each task adds its own block of exports.

// MOD-03-API-02: the token service.
export {
  ACCESS_TOKEN_SECONDS,
  AccessTokenKeyError,
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  keyThumbprint,
  type AccessTokenKeys,
  type AccessTokens,
  type IssuedAccessToken,
} from './infrastructure/token-access';
export {
  createSessionTokens,
  DENY_SECONDS,
  REAUTH_SECONDS,
  reauthKey,
  REFRESH_TOKEN_DAYS,
  SESSION_ABSOLUTE_DAYS_KEY,
  type RefreshRefusal,
  type SessionTokens,
  type StartSessionInput,
  type TokenPair,
} from './infrastructure/token-sessions';
export { mountTokenRoutes, type TokenRoutesDeps } from './http/token-routes';
export {
  answerTokens,
  refuseTokens,
  webSessionGuard,
  type WebSessionOptions,
} from './http/web-session';

// MOD-03-API-08: the member's own account, sign-out and the entitlement source.
export { createSignOut, type SignOut, type SignOutScope } from './infrastructure/sign-out';
export {
  createAccountRepository,
  ENTITLEMENT_CACHE_TIMEOUT_MS,
  postgresEntitlementSource,
  redisEntitlementCache,
  SETTINGS_DEFAULTS,
  type AccountRepository,
} from './infrastructure/account-repository';
export { mountAccountRoutes, type AccountRoutesDeps } from './http/account-routes';
