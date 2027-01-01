import type { Tx } from '@1minitman/db';
import type { RateLimitCheck } from '../../../platform/rate-limit/middleware';
import type { IntegrityVerdict } from '../domain/device';
import type { OtpChannel, OtpPurpose } from '../domain/otp';

/**
 * Ports of the credential core (MOD-03-API-01). Infrastructure implements them: PostgreSQL for
 * the challenge and lockout rows, Redis for the resend cool-down, the rate-limit policies for
 * counting, and an integrity adapter per vendor (a local one outside production).
 */

/** One `otp_challenges` row, as the service needs it. */
export interface OtpChallenge {
  id: string;
  purpose: OtpPurpose;
  channel: OtpChannel;
  userId: string | null;
  destinationHash: string;
  codeHash: string;
  expiresAt: Date;
  attempts: number;
  maxAttempts: number;
  sends: number;
  lastSentAt: Date;
  lockedUntil: Date | null;
  consumedAt: Date | null;
  createdAt: Date;
}

export interface NewOtpChallenge {
  purpose: OtpPurpose;
  channel: OtpChannel;
  userId: string | null;
  destinationHash: string;
  destinationHint: string;
  newEmail: string | null;
  codeHash: string;
  /** Set from `createdAt` by the store: the row's clock decides, so the CHECK always holds. */
  ttlMinutes: number;
  maxAttempts: number;
  deviceId: string | null;
  ip: string | null;
  /**
   * The E.164 number of a phone code, used only to record the destination's country from its dial
   * code (migration 0278, GAP-MOD18-12); never stored. Null for an e-mail code.
   */
  phone: string | null;
}

/** `account_lockouts` [SQL]: what a lock is about and why. */
export interface LockoutRecord {
  subjectKind: 'account' | 'ip' | 'device' | 'phone' | 'email';
  /** SHA-256 hex of the subject (never the address or number itself). */
  subjectHash: string;
  userId: string | null;
  reason: 'wrong_password' | 'wrong_code' | 'otp_send_limit' | 'signup_velocity' | 'risk';
  lockedUntil: Date;
}

export interface CredentialStore {
  /** The newest unconsumed challenge for this destination and purpose, or null. */
  liveChallenge(destinationHash: string, purpose: OtpPurpose): Promise<OtpChallenge | null>;
  /** The challenge with this id, used or not, or null (API-07). */
  challengeById(id: string): Promise<OtpChallenge | null>;
  createChallenge(input: NewOtpChallenge): Promise<OtpChallenge>;
  /** A new code on the same challenge: `sends + 1`, `last_sent_at = now()`, a fresh expiry. */
  resend(id: string, codeHash: string, ttlMinutes: number): Promise<OtpChallenge>;
  /**
   * Claims one try before a code is checked: `attempts + 1` in one statement, only while a try is
   * left and the challenge is unused. Returns the new count, or null when none is left (P-1446).
   */
  claimTry(id: string): Promise<number | null>;
  /** Locks the challenge until `until` (`locked_until`). */
  lockChallenge(id: string, until: Date): Promise<void>;
  /**
   * Marks it used, giving back the try the right code claimed (a right code is not counted);
   * false when it was already used (two verifies racing): only one wins.
   */
  consume(id: string): Promise<boolean>;
  /** Writes an `account_lockouts` row (DD §14: a lock is in Redis and in this table). */
  recordLockout(lock: LockoutRecord): Promise<void>;
}

/** `otp:cooldown:{destination_hash}` [DD §14]: one code per destination per `otp.resend_seconds`. */
export interface ResendCooldown {
  /** Starts the cool-down; false (and the seconds left) when one is already running. */
  start(
    destinationHash: string,
    seconds: number,
  ): Promise<{ started: true } | { started: false; remainingSeconds: number }>;
}

/** The remote-config values the core reads (MOD-02; seeded keys, validated on read). */
export interface CredentialConfig {
  /** `auth.password_min_length`. */
  passwordMinLength(): Promise<number>;
  /** `otp.ttl_minutes`, at most 10; on `tx` when the caller has a transaction open (P-1411). */
  otpTtlMinutes(tx?: Tx): Promise<number>;
  /** `otp.resend_seconds`. */
  otpResendSeconds(): Promise<number>;
  /** P-1050: `login.wrong_password_delay_ms`; absent (test fakes), no wait. */
  wrongPasswordDelayMs?(): Promise<number>;
}

/** Counting through `rate_limit_policies` (`checkRateLimit`), and reading a running lock. */
/**
 * P-1050 (TRX-826): the bound on held sign-in answers. Past the account-wide count, one delayed
 * wrong password per account is in flight at a time (the slot); an address that has had a wrong
 * password past the count is marked for the count's window. Redis in production; a failure reads
 * as no slot and no mark (the throttle only slows, it never refuses on its own failure).
 */
/**
 * The account's slot for one held answer: taken (with the token that releases it), busy (another
 * request holds it), or unavailable (the store cannot answer: nobody waits, nobody is refused).
 */
export type ThrottleSlot =
  { kind: 'taken'; token: string } | { kind: 'busy' } | { kind: 'unavailable' };

export interface WrongPasswordThrottle {
  /** Takes the account's slot for `ms`. */
  take(accountHash: string, ms: number): Promise<ThrottleSlot>;
  /** Frees the slot only while it still holds this token (a slot that expired and was retaken is left). */
  release(accountHash: string, token: string): Promise<void>;
  held(accountHash: string): Promise<boolean>;
  mark(pairHash: string, seconds: number): Promise<void>;
  marked(pairHash: string): Promise<boolean>;
}

export interface PolicyCounter {
  hit(policyKey: string, subject: string): Promise<RateLimitCheck>;
  /** Seconds left on `lock:{policy}:{subject}`, 0 when none. */
  lockRemaining(policyKey: string, subject: string): Promise<number>;
  /** The policy's `max_requests`, or null when the row is missing or inactive. */
  maxRequests(policyKey: string): number | null;
}

/** Hashes and checks a code (Argon2id, like a password: GAP-MOD03-19). */
export interface CodeHasher {
  hash(code: string): Promise<string>;
  verify(code: string, hash: string): Promise<boolean>;
}

/** Play Integrity / App Attest (rule 10). A local adapter outside production. */
export interface IntegrityVerifier {
  verify(input: {
    platform: 'ios' | 'android' | 'web';
    token: string | null;
    nonce: string;
  }): Promise<IntegrityVerdict>;
}

/**
 * Emails a one-time code: N39 "Your code" (0023, TRX-059) through the notification outbox, the code
 * sealed (P-0977; GAP-MOD03-24). Absent (no field key), a flow that needs it answers 503 for every
 * address alike.
 */
export interface CodeEmailSender {
  send(input: {
    to: string;
    code: string;
    purpose: OtpPurpose;
    locale: 'en' | 'pcm' | 'fr';
    expiresAt: Date;
    /** The code's challenge (`otp_challenges.id`): the sealed code is bound to it (P-0977). */
    challengeId: string;
    /** The member it goes to; absent for an address with no account yet (e-mail sign-up). */
    memberId?: string | null;
  }): Promise<void>;
}
