import { STRENGTH_ELEMENTS } from '@1minitman/contracts';
import type { Me } from './settings';

/**
 * D14 My profile (MOD-04-MOB-01, P-0663): what the screen derives from `GET /v1/me`. The member,
 * settings and their query keys are D17's (`./settings`); nothing here calls the API.
 */

export type Tier = 'basic' | 'blackBadge' | 'premium' | 'gold';
export type StrengthElement = (typeof STRENGTH_ELEMENTS)[number];
type MediaSlot = Me['media'][number];

/**
 * The avatar ring's tier (tokens `tier.*`, brand guide section 05): unverified members are basic,
 * a verified member without a plan wears the Black Badge, CLASSIC is premium and SUPER gold.
 */
export const tierOf = (role: Me['role']): Tier => {
  switch (role) {
    case 'CLASSIC':
      return 'premium';
    case 'SUPER':
      return 'gold';
    case 'ACTIVE':
      return 'blackBadge';
    default:
      return 'basic';
  }
};

/** The main photo the member sees, once it has a signed URL; null while there is none. */
export const mainPhoto = (media: readonly MediaSlot[]): MediaSlot | null =>
  media.find((slot) => slot.is_main && slot.kind === 'photo' && slot.url !== null) ?? null;

/**
 * The hint's missing elements in the plan's order (STRENGTH_ELEMENTS). The API picks them by
 * their unearned weight (TRX-069); the screen does not order them by weight, since the weights
 * are an open owner item (GAP-MOD04-03, ruling of 18 Dec 2026).
 */
export const missingInPlanOrder = (hint: readonly StrengthElement[]): StrengthElement[] =>
  STRENGTH_ELEMENTS.filter((element) => hint.includes(element));
