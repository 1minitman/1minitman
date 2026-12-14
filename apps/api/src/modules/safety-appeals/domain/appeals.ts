import type { Scope } from '../../admin-access';

// A16 appeals as rules without a database (MOD-09-API-08, P-0494; rules 15, 24; TRX-284).

/** The case kind and queue of appeals in the shared registry (R29), worked under `appeals.decide`. */
export const APPEAL_QUEUE = 'appeal';
export const APPEALS_PERMISSION = 'appeals.decide';

/**
 * Who sees an appeal: global; a country scope its members' appeals; the appeal queue its
 * unclaimed appeals and the caller's own claims. Anything else is 404.
 */
export const appealVisible = (
  scopes: readonly Scope[],
  target: { country: string | null; claimedBy: string | null },
  adminId: string,
): boolean =>
  scopes.some((scope) => {
    switch (scope.kind) {
      case 'global':
        return true;
      case 'country':
        return scope.value !== null && target.country === scope.value;
      case 'queue':
        return (
          scope.value === APPEAL_QUEUE &&
          (target.claimedBy === null || target.claimedBy === adminId)
        );
      case 'own':
        return target.claimedBy === adminId;
      case 'city':
        return false;
    }
  });
