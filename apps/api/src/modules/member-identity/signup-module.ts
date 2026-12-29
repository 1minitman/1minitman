import type { Database } from '@1minitman/db';
import type { RedisClient } from 'bun';
import type { Logger } from '../../platform/logger';
import type { LiveNumber } from '../../platform/settings';
import type { BreachCheck } from '../../platform/passwords/breach';
import type { NotificationOutbox } from '../notifications';
import type { RateLimits } from '../../platform/rate-limit/middleware';
import { postgresAbuseRuleEvaluator } from '../safety/infrastructure/abuse-store';
import type { CodeEmailSender, IntegrityVerifier } from './application/credential-ports';
import { createEmailSignup, type RegistrationGate } from './application/email-signup';
import { createMemberSetup } from './application/member-setup';
import { createOnboarding } from './application/onboarding';
import { createOtpService } from './application/otp-service';
import { checkNewPassword } from './application/passwords';
import {
  argon2CodeHasher,
  createPolicyCounter,
  createRedisResendCooldown,
} from './infrastructure/credential-adapters';
import { createCredentialConfig, createCredentialStore } from './infrastructure/credential-store';
import { postgresAgeGate, postgresSignupAccounts } from './infrastructure/signup-store';
import {
  postgresLegalDocuments,
  postgresSetupConfig,
  postgresSetupStore,
} from './infrastructure/member-setup-store';
import { postgresOnboardingStore, redisSessionCleanup } from './infrastructure/onboarding-store';
import { betaInviteCodeHash } from '@1minitman/db';
import type { SessionTokens } from './infrastructure/token-sessions';
import { postgresDeviceBans } from './infrastructure/device-bans';

/** The flag that pauses sign-ups (A5) [SQL] `feature_flags`. */
export const REGISTRATION_OPEN_FLAG = 'registration.open';

/** The part of MOD-02's flag reader sign-up needs. */
export interface SignupFlags {
  isOn(key: string, caller: { platform?: 'ios' | 'android' | 'web' }): Promise<boolean>;
}

export interface EmailSignupModuleDeps {
  database: Database;
  redis: RedisClient;
  /** The live `vendors.redis.command_timeout_ms` (P-1006); the coded 100 ms without it. */
  redisTimeoutMs?: LiveNumber;
  rateLimits: RateLimits;
  flags: SignupFlags;
  integrity: IntegrityVerifier;
  /** Without the signing key there is no session service: `email/verify` answers 503. */
  sessions?: Pick<SessionTokens, 'startSession'>;
  /** Unwired until MOD-11 seeds the "Your code" template (GAP-MOD03-24). */
  sender?: CodeEmailSender;
  logger: Logger;
}

/** Composes email sign-up (MOD-03-API-03a) from the credential core's parts and PostgreSQL. */
export const createEmailSignupModule = (deps: EmailSignupModuleDeps) => {
  const store = createCredentialStore(deps.database);
  const counter = createPolicyCounter(deps.rateLimits, deps.logger);
  const gate: RegistrationGate = {
    isOpen: (platform) => deps.flags.isOn(REGISTRATION_OPEN_FLAG, { platform }),
  };
  return createEmailSignup({
    gate,
    ageGate: postgresAgeGate(deps.database),
    deviceBans: postgresDeviceBans(deps.database),
    counter,
    integrity: deps.integrity,
    abuse: postgresAbuseRuleEvaluator({
      database: deps.database,
      logger: deps.logger,
      limiter: deps.rateLimits.limiter,
    }),
    otp: createOtpService({
      store,
      cooldown: createRedisResendCooldown(deps.redis, deps.redisTimeoutMs),
      config: createCredentialConfig(deps.database),
      counter,
      hasher: argon2CodeHasher,
    }),
    ...(deps.sender ? { sender: deps.sender } : {}),
    ...(deps.sessions ? { accounts: postgresSignupAccounts(deps.database, deps.sessions) } : {}),
    logger: deps.logger,
  });
};

export interface OnboardingModuleDeps {
  database: Database;
  redis: RedisClient;
  /** The live `vendors.redis.command_timeout_ms` (P-1022); the coded 100 ms without it. */
  redisTimeoutMs?: LiveNumber;
  breach: BreachCheck;
  outbox: NotificationOutbox;
  logger: Logger;
}

/** Onboarding steps, completion and the age gate (MOD-03-API-03b). */
export const createOnboardingModule = (deps: OnboardingModuleDeps) => {
  const config = createCredentialConfig(deps.database);
  return createOnboarding({
    store: postgresOnboardingStore(deps.database, deps.outbox),
    abuse: postgresAbuseRuleEvaluator({ database: deps.database, logger: deps.logger }),
    newPassword: (raw) => checkNewPassword({ config, breach: deps.breach }, raw),
    cleanup: redisSessionCleanup(deps.redis, deps.redisTimeoutMs),
    logger: deps.logger,
  });
};

export interface MemberSetupModuleDeps {
  database: Database;
  logger: Logger;
  /** Production serves published legal documents only (TRX-140 (6)). */
  appEnv: string;
  /** P-1155: drops the member's cached deck lists after a saved location; never throws. */
  deckChanged?: (memberId: string) => Promise<void>;
}

/** Nickname, location, consents and the legal read (MOD-03-API-03c). */
export const createMemberSetupModule = (deps: MemberSetupModuleDeps) =>
  createMemberSetup({
    store: postgresSetupStore(deps.database),
    legal: postgresLegalDocuments(deps.database, deps.appEnv),
    config: postgresSetupConfig(deps.database),
    abuse: postgresAbuseRuleEvaluator({ database: deps.database, logger: deps.logger }),
    inviteCodeHash: betaInviteCodeHash,
    ...(deps.deckChanged ? { deckChanged: deps.deckChanged } : {}),
  });
