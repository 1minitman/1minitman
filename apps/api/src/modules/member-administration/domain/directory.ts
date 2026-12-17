// The member directory (MOD-05-API-02, P-0396; MOD-05 plan §3.1 A09, §4.1; TRX-026, TRX-211).
// Pure: what a query asks for, how the admin's scopes narrow it, and what one row shows. No
// contact details ever (rule 3; GAP-MOD05-08): the directory and its export carry none.

export type AccountStatus =
  'onboarding' | 'active' | 'restricted' | 'suspended' | 'banned' | 'deletion_pending' | 'deleted';
export type MemberRole = 'BASIC' | 'PENDING_REVIEW' | 'ACTIVE' | 'CLASSIC' | 'SUPER';
export type Plan = 'free' | 'premium' | 'gold';
export type SignupPath = 'email' | 'google' | 'apple';
export type Gender = 'man' | 'woman';
export type Intention = 'long_term' | 'long_open_short' | 'short_term' | 'friends' | 'figuring_out';
export type RestrictionKind = 'restricted' | 'suspended' | 'banned';

/** The A09 filters, as the route parsed them. Every list is "any of". */
export interface DirectoryFilters {
  status?: AccountStatus[];
  role?: MemberRole[];
  plan?: Plan[];
  verified?: boolean;
  country?: string[];
  city?: number[];
  signupPath?: SignupPath[];
  onboardingStep?: number[];
  signedUpFrom?: Date;
  signedUpTo?: Date;
  lastActiveFrom?: Date;
  lastActiveTo?: Date;
  /** A live restriction of one of these kinds. */
  restriction?: RestrictionKind[];
  /** At least one report against the member still open (open, triaged or in review). */
  openReports?: boolean;
  deletionPending?: boolean;
  gender?: Gender[];
  intention?: Intention[];
}

/** How `q` is matched. An email or a phone is an identifier search (rule 4, audited masked). */
export type DirectorySearch =
  | { kind: 'email'; value: string }
  | { kind: 'phone'; value: string }
  | { kind: 'id'; value: string }
  | { kind: 'nickname'; value: string };

/** The last 8 characters of a member id, as the directory shows it. */
const ID_SUFFIX = /^[0-9a-f]{8}$/;

/**
 * `q` as a search: a full email or E.164 phone (`identifier`, from the masking library) is an
 * identifier search; eight hex characters match the id's last 8; anything else is a nickname
 * prefix. Empty or blank: no search.
 */
export const searchOf = (
  q: string | undefined,
  identifier: (q: string) => { kind: 'email' | 'phone'; value: string } | null,
): DirectorySearch | null => {
  const trimmed = q?.trim() ?? '';
  if (trimmed.length === 0) return null;
  const found = identifier(trimmed);
  if (found) return found;
  const lower = trimmed.toLowerCase();
  if (ID_SUFFIX.test(lower)) return { kind: 'id', value: lower };
  return { kind: 'nickname', value: lower };
};

/** A grant's scope (`admin_user_roles.scope_kind`, `scope_value`). */
export interface Scope {
  kind: 'global' | 'own' | 'country' | 'city' | 'queue';
  value: string | null;
}

/**
 * What the admin's scopes for `users.read` let the directory show (MOD-01 rule 2): everything
 * under a global scope; else the union of the countries and cities named. `own` and `queue` name
 * no member. No usable scope: nothing (the query returns no rows, never every row).
 */
export type DirectoryScope =
  { kind: 'all' } | { kind: 'some'; countries: string[]; cities: number[] } | { kind: 'none' };

export const directoryScope = (scopes: readonly Scope[]): DirectoryScope => {
  if (scopes.some((scope) => scope.kind === 'global')) return { kind: 'all' };
  const countries = [
    ...new Set(
      scopes.flatMap((scope) =>
        scope.kind === 'country' && scope.value ? [scope.value.toUpperCase()] : [],
      ),
    ),
  ];
  const cities = [
    ...new Set(
      scopes.flatMap((scope) => {
        if (scope.kind !== 'city' || !scope.value) return [];
        const id = Number(scope.value);
        return Number.isInteger(id) && id > 0 ? [id] : [];
      }),
    ),
  ];
  return countries.length + cities.length > 0
    ? { kind: 'some', countries, cities }
    : { kind: 'none' };
};
