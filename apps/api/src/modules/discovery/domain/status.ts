import {
  PRESENCES,
  type MemberStatusSavedSchema,
  type MemberStatusSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';

// D2 status (MOD-07-API-07, P-0433; rule 24; TRX-236).

export type Presence = (typeof PRESENCES)[number];
/** Every presence, in the contract's order. */
export const PRESENCE_VALUES: readonly Presence[] = PRESENCES;
export type MemberStatus = z.infer<typeof MemberStatusSchema>;
export type MemberStatusView = z.infer<typeof MemberStatusSavedSchema>;

/** The entitlement Invisible needs [TR §9]. */
export const INVISIBLE_ENTITLEMENT = 'presence.invisible';

/** The upsell when Invisible is refused: Gold on D15. */
export const INVISIBLE_UPSELL = 'D15?plan=gold';

/**
 * The presence other members and the member's own reads see (TRX-236). A stored `invisible` from a
 * member who no longer holds `presence.invisible` (Gold ended) reads as `online`; the row is never
 * rewritten, so Invisible comes back with the entitlement. Every reader of `profiles.presence_pref`
 * goes through this.
 */
export const effectivePresence = (stored: Presence, canBeInvisible: boolean): Presence =>
  stored === 'invisible' && !canBeInvisible ? 'online' : stored;

/** The field code for a refused note: the contact-detail rule first, then any other rule. */
export const blockedNoteCode = (keys: readonly string[]): 'contact_details' | 'not_allowed' =>
  keys.includes('contact_details') ? 'contact_details' : 'not_allowed';
