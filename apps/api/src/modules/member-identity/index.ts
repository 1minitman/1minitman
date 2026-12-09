import type { Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import type { Logger } from '../../platform/logger';
import type { BreachCheck } from '../../platform/passwords/breach';
import type { RateLimits } from '../../platform/rate-limit/middleware';
import type { IntegrityVerifier } from './application/credential-ports';
import { checkIntegrity } from './application/integrity';
import { createLockoutService } from './application/lockout-service';
import { createOtpService } from './application/otp-service';
import { checkNewPassword } from './application/passwords';
import {
  argon2CodeHasher,
  createPolicyCounter,
  createRedisResendCooldown,
} from './infrastructure/credential-adapters';
import { createCredentialConfig, createCredentialStore } from './infrastructure/credential-store';

// MOD-03 member identity. Each task adds its own block of exports.

// MOD-03-API-01: the credential core (passwords, one-time codes, the sign-in lockout, device
// integrity). It has no routes: the sign-up and sign-in endpoints of MOD-03-API-03 call it.

export interface CredentialCoreDeps {
  database: Database;
  redis: RedisClient;
  rateLimits: RateLimits;
  breach: BreachCheck;
  integrity: IntegrityVerifier;
  logger: Logger;
}

export const createCredentialCore = (deps: CredentialCoreDeps) => {
  const store = createCredentialStore(deps.database);
  const config = createCredentialConfig(deps.database);
  const counter = createPolicyCounter(deps.rateLimits, deps.logger);
  return {
    otp: createOtpService({
      store,
      cooldown: createRedisResendCooldown(deps.redis),
      config,
      counter,
      hasher: argon2CodeHasher,
    }),
    lockout: createLockoutService({ store, counter }),
    newPassword: (raw: string) => checkNewPassword({ config, breach: deps.breach }, raw),
    integrity: (input: Parameters<IntegrityVerifier['verify']>[0]) =>
      checkIntegrity(deps.integrity, deps.logger, input),
  };
};

export type CredentialCore = ReturnType<typeof createCredentialCore>;

export { fingerprintHash } from './domain/device';
export { integrityVerifierFor } from './infrastructure/credential-adapters';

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

// MOD-03-API-03a: email sign-up (E1, E2) and the first abuse-rule evaluator (ruling R9).
export {
  createEmailSignupModule,
  REGISTRATION_OPEN_FLAG,
  type EmailSignupModuleDeps,
  type SignupFlags,
} from './signup-module';
export type { EmailSignup } from './application/email-signup';
export type {
  AbuseRuleEvaluator,
  AbuseRuleSource,
  AbuseHitRecorder,
  AbuseVerdict,
} from './application/abuse-rules';
export type { CodeEmailSender } from './application/credential-ports';
export { mountSignupRoutes, type SignupRoutesDeps } from './http/signup-routes';

// MOD-03-API-03b: onboarding steps, completion and the age gate.
export { createOnboardingModule, type OnboardingModuleDeps } from './signup-module';
export type { Onboarding } from './application/onboarding';
export { mountOnboardingRoutes, type OnboardingRoutesDeps } from './http/onboarding-routes';

// MOD-03-API-03c: nickname, location, consents and the legal read.
export { createMemberSetupModule, type MemberSetupModuleDeps } from './signup-module';
export type { MemberSetup } from './application/member-setup';
export { mountMemberSetupRoutes, type MemberSetupRoutesDeps } from './http/member-setup-routes';
