import type { Database, Tx } from '@1minitman/db';
import type { RedisClient } from 'bun';
import type { Logger } from '../../platform/logger';
import type { LiveNumber } from '../../platform/settings';
import type { BreachCheck } from '../../platform/passwords/breach';
import type { RateLimits } from '../../platform/rate-limit/middleware';
import type { CodeHasher, IntegrityVerifier } from './application/credential-ports';
import { checkIntegrity } from './application/integrity';
import { createLockoutService } from './application/lockout-service';
import { createOtpService } from './application/otp-service';
import { checkNewPassword } from './application/passwords';
import { phoneSignInBlocked, type SimSwapSignal } from './application/sim-swap';
import {
  argon2CodeHasher,
  createPolicyCounter,
  createRedisResendCooldown,
  createRedisWrongPasswordThrottle,
} from './infrastructure/credential-adapters';
import { createCredentialConfig, createCredentialStore } from './infrastructure/credential-store';
import {
  createMemberSignIn,
  type MemberSignIn,
  type MemberSignInDeps,
} from './application/member-sign-in';
import { createSignInStore } from './infrastructure/sign-in-store';
import { signInMember, type SignInInput, type SignInOutcome } from './application/sign-in';
import { createRedisPendingSignIns } from './infrastructure/pending-sign-ins';
import type { SessionTokens as SessionTokensType } from './infrastructure/token-sessions';
import { postgresDeviceBans } from './infrastructure/device-bans';

// MOD-03 member identity. Each task adds its own block of exports.

// MOD-03-API-01: the credential core (passwords, one-time codes, the sign-in lockout, device
// integrity). It has no routes: the sign-up and sign-in endpoints of MOD-03-API-03 call it.

export interface CredentialCoreDeps {
  database: Database;
  redis: RedisClient;
  /** The live `vendors.redis.command_timeout_ms` (P-1006); the coded 100 ms without it. */
  redisTimeoutMs?: LiveNumber;
  rateLimits: RateLimits;
  breach: BreachCheck;
  integrity: IntegrityVerifier;
  logger: Logger;
  /** Argon2id unless given (a test counts the codes checked). */
  hasher?: CodeHasher;
}

export const createCredentialCore = (deps: CredentialCoreDeps) => {
  const store = createCredentialStore(deps.database);
  const config = createCredentialConfig(deps.database);
  const counter = createPolicyCounter(deps.rateLimits, deps.logger);
  return {
    otp: createOtpService({
      store,
      cooldown: createRedisResendCooldown(deps.redis, deps.redisTimeoutMs),
      config,
      counter,
      hasher: deps.hasher ?? argon2CodeHasher,
    }),
    lockout: createLockoutService({
      store,
      counter,
      throttle: createRedisWrongPasswordThrottle(deps.redis),
      ...(config.wrongPasswordDelayMs
        ? { wrongPasswordDelayMs: () => config.wrongPasswordDelayMs!() }
        : {}),
    }),
    newPassword: (raw: string) => checkNewPassword({ config, breach: deps.breach }, raw),
    integrity: (input: Parameters<IntegrityVerifier['verify']>[0]) =>
      checkIntegrity(deps.integrity, deps.logger, input),
  };
};

export type CredentialCore = ReturnType<typeof createCredentialCore>;

export { fingerprintHash } from './domain/device';
export { FINAL_ONBOARDING_STEP, ONBOARDING_STEPS } from './domain/onboarding';
export { integrityVerifierFor } from './infrastructure/credential-adapters';
export {
  minutesLeft,
  outboxCodeEmailSender,
  CODE_PARAM_COLUMN,
} from './infrastructure/code-email-sender';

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
  openSession,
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

// MOD-03-API-04: member sign-in. `signInMember` is the shared "sign in on this device" step that
// the Google, Apple (API-06a) and phone (API-07) sign-ins call too.
export {
  confirmPendingSignIn,
  signInMember,
  type AccountStatus,
  type CodeChannel,
  type PendingSignIn,
  type PendingSignIns,
  type SignInDeps,
  type SignInDevice,
  type SignInFailure,
  type SignInInput,
  type SignInMember,
  type SignInMethod,
  type SignInOutcome,
  type SignInStore,
} from './application/sign-in';
export {
  createMemberSignIn,
  type CodePhoneSender,
  type MemberSignIn,
  type MemberSignInDeps,
  type SignInRepository,
  type SignInSessions,
} from './application/member-sign-in';
export type { CodeEmailSender } from './application/credential-ports';
export { createSignInStore } from './infrastructure/sign-in-store';
export {
  createRedisPendingSignIns,
  PENDING_TIMEOUT_MS,
  pendingSignInKey,
} from './infrastructure/pending-sign-ins';
export { mountSignInRoutes, type SignInRoutesDeps } from './http/sign-in-routes';

/**
 * The sign-in module: the routes' service, and `signInMember` bound to the same store, pending
 * sign-ins and token service, so API-06a and API-07 call it from their own transactions without
 * building any of them again.
 */
export type SignInModule = MemberSignIn & {
  signInMember: (tx: Tx, input: SignInInput) => Promise<SignInOutcome>;
};

/** The sign-in module from the credential core and the token service. */
export const createSignInModule = (deps: {
  database: Database;
  redis: RedisClient;
  /** The live `vendors.redis.command_timeout_ms` (P-1006); the coded 100 ms without it. */
  redisTimeoutMs?: LiveNumber;
  core: CredentialCore;
  sessions: SessionTokensType;
  logger: Logger;
  senders?: MemberSignInDeps['senders'];
  /** `APP_ENV` and `SIM_SWAP_SIGNAL`: production without a vendor keeps codes off the phone. */
  appEnv: string;
  simSwap?: SimSwapSignal;
}): SignInModule => {
  const repository = createSignInStore(deps.database, {
    phoneCodesBlocked: phoneSignInBlocked(deps.appEnv, deps.simSwap),
  });
  const pending = createRedisPendingSignIns({
    redis: deps.redis,
    ttlMinutes: (tx) => createCredentialConfig(deps.database).otpTtlMinutes(tx),
    timeoutMs: deps.redisTimeoutMs,
  });
  const service = createMemberSignIn({
    database: deps.database,
    repository,
    pending,
    sessions: deps.sessions,
    otp: deps.core.otp,
    lockout: deps.core.lockout,
    integrity: deps.core.integrity,
    deviceBans: postgresDeviceBans(deps.database),
    senders: deps.senders ?? {},
    logger: deps.logger,
  });
  const shared = { store: repository, pending, sessions: deps.sessions };
  return { ...service, signInMember: (tx, input) => signInMember(shared, tx, input) };
};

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
export { mountSignupRoutes, type SignupRoutesDeps } from './http/signup-routes';
// The evaluator and its PostgreSQL ports, for the other modules that check member text
// (MOD-04-API-01: bio, job title and employer; ruling R9: MOD-04's prompts use it on `prompt_text`).
export { createAbuseRuleEvaluator } from './application/abuse-rules';
export { postgresAbuseHitRecorder, postgresAbuseRuleSource } from './infrastructure/signup-store';

// GAP-MOD03-62, GAP-MOD03-63: the account status the member guard reads.
export { postgresAccountStatus, postgresSessionRevocation } from './infrastructure/account-status';

// MOD-03-API-05: password reset (R1-R4). The code e-mail (GAP-MOD03-24) and the session ports
// (the token service, MOD-03-API-08's sign-out) are wired by the composition root once they are
// ready for it; until then start or complete answers 503.
export {
  createPasswordReset,
  normaliseEmail,
  RESET_START_FLOOR_MS,
  RESETTABLE_STATUSES,
  type PasswordReset,
  type PasswordResetDeps,
  type ResetStore,
  type ResetTokens,
  type SessionEnder,
  type SessionStarter,
} from './application/password-reset';
export {
  createRedisResetTokens,
  createResetStore,
  resetTokenKey,
} from './infrastructure/reset-store';
export { createCredentialConfig } from './infrastructure/credential-store';
export { mountResetRoutes, type ResetRoutesDeps } from './http/reset-routes';
export { resetSessionPorts } from './infrastructure/reset-sessions';
// MOD-03-API-08: the member's own account, sign-out and the entitlement source.
export { createSignOut, type SignOut, type SignOutScope } from './infrastructure/sign-out';
export {
  createPasswordChange,
  type PasswordChange,
  type PasswordChangeDeps,
} from './infrastructure/password-change';
export {
  createAccountRepository,
  ENTITLEMENT_CACHE_TIMEOUT_MS,
  postgresEntitlementSource,
  redisEntitlementCache,
  SETTINGS_DEFAULTS,
  type AccountRepository,
} from './infrastructure/account-repository';
export { mountAccountRoutes, type AccountRoutesDeps } from './http/account-routes';
// P-0882 (TRX-035): the tab badges' counts on `GET /v1/me`.
export {
  NO_UNREAD,
  postgresUnreadCounts,
  type MeUnread,
  type UnreadCounts,
} from './infrastructure/unread-counts';
// MOD-03-API-06a: Google and Apple sign-in, S2 linking and OB4 (rules 16, 18).
export {
  createOAuthModule,
  createSignInMethodsModule,
  oauthAudiencesFromEnv,
  type OAuthModuleDeps,
  type SignInMethodsModuleDeps,
} from './oauth-module';
export type { OAuthSignIn } from './application/oauth-sign-in';
export { mountOAuthRoutes, type OAuthRoutesDeps } from './http/oauth-routes';

// MOD-03-API-03b: onboarding steps, completion and the age gate.
export { createOnboardingModule, type OnboardingModuleDeps } from './signup-module';
export type { Onboarding } from './application/onboarding';
export { mountOnboardingRoutes, type OnboardingRoutesDeps } from './http/onboarding-routes';

// MOD-03-API-03c: nickname, location, consents and the legal read.
export { createMemberSetupModule, type MemberSetupModuleDeps } from './signup-module';
export type { MemberSetup } from './application/member-setup';
export { mountMemberSetupRoutes, type MemberSetupRoutesDeps } from './http/member-setup-routes';
export { mountPublicLegalRoutes } from './http/public-legal-routes';

// MOD-03-API-07: phone sign-in (P1; GAP-MOD03-34 to -40).
export { createPhoneSignInModule, type PhoneSignInModuleDeps } from './phone-module';
export type { PhoneSignIn } from './application/phone-sign-in';
export {
  consoleSimSwapSignal,
  phoneSignInBlocked,
  simSwapSignalFor,
  type SimSwapSignal,
  type SimSwapSignalMode,
} from './application/sim-swap';
export { mountPhoneSignInRoutes, type PhoneSignInRoutesDeps } from './http/phone-sign-in-routes';
// MOD-03-API-06b: a member's sign-in methods (D17; rule 17).
export type { SignInMethods } from './application/sign-in-methods';
export {
  mountSignInMethodsRoutes,
  type SignInMethodsRoutesDeps,
} from './http/sign-in-methods-routes';

// The member's entitlement cache key, for modules that change entitlements (MOD-06-API-06).
export { entitlementCacheKey, redisSessionCleanup } from './infrastructure/onboarding-store';
// MOD-06-API-03: the badge phone step matches a challenge to the number it was sent to.
export { destinationHash } from './domain/otp';
export type { OtpService } from './application/otp-service';
// P-0948: the local member seed saves its location through the location PUT's own store.
export { setupTx } from './infrastructure/member-setup-store';
// P-1051 (TRX-827): the country allow-list and SMS caps before a paid text (phone sign-in here,
// trusted contacts in meetups).
export {
  createSmsGate,
  type SmsCapReached,
  type SmsCount,
  type SmsGate,
  type SmsGateDeps,
  type SmsLimiter,
} from './application/sms-gate';
export { postgresNumberCountry, postgresSmsCapAlert } from './infrastructure/sms-gate-store';

/** P-1423 (TRX-1198): MOD-03's code hasher, for an admin's test-number code as for members'. */
export { argon2CodeHasher } from './infrastructure/credential-adapters';
