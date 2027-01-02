import { ProblemError } from '../../../platform/errors';
import {
  canResendOn,
  destinationHash,
  destinationHint,
  destinationKind,
  generateOtpCode,
  isOtpCodeShape,
  OTP_MAX_TTL_MINUTES,
  verifyPolicyKey,
  type OtpChannel,
  type OtpPurpose,
} from '../domain/otp';
import type {
  CodeHasher,
  CredentialConfig,
  CredentialStore,
  OtpChallenge,
  PolicyCounter,
  ResendCooldown,
} from './credential-ports';

/**
 * The OTP service (MOD-03-API-01; rules 6 and 7, [TR §13.2], [DD §14]). It issues a code, holds the
 * resend cool-down, counts sends and wrong codes through the rate-limit policies, locks, and
 * consumes. It does not send: the caller hands the code to the notification outbox (templates are
 * GAP-MOD03-07), so a failed send never leaves a used code behind.
 */

export interface OtpServiceDeps {
  store: CredentialStore;
  cooldown: ResendCooldown;
  config: CredentialConfig;
  counter: PolicyCounter;
  hasher: CodeHasher;
  now?: () => Date;
  generate?: () => string;
}

export interface IssueOtpInput {
  purpose: OtpPurpose;
  channel: OtpChannel;
  /** The address or number the code goes to, as typed. */
  destination: string;
  userId?: string | null;
  newEmail?: string | null;
  deviceId?: string | null;
  ip?: string | null;
}

export interface IssuedOtp {
  challengeId: string;
  /** The plain code, for the outbox only; never logged, never stored. */
  code: string;
  hint: string;
  expiresAt: Date;
  /** When the member may ask for another code (`otp.resend_seconds`). */
  resendAt: Date;
}

export interface VerifyOtpInput {
  purpose: OtpPurpose;
  channel: OtpChannel;
  destination: string;
  code: string;
}

/**
 * The policy that counts sends: `otp.send` to a number (rule 6), `otp.send.email` to an address
 * (GAP-MOD03-15, migration 0021). Until a row exists the platform logs it and counts nothing; the
 * challenge's own `sends` cap (5) still holds.
 */
const sendPolicyKey = (channel: OtpChannel) =>
  destinationKind(channel) === 'phone' ? 'otp.send' : 'otp.send.email';

const iso = (date: Date) => date.toISOString();

export const createOtpService = (deps: OtpServiceDeps) => {
  const now = deps.now ?? (() => new Date());
  const generate = deps.generate ?? generateOtpCode;

  /** 423 `locked` with `until`, from seconds left. */
  const lockedFor = (seconds: number) =>
    new ProblemError('locked', { until: iso(new Date(now().getTime() + seconds * 1000)) });

  /**
   * P-1050 (TRX-826): wrong codes are counted, and locked, per code (the destination and the
   * challenge), not per destination: a stranger guessing at a code that went to someone else can
   * lock that code only, and the owner gets a working one through a fresh start, itself bounded
   * by the send policy (`otp.send`, `otp.send.email`) and the resend cool-down.
   */
  const codeSubject = (destination: string, challengeId: string) => `${destination}:${challengeId}`;

  /** Refuses while a wrong-code lock runs for this code. */
  const assertNotLocked = async (channel: OtpChannel, subject: string) => {
    const seconds = await deps.counter.lockRemaining(verifyPolicyKey(channel), subject);
    if (seconds > 0) throw lockedFor(seconds);
  };

  const issue = async (input: IssueOtpInput): Promise<IssuedOtp> => {
    const ttlMinutes = await deps.config.otpTtlMinutes();
    const resendSeconds = await deps.config.otpResendSeconds();
    if (ttlMinutes > OTP_MAX_TTL_MINUTES) throw new ProblemError('dependency_unavailable');
    const subject = destinationHash(input.channel, input.destination);

    // One code per destination per otp.resend_seconds (rule 6), across purposes.
    const cooldown = await deps.cooldown.start(subject, resendSeconds);
    if (!cooldown.started) {
      throw new ProblemError('cooldown', {
        until: iso(new Date(now().getTime() + cooldown.remainingSeconds * 1000)),
      });
    }

    // At most 5 sends an hour to a destination (rule 6; the numbers come from the policy row).
    const sent = await deps.counter.hit(sendPolicyKey(input.channel), subject);
    if (sent.outcome === 'limited' || sent.outcome === 'locked') {
      throw new ProblemError('rate_limited', { retry_after_seconds: sent.retryAfterSeconds });
    }
    if (sent.outcome === 'unavailable' && sent.refuse) {
      throw new ProblemError('dependency_unavailable');
    }

    const code = generate();
    const codeHash = await deps.hasher.hash(code);
    const live = await deps.store.liveChallenge(subject, input.purpose);
    let challenge: OtpChallenge;
    // A resend reuses the live challenge only on the same channel: SMS, WhatsApp and voice share
    // a number, and a code is checked on the channel it was sent by.
    if (
      live &&
      live.channel === input.channel &&
      live.lockedUntil === null &&
      canResendOn(live, now(), resendSeconds)
    ) {
      challenge = await deps.store.resend(live.id, codeHash, ttlMinutes);
    } else {
      const maxAttempts = deps.counter.maxRequests(verifyPolicyKey(input.channel));
      if (maxAttempts === null) throw new ProblemError('dependency_unavailable');
      challenge = await deps.store.createChallenge({
        purpose: input.purpose,
        channel: input.channel,
        userId: input.userId ?? null,
        destinationHash: subject,
        destinationHint: destinationHint(input.channel, input.destination),
        newEmail: input.newEmail ?? null,
        codeHash,
        ttlMinutes,
        maxAttempts,
        deviceId: input.deviceId ?? null,
        ip: input.ip ?? null,
        phone: input.channel === 'email' ? null : input.destination,
      });
    }
    return {
      challengeId: challenge.id,
      code,
      hint: destinationHint(input.channel, input.destination),
      expiresAt: challenge.expiresAt,
      resendAt: new Date(challenge.lastSentAt.getTime() + resendSeconds * 1000),
    };
  };

  /**
   * Checks a code. Right: the challenge is consumed and returned (its `userId` says whose it is).
   * Wrong: 422 `code_wrong` with `tries_left`, and the try that spends the last one starts the
   * policy's lock (423 `locked`), written to Redis and to `account_lockouts`. No live challenge,
   * or an expired one: 410 `code_expired`.
   */
  const verify = async (input: VerifyOtpInput): Promise<OtpChallenge> => {
    const subject = destinationHash(input.channel, input.destination);
    const challenge = await deps.store.liveChallenge(subject, input.purpose);
    if (challenge) await assertNotLocked(input.channel, codeSubject(subject, challenge.id));
    return checkCode(challenge, input.channel, subject, input.code);
  };

  /**
   * As `verify`, for a challenge named by its id (API-07, GAP-MOD03-40): the client holds the
   * `challenge_id` from `start`, not the destination. A challenge of another purpose or channel,
   * a used one, or none is 410 `code_expired`; the lock is the destination's, as in `verify`.
   */
  const verifyChallenge = async (input: {
    purpose: OtpPurpose;
    channel: OtpChannel;
    challengeId: string;
    code: string;
  }): Promise<OtpChallenge> => {
    const challenge = await deps.store.challengeById(input.challengeId);
    if (!challenge || challenge.purpose !== input.purpose || challenge.consumedAt !== null) {
      throw new ProblemError('code_expired');
    }
    await assertNotLocked(input.channel, codeSubject(challenge.destinationHash, challenge.id));
    return checkCode(challenge, input.channel, challenge.destinationHash, input.code);
  };

  /** The checks shared by both: live, not locked, then the code itself. */
  const checkCode = async (
    challenge: OtpChallenge | null,
    channel: OtpChannel,
    subject: string,
    code: string,
  ): Promise<OtpChallenge> => {
    if (!challenge || challenge.channel !== channel || challenge.expiresAt <= now()) {
      throw new ProblemError('code_expired');
    }
    if (challenge.lockedUntil !== null && challenge.lockedUntil > now()) {
      throw new ProblemError('locked', { until: iso(challenge.lockedUntil) });
    }
    // P-1446: a try is claimed before the code is checked, so each check holds its own count.
    const attempts = await deps.store.claimTry(challenge.id);
    if (attempts === null) return spent(channel, subject, challenge);
    if (isOtpCodeShape(code) && (await deps.hasher.verify(code, challenge.codeHash))) {
      if (!(await deps.store.consume(challenge.id))) throw new ProblemError('code_expired');
      return challenge;
    }
    return wrongCode(channel, subject, challenge, attempts);
  };

  /** No try left: the lock already written, or else the lock a last wrong code starts. */
  const spent = async (
    channel: OtpChannel,
    subject: string,
    challenge: OtpChallenge,
  ): Promise<never> => {
    const current = await deps.store.challengeById(challenge.id);
    if (!current || current.consumedAt !== null) throw new ProblemError('code_expired');
    if (current.lockedUntil !== null && current.lockedUntil > now()) {
      throw new ProblemError('locked', { until: iso(current.lockedUntil) });
    }
    return wrongCode(channel, subject, current, current.maxAttempts);
  };

  const wrongCode = async (
    channel: OtpChannel,
    subject: string,
    challenge: OtpChallenge,
    attempts: number,
  ): Promise<never> => {
    const policyKey = verifyPolicyKey(channel);
    const counter = codeSubject(subject, challenge.id);
    let counted = await deps.counter.hit(policyKey, counter);
    // The try that uses the last allowance starts the lock (rule 7: 3 tries then the lock).
    if (counted.outcome === 'allowed' && counted.remaining === 0) {
      counted = await deps.counter.hit(policyKey, counter);
    }
    if (counted.outcome === 'unavailable' && counted.refuse) {
      throw new ProblemError('dependency_unavailable');
    }
    const lockSeconds =
      counted.outcome === 'locked'
        ? counted.retryAfterSeconds
        : attempts >= challenge.maxAttempts && counted.outcome !== 'skipped'
          ? (counted.policy.lockoutSeconds ?? 0)
          : 0;
    if (lockSeconds > 0) {
      const until = new Date(now().getTime() + lockSeconds * 1000);
      await deps.store.lockChallenge(challenge.id, until);
      await deps.store.recordLockout({
        subjectKind: destinationKind(channel),
        subjectHash: subject,
        userId: challenge.userId,
        reason: 'wrong_code',
        lockedUntil: until,
      });
      throw new ProblemError('locked', { until: iso(until) });
    }
    throw new ProblemError('code_wrong', {
      tries_left: Math.max(0, challenge.maxAttempts - attempts),
    });
  };

  return { issue, verify, verifyChallenge };
};

export type OtpService = ReturnType<typeof createOtpService>;
