import { Buffer } from 'node:buffer';

// Google and Apple id tokens as the module sees them (MOD-03-API-06a, rule 16). The adapter in
// `infrastructure/provider-tokens.ts` verifies them.

export type OAuthProvider = 'google' | 'apple';

/** What a verified token says about the person. */
export interface ProviderIdentity {
  provider: OAuthProvider;
  sub: string;
  email: string | null;
  emailVerified: boolean;
  /** Apple's private-relay address: such an email matches by `sub` only (rule 16). */
  isPrivateRelay: boolean;
  /** Google's name claims (G2 prefills them); Apple puts no name in the token. */
  givenName: string | null;
  familyName: string | null;
  /** Seconds since the epoch: how long the nonce must stay spent. */
  expiresAt: number;
}

/** The token is not one this API accepts: 401 `provider_token_invalid`. */
export class ProviderTokenInvalid extends Error {
  constructor(readonly reason: string) {
    super(`provider token invalid: ${reason}`);
    this.name = 'ProviderTokenInvalid';
  }
}

/** The provider's keys could not be had: 502 `provider_error`. */
export class ProviderUnavailable extends Error {
  constructor(readonly reason: string) {
    super(`provider unavailable: ${reason}`);
    this.name = 'ProviderUnavailable';
  }
}

const claimsOf = (idToken: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

/**
 * The `sub` of a token that could not be verified, read without checking anything, for the
 * `login_attempts` row of a `provider_error` only (its `identifier_hash` is required). Never
 * used to find or sign in a member. Null when the token has no readable `sub`.
 */
export const unverifiedSubject = (idToken: string): string | null => {
  const sub = claimsOf(idToken)?.sub;
  return typeof sub === 'string' && sub !== '' ? sub : null;
};
