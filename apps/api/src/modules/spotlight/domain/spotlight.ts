// MOD-07-API-08 (P-0434, TRX-244): Spotlight's member and admin rules (MOD-07 plan §4.1, rule 23).
// Turns are planned, started and closed by the worker (MOD-07-WRK-02); a member reads the live or
// next turn and sets the opt-out; an admin skips or cancels a turn that is still `scheduled`.

/** The Black Badge upsell (1MM-STD-13 §5.1), for an unverified Free member. */
export const SPOTLIGHT_BLACK_BADGE_UPSELL = 'B0';
/** The Premium plan upsell, for a verified Free member (MF6). */
export const SPOTLIGHT_PREMIUM_UPSELL = 'D15?plan=premium';
/** The entitlement that makes a tier paid for Spotlight: turns per week above 0. */
export const SPOTLIGHT_ENTITLEMENT = 'spotlight.turns_per_week';
export const SPOTLIGHT_PERMISSION = 'spotlight.manage';

export const spotlightUpsell = (isVerified: boolean): string =>
  isVerified ? SPOTLIGHT_PREMIUM_UPSELL : SPOTLIGHT_BLACK_BADGE_UPSELL;

/** The two admin changes, each only from `scheduled` (MOD-07 plan §4.1, A24). */
export const ADMIN_TURN_CHANGES = { skip: 'skipped', cancel: 'cancelled' } as const;
export type AdminTurnChange = keyof typeof ADMIN_TURN_CHANGES;

/** `spotlight.turn.skip`, `spotlight.turn.cancel`. */
export const turnAuditAction = (change: AdminTurnChange): string => `spotlight.turn.${change}`;
