import { AUTH_LINKS, type AuthLinks } from './links';
import { welcomeLeadsIn, welcomeRoute } from './welcome-routes';
import type { SessionMember } from '@/stores/session';

/**
 * Where the app sends a member, by account status and onboarding step (MOD-03-MOB-01; plan rule
 * 26, TR §6.1):
 *
 * - no session, or a deleted account: the welcome flow (A1);
 * - `onboarding`: back to the step they reached (`onboarding_step`, 1–10);
 * - `suspended` and `banned`: H6, the account-status screen; what such a session may do is
 *   MOD-05's;
 * - `deletion_pending`: AS5 before home (rule 26);
 * - `active` and `restricted`: home. A restricted member's limits are enforced by the server.
 */
export type Destination =
  | { area: 'welcome' }
  | { area: 'onboarding'; step: number }
  | { area: 'account_status'; screen: 'H6' }
  | { area: 'deletion_pending'; screen: 'AS5' }
  | { area: 'home' };

export const destinationFor = (member: SessionMember | null): Destination => {
  if (!member) return { area: 'welcome' };
  switch (member.status) {
    case 'onboarding':
      return { area: 'onboarding', step: member.onboarding_step };
    case 'suspended':
    case 'banned':
      return { area: 'account_status', screen: 'H6' };
    case 'deletion_pending':
      return { area: 'deletion_pending', screen: 'AS5' };
    case 'active':
    case 'restricted':
      return { area: 'home' };
    case 'deleted':
      return { area: 'welcome' };
  }
};

/** The route of each destination whose screens exist in this build. */
const ROUTES: Partial<Record<Exclude<Destination['area'], 'onboarding'>, string>> = {
  home: '/specs',
  // H6 (MOD-05-MOB-01, P-0715; GAP-MOD03-91).
  account_status: '/suspended',
  // AS5 (MOD-16-MOB-03, P-1433).
  deletion_pending: '/deletion-pending',
};

/**
 * The onboarding screen for each `onboarding_step` (the API's `ONBOARDING_STEPS`, TRX-067,
 * TRX-159): the e-mail path's E3 is step 3 and E5 step 4 (MOD-03-MOB-03). Steps 1 and 2 (E1, E2)
 * come before the account exists, so no session points at them. C1–C6 are steps 5–10
 * (MOD-03-MOB-05).
 */
const ONBOARDING_ROUTES: Partial<Record<number, string>> = {
  3: '/name',
  4: '/password',
  5: '/birthday',
  6: '/gender',
  7: '/interested-in',
  8: '/intention',
  9: '/rules',
  10: '/location',
};

/**
 * The route a destination opens, or null while its screens are not built yet; the entry route
 * keeps today's first screen for those until they exist. H6 is built (P-0715, GAP-MOD03-91) and
 * AS5 (P-1433).
 */
export const routeFor = (
  destination: Destination,
  links: AuthLinks = AUTH_LINKS,
): string | null => {
  // The welcome flow (A1–A5) is routed only once A5 offers a way in (`welcomeLeadsIn`).
  if (destination.area === 'welcome') return welcomeLeadsIn(links) ? welcomeRoute(1) : null;
  return destination.area === 'onboarding'
    ? (ONBOARDING_ROUTES[destination.step] ?? null)
    : (ROUTES[destination.area] ?? null);
};

/** Where the app goes when a destination has no screen yet: the entry route's fallback. */
export const FALLBACK_ROUTE = '/specs';
