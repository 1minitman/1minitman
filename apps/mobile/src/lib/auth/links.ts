/**
 * Where the welcome flow's links go (MOD-03-MOB-02), by the screen each opens. A link whose
 * screen is not in this build is null, and its control is not shown: the sign-in (L1,
 * MOD-03-MOB-06), the e-mail sign-up (E1, MOD-03-MOB-03), Google and Apple (G1, AP1,
 * MOD-03-MOB-04), the language choice (OB2) and the legal pages (LG1, LG2). Terms and Privacy keep
 * their sentence, without links. Each task sets its own route here when its screen lands
 * (GAP-MOD03-91).
 */
export const AUTH_LINKS = {
  signIn: null,
  emailSignUp: null,
  google: null,
  apple: null,
  language: null,
  terms: null,
  privacy: null,
} as const satisfies Record<string, string | null>;

export type AuthLink = keyof typeof AUTH_LINKS;

/** The route of a link, or null while its screen is not built. */
export const linkTo = (link: AuthLink, links: Record<AuthLink, string | null> = AUTH_LINKS) =>
  links[link];

/** The welcome flow's own screens (A1–A5). */
export const WELCOME_STEPS = 4;
export const welcomeRoute = (step: number) => `/welcome/${step}`;
export const SIGN_UP_ROUTE = '/sign-up';
