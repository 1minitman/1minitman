import { linkFor, type AuthLinks, AUTH_LINKS } from './links';

/** The welcome flow's own screens (A1–A4, then A5; MOD-03-MOB-02). */
export const WELCOME_STEPS = 4;
export const welcomeRoute = (step: number) => `/welcome/${step}`;
export const SIGN_UP_ROUTE = '/sign-up';

/**
 * Whether the welcome flow leads anywhere: A5 needs at least one way in (e-mail, Google, Apple)
 * or the sign-in link. Until a sibling task lands one of them, the guard does not send a device
 * to the welcome flow, so nobody reaches a screen with nothing to choose.
 */
export const welcomeLeadsIn = (links: AuthLinks = AUTH_LINKS): boolean =>
  (['emailSignUp', 'google', 'apple', 'signIn'] as const).some((link) => linkFor(link, links));
