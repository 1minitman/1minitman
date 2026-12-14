// The spec profile (D4) and hiding (MOD-07-API-05, P-0431; rules 18 and 22; TRX-235).

/** Rule 18 (TRX-235 Q1): a full profile needs the Black Badge, so ACTIVE or a paid tier. */
export const FULL_PROFILE_ROLES: readonly string[] = ['ACTIVE', 'CLASSIC', 'SUPER'];

export const canOpenFullProfile = (role: string): boolean => FULL_PROFILE_ROLES.includes(role);

/**
 * Rule 14 for a direct open (TRX-235 Q4): an Incognito member is seen only by people they liked or
 * with whom they have a live match; anyone else gets 404, as for a hidden member.
 */
export const incognitoAllows = (incognito: boolean, likedViewerOrMatched: boolean): boolean =>
  !incognito || likedViewerOrMatched;
