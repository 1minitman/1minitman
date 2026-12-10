import { createHash } from 'node:crypto';

/**
 * The stored form of a closed-beta invite code (`beta_invites.code_hash`; GAP-MOD03-58,
 * coordinator 9 Dec 2026): hex SHA-256 of the code trimmed and upper-cased. The codes are random,
 * so no key is needed. Whoever issues codes (`waitlist.invite`) and the sign-up that redeems them
 * (`MOD-03-API-03c`, `redeem_beta_invite()`) both hash through this one function.
 */
export const betaInviteCodeHash = (code: string): string =>
  createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
