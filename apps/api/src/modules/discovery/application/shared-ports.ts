// Ports the discovery routes share (MOD-07). MOD-07-API-04 (P-0430) adds `RestrictionCheck`;
// P-0428 (the deck) adds `CardPhotoSigner` and `SpecConsent` here.

/** `account_restrictions.scope` values, as the `ck_restr_scope` CHECK allows them. */
export type RestrictionScope =
  'new_conversations' | 'direct_specs' | 'group_posts' | 'discovery' | 'spotlight';

/** Whether the member has a live restriction whose scope contains `scope`. */
export interface RestrictionCheck {
  restrictedFrom(memberId: string, scope: RestrictionScope): Promise<boolean>;
}
