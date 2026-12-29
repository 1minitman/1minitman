/**
 * Where the set-up screens' links go (MOD-03-MOB-05), by the screen each opens: A1 welcome
 * (MOD-03-MOB-02), H1 help (MOD-14), LG1–LG3 the legal pages (MOD-16) and the C6 location step.
 * A screen shows a link only while its route is listed here, so nothing leads to a screen that
 * does not exist; each task adds its own entry (GAP-MOD03-91). Until A1 is built, C1·X's Close
 * goes to the entry route, which sends a member with no session to the welcome flow.
 */
export type SetUpLink = 'welcome' | 'help' | 'terms' | 'privacy' | 'guidelines' | 'location';

export type SetUpLinks = Partial<Record<SetUpLink, string>>;

export const SETUP_LINKS: SetUpLinks = {
  location: '/location',
  // LG1–LG3, read-only (P-1111, TRX-885).
  terms: '/legal/terms',
  privacy: '/legal/privacy',
  guidelines: '/legal/guidelines',
};

/** The route a link opens, or null while its screen is not built yet. */
export const setUpLinkFor = (link: SetUpLink, links: SetUpLinks = SETUP_LINKS) =>
  links[link] ?? null;

/** The entry route: it sends each member to their destination (lib/auth/guards). */
export const ENTRY_ROUTE = '/';
