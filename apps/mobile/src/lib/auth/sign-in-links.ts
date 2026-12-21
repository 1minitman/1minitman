/**
 * Where the sign-in screens' links go, for the destinations other tasks build (MOD-03-MOB-06):
 * A5 Create an account (MOD-03-MOB-02), R1 Forgot and Reset password, P1 phone, S1 Google and Apple
 * (MOD-03-MOB-07), PM6 Secure your account (MOD-03-MOB-08) and H1 help (MOD-05). A screen shows a link only while its route is
 * listed here, so nothing leads to a screen that does not exist; each task adds its own entry.
 * The welcome flow's links (A1–A5) are MOD-03-MOB-02's own, in `links.ts`.
 * MOD-03-MOB-07 adds R1; S1 and S2 moved to MOD-03-MOB-04 with the provider SDKs. PM6's
 * "Report this to our safety team" stays unlisted (`safetyReport`): H3 reports a person, and this
 * report follows "It wasn't me", which signs the phone out and names no person (GAP-MOD09-88,
 * P-0750). Ending the session is the protective part, and it already happens.
 */
export type SignInLink =
  'signUp' | 'forgot' | 'phone' | 'google' | 'apple' | 'secureAccount' | 'help' | 'safetyReport';

// P-0658 (GAP-MOD03-91): A5 and R1 are built. Google and Apple join with their task.
export const SIGN_IN_LINKS: Partial<Record<SignInLink, string>> = {
  signUp: '/sign-up',
  forgot: '/reset',
  // P1 (`/sign-in-phone`) is built, but L1 links to it only once the API says phone sign-in is
  // on: production refuses it until a SIM-swap signal answers (GAP-MOD03-77, -99).
};

/** The route a link opens, or null while its screen is not built yet. */
export const linkFor = (
  link: SignInLink,
  links: Partial<Record<SignInLink, string>> = SIGN_IN_LINKS,
) => links[link] ?? null;
