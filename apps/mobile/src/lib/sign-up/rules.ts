import { z } from 'zod';
import type { AppError } from '../errors';

/**
 * The pure rules of the e-mail sign-up screens E1–E5 and E4 (MOD-03-MOB-03; plan §3.2, §7 "Email
 * path"). The server decides every one of them; these turn its answers into the boards' states
 * and give live hints while the member types (1MM-STD-21 §1).
 */

/** The code is six digits [TR §13.2], plan rule 6; the boards say "6-digit". */
export const CODE_LENGTH = 6;

/** Sign-up has ten steps (plan §7 "Progress n/10"; the API's `FINAL_ONBOARDING_STEP`). */
export const SIGN_UP_STEPS = 10;

/**
 * The nickname's fixed ceiling and floor: the `profiles.nickname` CHECK (2–20 characters, no
 * config key; GAP-MOD03-53). Not admin-tunable, so not read from config (1MM-STD-21 §2).
 */
export const NICKNAME_MIN = 2;
export const NICKNAME_MAX = 20;

/** Characters as people see them: code points, as the API and `char_length()` count. */
export const charCount = (value: string): number => Array.from(value).length;

/**
 * `auth.password_min_length` (public config, P-0714): the minimum E5 draws and checks before the
 * server does (GAP-MOD03-93). Unknown or not a sane number, E5 skips the rule and the API's
 * `too_short` answers instead (1MM-STD-21 §1 rule 4).
 */
export const PasswordMinLengthSchema = z.number().int().min(1).max(256).nullable();

/** Whole seconds from `now` until an ISO time; 0 once it has passed or when it can't be read. */
export const secondsUntil = (iso: string | null, now: number): number => {
  if (!iso) return 0;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 0 : Math.max(0, Math.ceil((at - now) / 1000));
};

/** A countdown as the boards draw it: "0:48", "1:05", "15:00". */
export const formatCountdown = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};

/**
 * The code's lifetime in whole minutes, from the `expires_at` the API answered at `sentAt`
 * (`otp.ttl_minutes`). Rounded, so a second lost on the way still reads "10"; never under 1.
 */
export const lifetimeMinutes = (expiresAt: string, sentAt: number): number =>
  Math.max(1, Math.round(secondsUntil(expiresAt, sentAt) / 60));

/** The first field code the API gave for `path`, if any. */
export const fieldCode = (error: AppError, path: string): string | null =>
  error.fields.find((field) => field.path === path)?.code ?? null;

/** The shape check STD-21 §6 allows for an e-mail: one `@`, a domain with a dot, ≤ 254. */
export const looksLikeEmail = (value: string): boolean => {
  const email = value.trim();
  if (email.length < 3 || email.length > 254) return false;
  const parts = email.split('@');
  return parts.length === 2 && parts[0] !== '' && /^[^\s.]+(\.[^\s.]+)+$/.test(parts[1] ?? '');
};

export type EmailRefusal = 'temporary' | 'invalid' | 'other';

/** E1: `email/start`'s 422s by field code; anything else is shown by the error module. */
export const emailRefusal = (error: AppError): EmailRefusal => {
  if (error.reason !== 'validation') return 'other';
  const code = fieldCode(error, 'email');
  if (code === 'disposable_email') return 'temporary';
  return code === 'invalid_format' ? 'invalid' : 'other';
};

export type CodeRefusal =
  | { kind: 'wrong'; triesLeft: number | null }
  | { kind: 'locked'; until: string | null }
  | { kind: 'other' };

/** E2: `email/verify`'s refusals (422 `code_wrong` with `tries_left`, 423 `locked` with `until`). */
export const codeRefusal = (error: AppError): CodeRefusal => {
  if (error.reason === 'code_wrong') return { kind: 'wrong', triesLeft: error.triesLeft };
  if (error.reason === 'locked') return { kind: 'locked', until: error.until };
  return { kind: 'other' };
};

/**
 * E2 Resend: when another code may be asked for, after a `cooldown` (`until`) or `rate_limited`
 * (`retry_after_seconds`) answer; null for any other refusal.
 */
export const resendAfterRefusal = (error: AppError, now: number): string | null => {
  if (error.reason === 'cooldown' && error.until) return error.until;
  if (error.reason === 'rate_limited' && error.retryAfterSeconds !== null) {
    return new Date(now + error.retryAfterSeconds * 1000).toISOString();
  }
  return null;
};

export type NameRefusal = 'reserved' | 'letters' | 'other';

/**
 * E3: the first name's 422 codes. `reserved` and an admin rule's `not_allowed` are the board's
 * "blocked name"; `contact_details` and `invalid_format` are its letters message.
 */
export const nameRefusal = (error: AppError): NameRefusal => {
  if (error.reason !== 'validation') return 'other';
  const code = fieldCode(error, 'first_name');
  if (code === 'reserved' || code === 'not_allowed') return 'reserved';
  if (code === 'contact_details' || code === 'invalid_format') return 'letters';
  return 'other';
};

export type PasswordRefusal = 'breached' | 'too_short' | 'other';

/** E5: the password's 422 codes (`too_short`, `breached`; plan rule 5). */
export const passwordRefusal = (error: AppError): PasswordRefusal => {
  if (error.reason !== 'validation') return 'other';
  const code = fieldCode(error, 'password');
  if (code === 'breached' || code === 'too_short') return code;
  return 'other';
};

export type PasswordStrength = 'too_weak' | 'weak' | 'good' | 'strong';

/**
 * E5's meter, a hint only: the server checks the minimum and the breached list and nothing else
 * (plan rule 5; 1MM-STD-21 §6 "no composition rules"). Below the minimum, when it is known, is
 * "too weak"; otherwise the count of character kinds (lower, upper, digit, other) decides.
 */
export const passwordStrength = (
  password: string,
  minLength: number | null,
): PasswordStrength | null => {
  if (password === '') return null;
  if (minLength !== null && charCount(password) < minLength) return 'too_weak';
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((kind) =>
    kind.test(password),
  ).length;
  if (kinds <= 1) return 'too_weak';
  if (kinds === 2) return 'weak';
  return kinds === 3 ? 'good' : 'strong';
};

export type ContactKind = 'phone' | 'handle';

/**
 * E4's live hint: the public part of the nickname contact rule the API and the
 * `ck_profiles_nickname_contact` CHECK apply (plan §3.4 "the client mirrors the public rule"):
 * five or more digits once spaces and hyphens go is a phone number; an `@`, a link or a common
 * domain ending is the e-mail, link and handle message.
 */
export const nicknameContact = (nickname: string): ContactKind | null => {
  if (/[0-9]{5,}/.test(nickname.replace(/[\s-]/g, ''))) return 'phone';
  if (/(https?:\/\/|www\.|@|\.(com|ng|net|org)([^a-z]|$))/i.test(nickname)) return 'handle';
  return null;
};

export type NicknameRefusal = ContactKind | 'too_short' | 'too_long' | 'reserved' | 'other';

/**
 * E4: `PUT /v1/me/nickname`'s 422 codes. `contact_details` takes the message the typed value
 * matches; one only an admin rule caught gets the e-mail, link and handle message.
 */
export const nicknameRefusal = (error: AppError, nickname: string): NicknameRefusal => {
  if (error.reason !== 'validation') return 'other';
  const code = fieldCode(error, 'nickname');
  if (code === 'contact_details') return nicknameContact(nickname) ?? 'handle';
  if (code === 'too_short' || code === 'too_long') return code;
  if (code === 'reserved' || code === 'not_allowed') return 'reserved';
  return 'other';
};
