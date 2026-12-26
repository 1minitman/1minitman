import type { Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import type { Logger } from '../../platform/logger';
import type { LiveNumber } from '../../platform/settings';
import { dummyPasswordHash, verifyPassword } from '../../platform/passwords';
import type { RateLimits } from '../../platform/rate-limit/middleware';
import type { CodeEmailSender } from './application/credential-ports';
import { createOAuthSignIn, type OAuthSignIn } from './application/oauth-sign-in';
import {
  createSignInMethods,
  type SignInMethods,
  type SignInMethodsStore,
} from './application/sign-in-methods';
import { createPolicyCounter } from './infrastructure/credential-adapters';
import { createRedisLinkTokens } from './infrastructure/link-tokens';
import { createOAuthStore } from './infrastructure/oauth-store';
import { createRedisNonceLedger } from './infrastructure/provider-nonces';
import {
  createJwksCache,
  createProviderTokenVerifier,
  JWKS_FETCH_TIMEOUT_MS,
  timedFetchWith,
  type Fetch,
  type OAuthProvider,
} from './infrastructure/provider-tokens';
import { createSignInMethodsStore } from './infrastructure/sign-in-methods-store';
import { createSignInStore } from './infrastructure/sign-in-store';
import { postgresAgeGate } from './infrastructure/signup-store';
import type { SessionTokens } from './infrastructure/token-sessions';
import type { CredentialCore, SignInModule } from './index';
import { REGISTRATION_OPEN_FLAG, type SignupFlags } from './signup-module';
import { postgresDeviceBans } from './infrastructure/device-bans';

/** The audience settings (GAP-MOD03-28), as `loadEnv` gives them. */
export interface OAuthAudienceEnv {
  GOOGLE_OAUTH_WEB_CLIENT_ID: string;
  GOOGLE_OAUTH_IOS_CLIENT_ID: string;
  GOOGLE_OAUTH_ANDROID_CLIENT_ID: string;
  APPLE_SERVICES_ID: string;
  APPLE_APP_BUNDLE_ID: string;
}

/** Each provider's accepted audiences; an unset value is left out, so none accepts nothing. */
export const oauthAudiencesFromEnv = (
  env: OAuthAudienceEnv,
): Record<OAuthProvider, readonly string[]> => {
  const set = (...values: string[]) => values.map((v) => v.trim()).filter((v) => v !== '');
  return {
    google: set(
      env.GOOGLE_OAUTH_WEB_CLIENT_ID,
      env.GOOGLE_OAUTH_IOS_CLIENT_ID,
      env.GOOGLE_OAUTH_ANDROID_CLIENT_ID,
    ),
    apple: set(env.APPLE_SERVICES_ID, env.APPLE_APP_BUNDLE_ID),
  };
};

export interface OAuthModuleDeps {
  database: Database;
  redis: RedisClient;
  /** The live `vendors.redis.command_timeout_ms` (P-1006); the coded 100 ms without it. */
  redisTimeoutMs?: LiveNumber;
  rateLimits: RateLimits;
  flags: SignupFlags;
  core: CredentialCore;
  signIn: SignInModule;
  sessions: SessionTokens;
  audiences: Record<OAuthProvider, readonly string[]>;
  /** The JWKS fetch; tests serve their own keys. */
  fetch?: Fetch;
  /** Reads `vendors.oauth_jwks.timeout_ms` on every JWKS fetch (P-1005); the coded 2 s when absent. */
  jwksTimeoutMs?: () => Promise<number>;
  /** Unwired until MOD-11's code template (GAP-MOD03-31). */
  sender?: CodeEmailSender;
  logger: Logger;
}

/** The JWKS fetch: the test's own, else the providers' at `vendors.oauth_jwks.timeout_ms`. */
const jwksFetch = (deps: Pick<OAuthModuleDeps, 'fetch' | 'jwksTimeoutMs'>): Fetch =>
  deps.fetch ?? timedFetchWith(deps.jwksTimeoutMs ?? JWKS_FETCH_TIMEOUT_MS);

/** Composes Google and Apple sign-in (MOD-03-API-06a) on API-01's core and API-04's step. */
export const createOAuthModule = (deps: OAuthModuleDeps): OAuthSignIn =>
  createOAuthSignIn({
    database: deps.database,
    store: createOAuthStore(deps.database),
    attempts: createSignInStore(deps.database),
    signInMember: deps.signIn.signInMember,
    sessions: deps.sessions,
    verifier: createProviderTokenVerifier(createJwksCache(jwksFetch(deps))),
    nonces: createRedisNonceLedger(deps.redis, undefined, deps.redisTimeoutMs),
    audiences: deps.audiences,
    links: createRedisLinkTokens({ redis: deps.redis, timeoutMs: deps.redisTimeoutMs }),
    otp: deps.core.otp,
    lockout: deps.core.lockout,
    passwords: { verify: verifyPassword, dummyHash: dummyPasswordHash },
    integrity: deps.core.integrity,
    gate: { isOpen: (platform) => deps.flags.isOn(REGISTRATION_OPEN_FLAG, { platform }) },
    ageGate: postgresAgeGate(deps.database),
    deviceBans: postgresDeviceBans(deps.database),
    counter: createPolicyCounter(deps.rateLimits, deps.logger),
    ...(deps.sender ? { sender: deps.sender } : {}),
    logger: deps.logger,
  });

export type SignInMethodsModuleDeps = Pick<
  OAuthModuleDeps,
  | 'database'
  | 'redis'
  | 'redisTimeoutMs'
  | 'core'
  | 'audiences'
  | 'fetch'
  | 'jwksTimeoutMs'
  | 'logger'
> & {
  /** Tests only: the PostgreSQL store, wrapped. */
  store?: SignInMethodsStore;
};

/** Composes a member's sign-in methods (MOD-03-API-06b) on 06a's verifier and identity writer. */
export const createSignInMethodsModule = (deps: SignInMethodsModuleDeps): SignInMethods =>
  createSignInMethods({
    database: deps.database,
    store: deps.store ?? createSignInMethodsStore(),
    linkIdentity: createOAuthStore(deps.database).linkIdentity,
    verifier: createProviderTokenVerifier(createJwksCache(jwksFetch(deps))),
    nonces: createRedisNonceLedger(deps.redis, undefined, deps.redisTimeoutMs),
    audiences: deps.audiences,
    newPassword: deps.core.newPassword,
    logger: deps.logger,
  });
