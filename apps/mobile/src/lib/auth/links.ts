/**
 * Where the welcome flow's links go (MOD-03-MOB-02), by the screen each opens: L1 sign-in
 * (MOD-03-MOB-06), E1 e-mail sign-up (MOD-03-MOB-03), G1 Google and AP1 Apple (MOD-03-MOB-04),
 * OB2 language and LG1/LG2 the legal pages. A screen shows a link only while its route is listed
 * here, so nothing leads to a screen that does not exist; each task adds its own entry
 * (GAP-MOD03-91). The sign-in screens' own links are in `sign-in-links.ts` (MOD-03-MOB-06).
 */
export type AuthLink =
  'signIn' | 'emailSignUp' | 'google' | 'apple' | 'language' | 'terms' | 'privacy';

export type AuthLinks = Partial<Record<AuthLink, string>>;

// P-0658 (GAP-MOD03-91): the screens on develop. Google and Apple join with MOD-03-MOB-04; the
// language screen once built. LG1 and LG2, read-only (P-1111, TRX-885).
export const AUTH_LINKS: AuthLinks = {
  signIn: '/sign-in',
  emailSignUp: '/email',
  terms: '/legal/terms',
  privacy: '/legal/privacy',
};

/** The route a link opens, or null while its screen is not built yet. */
export const linkFor = (link: AuthLink, links: AuthLinks = AUTH_LINKS) => links[link] ?? null;
