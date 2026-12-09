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
