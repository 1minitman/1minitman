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

// MOD-03 member identity. MOD-03-API-01: the credential core (passwords, one-time codes, the
// sign-in lockout, device integrity). It has no routes: the sign-up and sign-in endpoints of
// MOD-03-API-03 call it.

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

// MOD-03-API-05: password reset (R1-R4). The code email (GAP-MOD03-24) and the session ports
// (#160's token service, #167's sign-out) are wired by the composition root once they exist;
// until then start or complete answers 503.
export {
  createPasswordReset,
  normaliseEmail,
  RESETTABLE_STATUSES,
  type PasswordReset,
  type PasswordResetDeps,
  type ResetStore,
  type ResetTokens,
  type SessionEnder,
  type SessionStarter,
} from './application/password-reset';
export type { CodeEmailSender } from './application/credential-ports';
export {
  createRedisResetTokens,
  createResetStore,
  resetTokenKey,
} from './infrastructure/reset-store';
export { createCredentialConfig } from './infrastructure/credential-store';
export { mountResetRoutes, type ResetRoutesDeps } from './http/reset-routes';
