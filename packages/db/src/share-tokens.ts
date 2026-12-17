import { createHash, randomBytes } from 'node:crypto';

// LG5's share tokens (MOD-13-API-06, P-0577; rule 16; TRX-362). A token is 32 random bytes,
// base64url (43 characters, no padding). Only its SHA-256 is stored (`meetup_shares.token_hash`):
// the sender job mints a token when it sends a message and forgets it; the public read hashes
// what the link carries. Never logged (rule 28).

/** The text form of a token: 43 base64url characters. */
export const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** SHA-256 of the token's 32 bytes, or null for text that is not a token. */
export const shareTokenHash = (token: string): Buffer | null => {
  if (!SHARE_TOKEN_PATTERN.test(token)) return null;
  const bytes = Buffer.from(token, 'base64url');
  if (bytes.length !== 32) return null;
  return createHash('sha256').update(bytes).digest();
};

/** A new token and its hash, for the sender job (MOD-13-WRK-03). */
export const mintShareToken = (): { token: string; hash: Buffer } => {
  const bytes = randomBytes(32);
  return {
    token: bytes.toString('base64url'),
    hash: createHash('sha256').update(bytes).digest(),
  };
};
