import { createHash } from 'node:crypto';

/**
 * E-mail rules of sign-up (MOD-03 rules 2 and 3, [UF §6.3]).
 */

/** Rule 2: trimmed and lower-cased, as `users.email` stores it (its CHECK). */
export const normaliseEmail = (raw: string): string => raw.trim().toLowerCase();

/**
 * A plain address: one `@`, a local part of printable characters without spaces, and a domain of
 * dot-separated labels ending in a label of two or more letters. Deliverability is proven by the
 * code, not by this check.
 */
const EMAIL_SHAPE =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** True for a normalised address of the usual shape. */
export const isEmailShape = (email: string): boolean =>
  EMAIL_SHAPE.test(email) && !email.startsWith('.') && !email.includes('..');

/** The domain of a normalised address. */
export const emailDomain = (email: string): string => email.slice(email.lastIndexOf('@') + 1);

/**
 * Rule 3, the floor (GAP-MOD03-50): well-known disposable-mail providers, refused with their
 * sub-domains. Admins add more as `abuse_rules` with `applies_to` `email` (A17); this list only
 * keeps the obvious ones out when no rule exists.
 */
export const DISPOSABLE_EMAIL_DOMAINS: readonly string[] = [
  '10minutemail.com',
  '20minutemail.com',
  'discard.email',
  'dispostable.com',
  'emailondeck.com',
  'fakeinbox.com',
  'getairmail.com',
  'getnada.com',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'maildrop.cc',
  'mailinator.com',
  'mailnesia.com',
  'mintemail.com',
  'mohmal.com',
  'mytemp.email',
  'sharklasers.com',
  'spamgourmet.com',
  'temp-mail.org',
  'tempail.com',
  'tempmail.com',
  'tempmailo.com',
  'throwawaymail.com',
  'trashmail.com',
  'yopmail.com',
  'yopmail.fr',
];

const DISPOSABLE = new Set(DISPOSABLE_EMAIL_DOMAINS);

/** True when the address's domain, or a parent of it, is on the floor list. */
export const isDisposableEmail = (email: string): boolean => {
  const labels = emailDomain(email).split('.');
  for (let index = 0; index < labels.length - 1; index += 1) {
    if (DISPOSABLE.has(labels.slice(index).join('.'))) return true;
  }
  return false;
};

/**
 * The nonce the app binds into its integrity token at sign-up and sign-in (GAP-MOD03-51, interim
 * until a server-issued nonce comes with the vendor adapters of GAP-MOD03-18): hex SHA-256 of
 * `${device_id}|${email}`, the address normalised.
 */
export const integrityNonce = (deviceId: string, email: string): string =>
  createHash('sha256')
    .update(`${deviceId}|${normaliseEmail(email)}`)
    .digest('hex');
