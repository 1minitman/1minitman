/**
 * Where the sign-in screens' links go, for the destinations other tasks build (MOD-03-MOB-06):
 * A5 Create an account (MOD-03-MOB-02), R1 Forgot and Reset password, P1 phone, S1 Google and Apple
 * (MOD-03-MOB-07), PM6 Secure your account (MOD-03-MOB-08) and H1 help (MOD-05). A screen shows a link only while its route is
 * listed here, so nothing leads to a screen that does not exist; each task adds its own entry.
 */
export type AuthLink =
  'signUp' | 'forgot' | 'phone' | 'google' | 'apple' | 'secureAccount' | 'help';

export const AUTH_LINKS: Partial<Record<AuthLink, string>> = {};

/** The route a link opens, or null while its screen is not built yet. */
export const linkFor = (link: AuthLink, links: Partial<Record<AuthLink, string>> = AUTH_LINKS) =>
  links[link] ?? null;
