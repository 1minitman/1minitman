import { createHash, randomInt } from 'node:crypto';

/**
 * One-time codes (MOD-03 rules 6 and 7, [TR §13.2], [SQL] `otp_challenges`). Pure rules: the code,
 * its shape, which rate-limit policy counts wrong codes on a channel, the destination as it is
 * hashed, and when a challenge expires.
 */

/** `otp_channel_t` [SQL]. */
export type OtpChannel = 'sms' | 'whatsapp' | 'voice' | 'email';

/** `otp_purpose_t` [SQL]. */
export type OtpPurpose =
  | 'signup_email'
  | 'email_change'
  | 'new_device'
  | 'password_reset'
  | 'phone_verify'
  | 'phone_sign_in'
  | 'link_provider'
  | 'reauth'
  | 'waitlist_confirm'
  | 'offer_claim';

/** Codes are six digits (rule 6). */
export const OTP_CODE_LENGTH = 6;

/** The table refuses a challenge that lives longer than this ([SQL] `otp_challenges` CHECK). */
export const OTP_MAX_TTL_MINUTES = 10;

/** The table refuses more sends than this on one challenge ([SQL] `otp_challenges` CHECK). */
export const OTP_MAX_SENDS = 5;

/** A fresh code, uniformly drawn, with leading zeros kept. */
export const generateOtpCode = (draw: (max: number) => number = randomInt): string =>
  String(draw(10 ** OTP_CODE_LENGTH)).padStart(OTP_CODE_LENGTH, '0');

/**
 * True when the text a member typed can be a code at all. Anything else is never compared with the
 * hash, and still counts as a wrong try (it is a guess like any other).
 */
export const isOtpCodeShape = (code: string): boolean => /^[0-9]{6}$/.test(code);

/** The destination kind a channel sends to. */
export const destinationKind = (channel: OtpChannel): 'email' | 'phone' =>
  channel === 'email' ? 'email' : 'phone';

/**
 * The policy that counts wrong codes (rule 7): by SMS, WhatsApp or voice 3 tries then a 30-minute
 * lock (`otp.verify.sms`, phone scope); by e-mail 5 tries then a 15-minute wait (`otp.verify.email`).
 * Tries, window and lock length come from `rate_limit_policies`, never from here.
 */
export const verifyPolicyKey = (channel: OtpChannel): 'otp.verify.sms' | 'otp.verify.email' =>
  channel === 'email' ? 'otp.verify.email' : 'otp.verify.sms';

/**
 * P-1051 (TRX-827): every code check from one address, all flows together (password reset, e-mail
 * sign-up, phone sign-in, new device), counted on the route before the body is read, beside the
 * per-code and per-destination counts above.
 */
export const OTP_VERIFY_IP_POLICY = 'otp.verify.ip';

/**
 * The destination as it is compared and hashed: trimmed; an address lower-cased; a number without
 * spaces, dashes or parentheses. The same normalisation the rate limiter applies, so the hash
 * stored on the challenge is the subject its policies count.
 */
export const normaliseDestination = (channel: OtpChannel, destination: string): string => {
  let value = destination.trim();
  if (channel === 'email') value = value.toLowerCase();
  else value = value.replace(/[\s\-()]/g, '');
  return value;
};

/** SHA-256 of the normalised destination, hex: the rate-limit subject and `destination_hash`. */
export const destinationHash = (channel: OtpChannel, destination: string): string =>
  createHash('sha256').update(normaliseDestination(channel, destination)).digest('hex');

/** What the member is shown of the destination: `a•••@example.com`, `•••• 4321`. */
export const destinationHint = (channel: OtpChannel, destination: string): string => {
  const value = normaliseDestination(channel, destination);
  if (channel === 'email') {
    const [local = '', domain = ''] = value.split('@');
    return `${local.slice(0, 1)}•••@${domain}`;
  }
  return `•••• ${value.slice(-4)}`;
};

/**
 * When a code sent at `sentAt` stops working: `otp.ttl_minutes` after sending, never past the
 * challenge's own ten-minute life (the table's CHECK).
 */
export const codeExpiry = (createdAt: Date, sentAt: Date, ttlMinutes: number): Date => {
  const ceiling = createdAt.getTime() + OTP_MAX_TTL_MINUTES * 60_000;
  return new Date(Math.min(sentAt.getTime() + ttlMinutes * 60_000, ceiling));
};

/**
 * Whether a live challenge can carry another send: it has sends left, and a new code would still
 * have `resendSeconds` to live inside the challenge's ten minutes. Otherwise a new challenge starts.
 */
export const canResendOn = (
  challenge: { createdAt: Date; sends: number },
  now: Date,
  resendSeconds: number,
): boolean =>
  challenge.sends < OTP_MAX_SENDS &&
  challenge.createdAt.getTime() + OTP_MAX_TTL_MINUTES * 60_000 - now.getTime() >
    resendSeconds * 1000;
