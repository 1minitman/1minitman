import { createHash, randomBytes } from 'node:crypto';

// Newsletter tokens (MOD-11-API-07, P-0559; STD-11 THR-83): 32 random bytes in base64url (43
// characters), sent in the e-mail or answered once, and stored only as their SHA-256
// (`confirm_token_hash`, `manage_token_hash`, domain `sha256_hash`).

export const newToken = (): string => randomBytes(32).toString('base64url');

/** The stored form of a token: 32 bytes. */
export const tokenHash = (token: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(token, 'utf8').digest());

/** The normalised address the dedupe hash is taken of (rule 22): trimmed, lower-cased. */
export const normaliseAddress = (email: string): string => email.trim().toLowerCase();

/** `email_hash`: SHA-256 of the normalised address. */
export const addressHash = (email: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(normaliseAddress(email), 'utf8').digest());

/** `consent_text_hash`: SHA-256 of the consent text as shown. */
export const textHash = (text: string): Uint8Array =>
  new Uint8Array(createHash('sha256').update(text, 'utf8').digest());

/** A plausible address: one `@`, something either side, no spaces. Checked before anything else. */
export const looksLikeAddress = (email: string): boolean => {
  const value = normaliseAddress(email);
  const at = value.indexOf('@');
  return (
    at > 0 &&
    at === value.lastIndexOf('@') &&
    at < value.length - 1 &&
    !/\s/.test(value) &&
    value.slice(at + 1).includes('.')
  );
};
