import type { ClientKind } from '../../../platform/auth';
import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { createHash } from 'node:crypto';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { fingerprintHash, type DeviceDetails, type IntegrityVerdict } from '../domain/device';
import { destinationHash } from '../domain/otp';
import type { IntegrityVerifier } from './credential-ports';
import type { CodePhoneSender, CodeSent } from './member-sign-in';
import type { OtpService } from './otp-service';
import { phoneSignInBlocked, type SimSwapSignal } from './sim-swap';
import type { SmsGate } from './sms-gate';
import type { SignInInput, SignInMember, SignInOutcome, SignInStore } from './sign-in';
import { refuseBannedDevice, type DeviceBans } from './device-bans';

/*
 * Phone sign-in, P1 (MOD-03-API-07; GAP-MOD03-34 to -40; TRX-163).
 *
 * `start` answers the same for every number (GAP-MOD03-37): a number that may sign in gets a
 * code by SMS (GAP-MOD03-39); any other gets a decoy, a real `otp_challenges` row with no member
 * and a code nobody is sent. The decoy goes through the same counters, cool-down, tries, lock and
 * expiry as a real code, so `verify` on it can only answer as a wrong code does. The client holds
 * the opaque `challenge_id` (GAP-MOD03-40). A right code proves the device (GAP-MOD03-38): the
 * session opens through API-04's `signInMember`, which still sends the new-device alert.
 *
 * Without an SMS sender (MOD-11's template, GAP-MOD03-36) both steps answer 503 for every number,
 * before any lookup. Production answers 404 `feature_disabled`, never retried, while no SIM-swap
 * vendor answers (GAP-MOD03-77), also before any lookup.
 *
 * The SIM-swap signal (rule 15; `sim-swap.ts`), when wired, is asked twice. At `start`, off the
 * request path like the SMS itself, so the answer stays that of any number; a swap, or a signal
 * that cannot answer, means no code is sent. At `verify`, before the session opens: a swap answers
 * as a number that stopped signing in, and a signal that cannot answer is 503. A swap turns the
 * number's sign-in off.
 */

/** A member whose number may sign in: current, verified, `sign_in_enabled`, no SIM swap. */
export interface PhoneAccount extends SignInMember {
  /** The number that signs the member in now. */
  e164: string;
  locale: 'en' | 'pcm' | 'fr';
}

/** PostgreSQL in `infrastructure/phone-sign-in-store.ts`. */
export interface PhoneSignInStore {
  /** The member the number signs in, or null for any number that may not. */
  accountByPhone(e164: string): Promise<PhoneAccount | null>;
  /** The same check by member, inside the sign-in transaction. */
  accountById(tx: Tx, memberId: string): Promise<PhoneAccount | null>;
  /** Rule 15: a detected swap turns the number's sign-in off (`sim_swap_detected_at`). */
  markSimSwap(memberId: string, e164: string): Promise<void>;
}

export interface PhoneSignInDeps {
  /** A17 device bans (P-0864): a banned device is refused first, as `device_unavailable`. */
  deviceBans: DeviceBans;
  database: Database;
  store: PhoneSignInStore;
  otp: OtpService;
  integrity: (input: Parameters<IntegrityVerifier['verify']>[0]) => Promise<IntegrityVerdict>;
  /** API-04's `recordAttempt`, for an integrity refusal. */
  attempts: Pick<SignInStore, 'recordAttempt'>;
  /** API-04's shared step, bound to its store, pending sign-ins and token service. */
  signInMember: (tx: Tx, input: SignInInput) => Promise<SignInOutcome>;
  /** Unwired until MOD-11's SMS template (GAP-MOD03-36): both steps answer 503. */
  sender?: CodePhoneSender;
  /** `APP_ENV`: production signs nobody in by phone without a SIM-swap vendor (GAP-MOD03-77). */
  appEnv: string;
  /** `SIM_SWAP_SIGNAL`; unset (`off`) asks nothing. */
  simSwap?: SimSwapSignal;
  /**
   * P-1051 (TRX-827): a number outside `sms.allowed_countries` is refused at start for every
   * number alike (422 `not_allowed`, before any lookup of the account); a code that would be sent
   * counts `sms.country` and `sms.global` off the request path, and is not sent over either.
   * Absent (tests of other parts), no check.
   */
  smsGate?: SmsGate;
  logger: Logger;
}

export interface PhoneStartInput {
  e164: string;
  deviceId: string;
  integrityToken: string | null;
  platform: 'ios' | 'android' | 'web';
  ip: string | null;
}

export interface PhoneVerifyInput {
  challengeId: string;
  code: string;
  deviceId: string;
  integrityToken: string | null;
  platform: 'ios' | 'android' | 'web';
  appVersion: string | null;
  ip: string | null;
  /** `web` in web mode (`X-Client-Mode: web`), else `app`; fixed on the session (P-0517). */
  clientKind: ClientKind;
  /** Display only, cleaned (TRX-182). */
  details?: DeviceDetails;
}

export type PhoneCodeSent = CodeSent & { challengeId: string };

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * The interim integrity nonces (GAP-MOD03-51, TRX-140) of phone sign-in: SHA-256 of
 * `{device_id}|{e164}` at start and `{device_id}|{challenge_id}` at verify, values the app holds
 * before it asks for each token.
 */
export const phoneStartNonce = (deviceId: string, e164: string) => sha256(`${deviceId}|${e164}`);
export const phoneVerifyNonce = (deviceId: string, challengeId: string) =>
  sha256(`${deviceId}|${challengeId}`);

const deviceHash = (deviceId: string) => {
  const hash = fingerprintHash(deviceId);
  if (!hash) {
    throw new ProblemError('validation', {
      errors: [{ path: 'device_id', code: 'invalid_format', message: 'Expected an install id' }],
    });
  }
  return hash;
};

export const createPhoneSignIn = (deps: PhoneSignInDeps) => {
  const blocked = phoneSignInBlocked(deps.appEnv, deps.simSwap);
  const senderOrUnavailable = () => {
    if (blocked) throw new ProblemError('feature_disabled');
    if (!deps.sender) throw new ProblemError('dependency_unavailable');
    return deps.sender;
  };

  /** Rule 15 at `start`: true sends the code; a swap turns the number off. Never throws. */
  const mayReceiveCode = async (account: PhoneAccount, challengeId: string) => {
    if (!deps.simSwap) return true;
    try {
      if (!(await deps.simSwap.recentSwap(account.e164))) return true;
      await deps.store.markSimSwap(account.id, account.e164);
      deps.logger.warn('phone sign-in: SIM swap detected, the number no longer signs in', {
        challengeId,
      });
    } catch (error) {
      // Fails closed: without an answer no code leaves; the member asks again after the cool-down.
      deps.logger.error('phone sign-in: SIM-swap signal failed, code not sent', {
        challengeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  };

  /** Integrity first; a refusal writes one `login_attempts` row and nothing else. */
  const integrityOf = async (
    input: {
      platform: PhoneStartInput['platform'];
      integrityToken: string | null;
      ip: string | null;
    },
    nonce: string,
    attempt: { identifierHash: string; fingerprint: string },
  ) => {
    try {
      return await deps.integrity({ platform: input.platform, token: input.integrityToken, nonce });
    } catch (error) {
      if (error instanceof ProblemError && error.code === 'integrity_failed') {
        await deps.attempts.recordAttempt(null, {
          memberId: null,
          identifierHash: attempt.identifierHash,
          method: 'phone_otp',
          success: false,
          failure: 'integrity_failed',
          fingerprintHash: attempt.fingerprint,
          ip: input.ip,
        });
      }
      throw error;
    }
  };

  /** `POST /v1/auth/phone/start` (P1). */
  const start = async (input: PhoneStartInput): Promise<PhoneCodeSent> => {
    const sender = senderOrUnavailable();
    const fingerprint = deviceHash(input.deviceId);
    await refuseBannedDevice(deps.deviceBans, fingerprint);
    await integrityOf(input, phoneStartNonce(input.deviceId, input.e164), {
      identifierHash: sha256(input.e164),
      fingerprint,
    });
    // P-1051: by the number alone, so the answer is the same whether or not it signs anyone in.
    const country = deps.smsGate ? await deps.smsGate.country(input.e164, 'e164') : null;
    const account = await deps.store.accountByPhone(input.e164);
    // The decoy is issued exactly as a real code: same counters, cool-down and row (GAP-MOD03-37).
    const issued = await deps.otp.issue({
      purpose: 'phone_sign_in',
      channel: 'sms',
      destination: input.e164,
      userId: account?.id ?? null,
      ip: input.ip,
    });
    // The SMS leaves the request path for every number: neither the time to answer nor a
    // failing sender may tell a real number from a decoy (GAP-MOD03-37). A lost SMS is resent
    // by the member after the cool-down.
    if (account) {
      const send = () =>
        sender.send({
          to: input.e164,
          channel: 'sms',
          code: issued.code,
          purpose: 'phone_sign_in',
          locale: account.locale,
          expiresAt: issued.expiresAt,
        });
      // P-1051: the paid send is counted per country and in total; over a cap (or with the limiter
      // unanswered) no code leaves, and the member asks again after the cool-down. Off the request
      // path, as the send is, so a decoy is never told apart by a refusal.
      const gate = deps.smsGate;
      const withinCaps = async () => {
        if (!gate || country === null) return true;
        const counted = await gate.tryCount(country);
        if (counted.outcome === 'allowed') return true;
        deps.logger.warn('phone sign-in code not sent: SMS cap', {
          challengeId: issued.challengeId,
          outcome: counted.outcome,
        });
        return false;
      };
      // Without a signal or a gate the code leaves at once, exactly as before either existed.
      const sending =
        deps.simSwap || gate
          ? (deps.simSwap ? mayReceiveCode(account, issued.challengeId) : Promise.resolve(true))
              .then((ok) => (ok ? withinCaps() : false))
              .then((ok) => (ok ? send() : undefined))
          : send();
      void sending.catch((error: unknown) => {
        deps.logger.error('phone sign-in code not sent', {
          challengeId: issued.challengeId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return {
      challengeId: issued.challengeId,
      destinationHint: issued.hint,
      resendAt: issued.resendAt,
      expiresAt: issued.expiresAt,
    };
  };

  /** `POST /v1/auth/phone/verify` (P1, then the session; GAP-MOD03-38). */
  const verify = async (input: PhoneVerifyInput): Promise<SignInOutcome> => {
    senderOrUnavailable();
    const fingerprint = deviceHash(input.deviceId);
    await refuseBannedDevice(deps.deviceBans, fingerprint);
    const integrity = await integrityOf(
      input,
      phoneVerifyNonce(input.deviceId, input.challengeId),
      { identifierHash: sha256(input.challengeId), fingerprint },
    );
    const challenge = await deps.otp.verifyChallenge({
      purpose: 'phone_sign_in',
      channel: 'sms',
      challengeId: input.challengeId,
      code: input.code,
    });
    // A decoy's code is never sent; were one guessed, nobody signs in.
    const memberId = challenge.userId;
    if (!memberId) throw new ProblemError('code_expired');
    let swapped: string | null = null;
    const outcome = await withMemberTx(deps.database, memberId, async (tx) => {
      // The number may have stopped signing in, or been replaced, since the code was sent: only
      // the member's sign-in number now, the one the code went to, signs in.
      const member = await deps.store.accountById(tx, memberId);
      if (!member || destinationHash('sms', member.e164) !== challenge.destinationHash) {
        throw new ProblemError('code_expired');
      }
      if (deps.simSwap) {
        const swap = await deps.simSwap.recentSwap(member.e164).catch((error: unknown) => {
          deps.logger.error('phone sign-in: SIM-swap signal failed at verify', {
            challengeId: challenge.id,
            error: error instanceof Error ? error.message : String(error),
          });
          throw new ProblemError('dependency_unavailable');
        });
        if (swap) {
          swapped = member.e164;
          throw new ProblemError('code_expired');
        }
      }
      return deps.signInMember(tx, {
        member,
        method: 'phone_otp',
        identifierHash: challenge.destinationHash,
        device: {
          fingerprintHash: fingerprint,
          platform: input.platform,
          integrity,
          appVersion: input.appVersion,
          ip: input.ip,
          clientKind: input.clientKind,
          model: input.details?.model ?? null,
          osVersion: input.details?.osVersion ?? null,
          city: input.details?.city ?? null,
        },
        deviceProven: { otpChallengeId: challenge.id },
      });
    }).catch(async (error: unknown) => {
      // After the rollback, so the session transaction leaves nothing behind.
      if (swapped) {
        await deps.store.markSimSwap(memberId, swapped);
        deps.logger.warn(
          'phone sign-in: SIM swap detected at verify, the number no longer signs in',
          {
            challengeId: challenge.id,
          },
        );
      }
      throw error;
    });
    await outcome.afterCommit();
    return outcome;
  };

  return {
    start,
    verify,
    /**
     * Whether phone sign-in can work here: an SMS sender is wired (GAP-MOD03-36) and nothing
     * blocks it (production without a SIM-swap vendor, GAP-MOD03-77). `GET /v1/config` publishes it
     * as `sign_in.phone`, so a client links to P1 only when it is true (GAP-MOD03-99).
     */
    offered: !blocked && Boolean(deps.sender),
  };
};

export type PhoneSignIn = ReturnType<typeof createPhoneSignIn>;
