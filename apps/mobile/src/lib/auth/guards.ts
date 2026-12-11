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
const ROUTES: Partial<Record<Destination['area'], string>> = {
  home: '/specs',
};

/**
 * The route a destination opens, or null while its screens are not built yet: sign-in
 * (MOD-03-MOB-06), onboarding (MOD-03-MOB-03 to -05), H6 and AS5 (MOD-05). The entry
 * route keeps today's first screen for those until they exist (GAP-MOD03-91).
 */
export const routeFor = (
  destination: Destination,
  links: AuthLinks = AUTH_LINKS,
): string | null => {
  // The welcome flow (A1–A5) is routed only once A5 offers a way in (`welcomeLeadsIn`).
  if (destination.area === 'welcome') return welcomeLeadsIn(links) ? welcomeRoute(1) : null;
  return ROUTES[destination.area] ?? null;
};
