import type { SCOPE_KINDS } from '@1minitman/contracts';

// Scope of a grant (`admin_user_roles.scope_kind`, `scope_value`) against a target row (MOD-01
// rule 2). A route that reads or changes one row asks `scopeAllows`; a row outside every scope
// the permission is held in answers 404, never 403, so scope cannot be probed.

export type ScopeKind = (typeof SCOPE_KINDS)[number];

export interface Scope {
  kind: ScopeKind;
  value: string | null;
}

/** What a target row offers for matching; a route fills in what its table has. */
export interface ScopeTarget {
  country?: string | null;
  city?: string | null;
  queue?: string | null;
  /** The admin who owns or is assigned the row, for `own`. */
  ownerAdminId?: string | null;
}

/** True when one of `scopes` covers `target`. No scopes: false. */
export const scopeAllows = (
  scopes: readonly Scope[],
  target: ScopeTarget,
  adminId: string,
): boolean =>
  scopes.some((scope) => {
    switch (scope.kind) {
      case 'global':
        return true;
      case 'own':
        return target.ownerAdminId === adminId;
      case 'country':
        return scope.value !== null && target.country === scope.value;
      case 'city':
        return scope.value !== null && target.city === scope.value;
      case 'queue':
        return scope.value !== null && target.queue === scope.value;
    }
  });
