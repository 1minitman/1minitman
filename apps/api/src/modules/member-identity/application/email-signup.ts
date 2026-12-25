import type { ClientKind } from '../../../platform/auth';
import { isIP } from 'node:net';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { fingerprintHash, type DeviceDetails, type IntegrityVerdict } from '../domain/device';
import { integrityNonce, isDisposableEmail, isEmailShape, normaliseEmail } from '../domain/email';
import type { AbuseRuleEvaluator } from './abuse-rules';
import type { CodeEmailSender, IntegrityVerifier, PolicyCounter } from './credential-ports';
import { checkIntegrity } from './integrity';
import type { OtpService } from './otp-service';
import { refuseBannedDevice, type DeviceBans } from './device-bans';

/**
 * Email sign-up, first part (MOD-03-API-03a: E1 and E2; MOD-03 plan §4.1, rules 2, 3, 6, 9, 10
 * and 18; GAP-MOD03-01, -47, -49, -50, -51).
 *
 * `start` never looks the address up: it does the same work, in the same order, for an address
 * with an account and for one without, so neither its answer nor its timing says which
 * (GAP-MOD03-47, the rule 4 principle). Only `verify`, after the mailbox owner proves the code,
 * tells the two apart.
 */

export type ClientPlatform = 'ios' | 'android' | 'web';
export type SignupLocale = 'en' | 'pcm' | 'fr';

/** The flag `registration.open` (A5 "Sign-ups are paused" when off). */
export interface RegistrationGate {
  isOpen(platform: ClientPlatform): Promise<boolean>;
}

/** `age_gate_blocks` (rule 20): a device that gave an under-18 birth date. */
export interface AgeGate {
  isBlocked(deviceHash: string): Promise<boolean>;
}

/** The account side of `verify`, done in one member transaction per outcome. */
export interface SignupAccounts {
  /**
   * The member for a proven address: `account_exists` for an account past onboarding; otherwise
   * the account (created in `onboarding` at step 3 when new, GAP-MOD03-01), its device row with the
   * verdict, and a session with `auth_method` `password` (GAP-MOD03-49).
   */
  open(input: {
    email: string;
    locale: SignupLocale;
    deviceHash: string;
    platform: ClientPlatform;
    verdict: IntegrityVerdict;
    ip: string | null;
    /** `web` in web mode, else `app`; fixed on the session (P-0517). */
    clientKind: ClientKind;
    /** Display only, cleaned (TRX-182). */
    details?: DeviceDetails;
  }): Promise<SignupOutcome>;
}

export interface SignupTokens {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

export type SignupOutcome =
  | { outcome: 'onboarding'; onboardingStep: number; tokens: SignupTokens }
  | { outcome: 'account_exists' };

export interface EmailSignupDeps {
  /** A17 device bans (P-0864): a banned device is refused first, as `device_unavailable`. */
  deviceBans: DeviceBans;
  gate: RegistrationGate;
  ageGate: AgeGate;
  counter: PolicyCounter;
  integrity: IntegrityVerifier;
  abuse: AbuseRuleEvaluator;
  otp: OtpService;
  /** Unwired until MOD-11 seeds the "Your code" template (GAP-MOD03-24): 503 for every address. */
  sender?: CodeEmailSender;
  /** Absent without the token signing key: `verify` answers 503. */
  accounts?: SignupAccounts;
  logger: Logger;
}

export interface EmailStartInput {
  email: string;
  deviceId: string;
  integrityToken: string | null;
  locale: SignupLocale;
  platform: ClientPlatform;
  ip: string;
}

export interface EmailVerifyInput {
  email: string;
  code: string;
  deviceId: string;
  integrityToken: string | null;
  locale: SignupLocale;
  platform: ClientPlatform;
  ip: string;
  /** `web` in web mode, else `app`; fixed on the session (P-0517). */
  clientKind: ClientKind;
  /** Display only, cleaned (TRX-182). */
  details?: DeviceDetails;
}

/** Rule 9: the device policy counts every start, by the device id's hash. */
export const SIGNUP_DEVICE_POLICY = 'signup.device';

const invalidEmail = () =>
  new ProblemError('validation', {
    detail: 'The e-mail address is not valid.',
    errors: [{ path: 'email', code: 'invalid_format', message: 'Not an e-mail address' }],
  });

const disposableEmail = () =>
  new ProblemError('validation', {
    detail: 'Temporary e-mail addresses cannot be used.',
    errors: [{ path: 'email', code: 'disposable_email', message: 'Disposable e-mail domain' }],
  });

/** The schema allows only well-formed ids; anything else is a programming error upstream. */
const deviceHashOf = (deviceId: string): string => {
  const hash = fingerprintHash(deviceId);
  if (!hash) throw new ProblemError('validation', { detail: 'The device id is not valid.' });
  return hash;
};

/** `inet` columns take only an address; the `unknown` fallback of `clientIp` is not one. */
const inetOrNull = (ip: string): string | null => (isIP(ip) === 0 ? null : ip);

export const createEmailSignup = (deps: EmailSignupDeps) => {
  const integrityOf = (input: {
    platform: ClientPlatform;
    integrityToken: string | null;
    deviceId: string;
    email: string;
  }) =>
    checkIntegrity(deps.integrity, deps.logger, {
      platform: input.platform,
      token: input.integrityToken,
      nonce: integrityNonce(input.deviceId, input.email),
    });

  const start = async (input: EmailStartInput) => {
    const email = normaliseEmail(input.email);
    if (!isEmailShape(email)) throw invalidEmail();
    if (!(await deps.gate.isOpen(input.platform))) throw new ProblemError('registration_closed');
    const sender = deps.sender;
    if (!sender) throw new ProblemError('dependency_unavailable');

    const deviceHash = deviceHashOf(input.deviceId);
    await refuseBannedDevice(deps.deviceBans, deviceHash);
    const counted = await deps.counter.hit(SIGNUP_DEVICE_POLICY, deviceHash);
    if (counted.outcome === 'limited' || counted.outcome === 'locked') {
      throw new ProblemError('rate_limited', { retry_after_seconds: counted.retryAfterSeconds });
    }
    if (counted.outcome === 'unavailable' && counted.refuse) {
      throw new ProblemError('dependency_unavailable');
    }
    if (await deps.ageGate.isBlocked(deviceHash)) throw new ProblemError('age_gate_blocked');
    await integrityOf({ ...input, email });

    // Rule 3: the floor list (GAP-MOD03-50), then the admin's `email` rules (A17). Every
    // matching rule is recorded as a hit, whatever its action.
    const verdict = await deps.abuse.evaluate({
      surface: 'email',
      text: email,
      locale: input.locale,
    });
    if (isDisposableEmail(email) || verdict.blocked) throw disposableEmail();

    const issued = await deps.otp.issue({
      purpose: 'signup_email',
      channel: 'email',
      destination: email,
      ip: inetOrNull(input.ip),
    });
    await sender.send({
      to: email,
      code: issued.code,
      purpose: 'signup_email',
      locale: input.locale,
      expiresAt: issued.expiresAt,
      challengeId: issued.challengeId,
      memberId: null,
    });
    return { resendAt: issued.resendAt, expiresAt: issued.expiresAt };
  };

  const verify = async (input: EmailVerifyInput): Promise<SignupOutcome> => {
    const email = normaliseEmail(input.email);
    if (!isEmailShape(email)) throw invalidEmail();
    // Checked before the code is used, so a refusal here never spends it.
    const accounts = deps.accounts;
    if (!accounts) throw new ProblemError('dependency_unavailable');
    const deviceHash = deviceHashOf(input.deviceId);
    await refuseBannedDevice(deps.deviceBans, deviceHash);
    const verdict = await integrityOf({ ...input, email });
    // Rule 20 at verify too: a device blocked after an under-18 answer opens no account.
    if (await deps.ageGate.isBlocked(deviceHash)) throw new ProblemError('age_gate_blocked');

    await deps.otp.verify({
      purpose: 'signup_email',
      channel: 'email',
      destination: email,
      code: input.code,
    });
    return accounts.open({
      email,
      locale: input.locale,
      deviceHash,
      platform: input.platform,
      verdict,
      ip: inetOrNull(input.ip),
      clientKind: input.clientKind,
      details: input.details,
    });
  };

  return { start, verify };
};

export type EmailSignup = ReturnType<typeof createEmailSignup>;
