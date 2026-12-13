import type { MemberRole } from './roles';

/*
 * The photo and clip caps with their upsell target (MOD-04 plan §4.4; §4.3 rule 6; 1MM-STD-13
 * §5.1). The caps live in `role_entitlements` (`media.photos_max` 1 / 3 / 3 / 6 / 20,
 * `media.clips_max` 0 / 1 / 1 / 3 / 10 by role [TR §9]); these helpers only name the key per
 * upload kind and the screen that raises it.
 */

/** The entitlement that caps the profile slots of each slotted media kind. */
export const MEDIA_CAP_KEYS = {
  photo: 'media.photos_max',
  clip: 'media.clips_max',
} as const;
export type SlottedMediaKind = keyof typeof MEDIA_CAP_KEYS;

/**
 * Where a member at a media cap is sent (1MM-STD-13 §5.1 rule 3): an unverified member to the
 * Black Badge (`B0`, which raises both caps); a verified Free member to Premium; Premium to Gold.
 * Gold has no higher plan: `null`, and the refusal carries no upsell.
 */
export const mediaCapUpsell = (role: MemberRole): string | null => {
  switch (role) {
    case 'BASIC':
      return 'B0';
    case 'PENDING_REVIEW':
    case 'ACTIVE':
      return 'D15?plan=premium';
    case 'CLASSIC':
      return 'D15?plan=gold';
    case 'SUPER':
      return null;
  }
};
