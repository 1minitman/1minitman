import { describe, expect, test } from 'bun:test';

/**
 * MOD-03 API gate, rules 1–28 (plan §4.3; MOD-03-QA-01a): each rule names the tests that prove
 * it, as `path › title` from the repository root. A title must be a plain `test(` in that file,
 * not skipped, `.todo`, `.if` or `.each`. Database and Redis tests run against PostgreSQL 16 and
 * Redis in CI.
 *
 * - `proof`: the tests on develop.
 * - `pending`: the open pull requests that bring the rest of the rule; their proofs are added
 *   here as each one merges (coordinator, 10 Dec 2026).
 * - `deferred`: a part no MOD-03 task builds, with where it is recorded.
 *
 * The gate's other items are proved by tests named "API gate: …": one account under parallel
 * sign-ups (rule 2), one family revoked under parallel refresh (rule 13) and the log scan
 * (rule 27). `GET /v1/me/entitlements` answers each role's seeded row, BASIC to SUPER: see
 * ENTITLEMENTS below.
 */
interface Row {
  proof: string[];
  pending?: string;
  deferred?: string;
}

const MI = 'apps/api/src/modules/member-identity';
const SIGNUP = `${MI}/signup.test.ts`;
const SIGNUP_IT = `${MI}/signup.integration.test.ts`;
const SIGNIN_IT = `${MI}/sign-in.integration.test.ts`;
const SIGNIN = `${MI}/member-sign-in.test.ts`;
const CORE = `${MI}/credential-core.test.ts`;
const CORE_IT = `${MI}/credential-core.integration.test.ts`;
const TOKENS = `${MI}/infrastructure/token-sessions.test.ts`;
const RL = 'apps/api/src/platform/rate-limit/rate-limit.integration.test.ts';
const RL_SEEDED = `${RL} › the seeded policies load with their seeded values`;
const RL_ENFORCED = `${RL} › every seeded policy is enforced by its key: request N allowed, N+1 refused`;
const GUARD = 'apps/api/src/platform/auth/member.test.ts';
const ONB = `${MI}/onboarding.test.ts`;
const ONB_IT = `${MI}/onboarding.integration.test.ts`;
const OAUTH_IT = `${MI}/oauth.integration.test.ts`;
const RESET_IT = `${MI}/reset.integration.test.ts`;
const PHONE_IT = `${MI}/phone-sign-in.integration.test.ts`;
const SETUP = `${MI}/member-setup.test.ts`;
const SETUP_IT = `${MI}/member-setup.integration.test.ts`;
const METHODS_IT = `${MI}/sign-in-methods.integration.test.ts`;
const ACCOUNT_IT = `${MI}/account.integration.test.ts`;
const WEB = `${MI}/http/web-session.test.ts`;

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${SIGNIN} › a provider-only member is checked against the dummy hash`,
      `${ONB_IT} › E3 to C4: names, password, draft, then the profile under row-level security`,
      `${OAUTH_IT} › a provider-only account offers the code alone`,
      `${RESET_IT} › complete: a provider-only member gains a password`,
      `${METHODS_IT} › a provider-only member adds a first password, once, by the sign-up rules`,
    ],
  },
  2: {
    proof: [
      `${SIGNUP} › normalises by trimming and lower-casing`,
      `${SIGNUP_IT} › two verifies racing on one new address end in one account`,
      `${SIGNUP_IT} › API gate: eight parallel sign-ups on one address, however it is spelled, make one account`,
      `${SIGNUP_IT} › start then verify, end to end, with the code from the sender`,
    ],
  },
  3: {
    proof: [
      `${SIGNUP} › refuses floor-list domains and their sub-domains, not look-alikes`,
      `${SIGNUP} › refuses floor-list and admin-rule disposable addresses (rule 3, GAP-MOD03-50)`,
    ],
  },
  4: {
    proof: [
      `${SIGNIN_IT} › an unknown address and a wrong password give the same 401, each recorded`,
      `${SIGNIN} › an unknown address is checked against the dummy hash`,
      `${SIGNIN} › a wrong password is checked against the stored hash`,
      `${SIGNIN} › a right password that must change is refused after the same check (GAP-MOD03-48)`,
      `${RESET_IT} › rule 4: the same answer and comparable timing for an account and for nobody`,
      `${RESET_IT} › start: unknown, suspended, banned and deleted addresses get the same answer and no email`,
      `${RESET_IT} › verify: a wrong code says so alike for an account and for nobody; a right one gives a token once`,
    ],
  },
  5: {
    proof: [
      `${CORE_IT} › a new password is checked against the seeded minimum and hashed`,
      `${CORE_IT} › reads the seeded values`,
      `${CORE} › too short, too long and breached are 422 validation on password`,
      `${CORE} › a good password returns an Argon2id hash; the breach check sees it in NFC`,
      `${CORE} › the minimum length comes from remote config`,
      'apps/api/src/platform/passwords/passwords.test.ts › only the five-character prefix leaves; a listed suffix with a count is breached',
    ],
  },
  6: {
    proof: [
      `${MI}/domain.test.ts › a code is six digits, drawn below 10^6, leading zeros kept`,
      `${CORE_IT} › rule 6: the table refuses a code that lives longer than ten minutes`,
      `${CORE_IT} › a resend adds a send and never moves expiry past created_at + 10 minutes`,
      `${CORE_IT} › starts once, then reports the seconds left on otp:cooldown:<hash>`,
      `${CORE_IT} › a code issued by e-mail verifies with the plain code and the row is consumed`,
      `${CORE} › a second code inside otp.resend_seconds is 409 cooldown with until`,
      `${CORE} › the sixth send to a number in an hour is 429 rate_limited`,
      `${CORE} › sends to an address are counted by otp.send.email: the sixth in an hour is 429`,
      `${CORE} › otp.ttl_minutes above ten is 503, never a longer code`,
    ],
  },
  7: {
    proof: [
      `${CORE} › wrong SMS codes: tries_left 2 then 1, the third locks for 1800 s`,
      `${CORE} › wrong e-mail codes: five tries then a 900 s wait`,
      `${MI}/domain.test.ts › wrong codes count on otp.verify.sms by phone and otp.verify.email by e-mail`,
      `${CORE_IT} › tries are claimed up to max_attempts and no further; a lock and a consume are written once`,
      RL_SEEDED,
    ],
  },
  8: {
    proof: [
      `${SIGNIN_IT} › five wrong passwords pause the account; the right one then answers 423 too`,
      `${CORE} › four wrong passwords start nothing; the fifth starts a 900 s pause`,
      `${CORE_IT} › a lockout is written to account_lockouts with the subject as bytes`,
      `${CORE_IT} › a wrong password is counted in Redis on login.account`,
      RL_SEEDED,
      RL_ENFORCED,
    ],
  },
  9: {
    proof: [
      `${SIGNUP} › counts the device and refuses over the limit (rule 9)`,
      `${SIGNUP} › email/start counts signup.ip for every call`,
      RL_SEEDED,
      RL_ENFORCED,
    ],
  },
  10: {
    proof: [
      `${SIGNUP} › refuses a failed integrity verdict and goes on when unavailable (rule 10)`,
      `${SIGNIN_IT} › a failed integrity verdict is 403 and recorded; a missing platform is 422`,
      `${SIGNUP_IT} › a new address becomes an onboarding account at step 3 with a device and a session`,
      `${CORE} › unavailable goes on and logs a warning with the platform`,
    ],
  },
  11: {
    proof: [
      `${SIGNIN_IT} › an unseen device needs the code; L3 trusts it, opens the session and queues N18`,
      `${SIGNIN_IT} › a verified phone adds the phone channels, and the code goes to the number`,
      `${SIGNIN_IT} › L3 refuses a code from another pending sign-in of the same member`,
      // #169: the web app goes through the same L2 and L3 (rule 28).
      `${SIGNIN_IT} › web mode: L1 to L3 set the refresh cookie, answer the access token only, and it refreshes`,
    ],
  },
  12: {
    proof: [
      `${SIGNIN_IT} › PM6 not_me ends every session, retires the password and is answered once`,
      `${SIGNIN_IT} › P-1395: PM6 not_me commits when the deny list fails, and the database refuses the ended session`,
    ],
    deferred: 'the fraud review opens with MOD-05 / MOD-13 (GAP-MOD03-45)',
  },
  13: {
    proof: [
      `${TOKENS} › a refresh rotates: the old token is used and points at the new one`,
      `${TOKENS} › reuse of a used token ends the family: session revoked, newest token dead, denied`,
      `${TOKENS} › five refreshes of one token at once: one pair, the family ended (strict, TRX-139)`,
      `${TOKENS} › API gate: parallel reuse revokes one family only; the member's other session lives`,
      `${TOKENS} › a reuse while Redis fails still answers token_reuse, revokes and logs`,
    ],
  },
  14: {
    proof: [
      `${MI}/infrastructure/token-access.test.ts › a token verifies to its member, session and expiry for 15 minutes, then not`,
      `${MI}/infrastructure/token-access.test.ts › a token signed by the key but with a wrong header or claims is refused`,
      `${TOKENS} › a session opens with a 90-day end, a 30-day refresh token and a verifying access token`,
    ],
  },
  15: {
    proof: [
      `${PHONE_IT} › a number that signs in: an SMS code, and the code signs in on this device`,
      `${PHONE_IT} › a number with phone sign-in off is a decoy too`,
      `${PHONE_IT} › an unverified number is a decoy, and cannot be switched on for sign-in`,
      `${PHONE_IT} › a changed number does not sign in until it is switched on; the old one no longer does`,
      `${PHONE_IT} › a number that stops signing in before verify signs nobody in`,
      `${PHONE_IT} › a number replaced after the code was sent signs nobody in`,
      `${PHONE_IT} › an unknown number gets the same answer and a decoy, never an SMS`,
      `${PHONE_IT} › a recent swap at start: the same 202, no SMS, and the number stops signing in`,
      `${PHONE_IT} › a swap found at verify: 410, no session, and the number stops signing in`,
      `${PHONE_IT} › a signal that cannot answer fails closed: no SMS at start, 503 at verify`,
      `${PHONE_IT} › production without a vendor: both routes 404 feature_disabled, nothing written`,
    ],
    deferred:
      'a SIM-swap vendor: production keeps phone sign-in off until one answers (GAP-MOD03-77, PLACEHOLDER)',
  },
  16: {
    proof: [
      `${OAUTH_IT} › the identity signs its member in; a sign-up with it is OB4 account_exists`,
      `${OAUTH_IT} › Apple: a private-relay address matches by sub only; the shared name is kept`,
      `${OAUTH_IT} › S2 by password: link_required, a wrong password counts, the right one links`,
      `${OAUTH_IT} › S2 by e-mail code: link/start sends it, a wrong code counts, the right one links`,
      `${OAUTH_IT} › an account with another Google identity: not_linked, or 409 for a sign-up`,
    ],
    deferred: 'the "provider linked" e-mail waits for MOD-11 templates (GAP-MOD03-31)',
  },
  17: {
    proof: [
      `${METHODS_IT} › the list needs a session but no re-auth; the only method is not removable`,
      `${METHODS_IT} › removing: the password, then the phone keeps its number, never the last`,
      `${METHODS_IT} › two removals at once leave one method (rule 17)`,
      `${METHODS_IT} › a released phone is neither listed nor counted (GAP-MOD03-67)`,
    ],
  },
  18: {
    proof: [
      `${SIGNUP_IT} › an unfinished account resumes at its step on the same device row`,
      `${SIGNUP_IT} › an account past onboarding answers account_exists and nothing is written`,
      `${OAUTH_IT} › the identity signs its member in; a sign-up with it is OB4 account_exists`,
      `${OAUTH_IT} › S2 by password: link_required, a wrong password counts, the right one links`,
    ],
  },
  19: {
    proof: [
      `${SIGNUP_IT} › an unfinished account resumes at its step on the same device row`,
      'packages/db/src/change-set-0018.test.ts › the name may be empty in onboarding up to step 3, the step a provider sign-up enters at',
      `${ONB} › each step saves and answers the next; C4 creates the profile from the draft`,
      `${ONB} › resume: a step already done may be sent again and the step does not go back`,
      `${ONB} › a later step is refused`,
      `${ONB} › the e-mail path walks 3, 4, 5 … 9; a provider path skips the password`,
      `${ONB} › a provider account skips the password and is refused one (rule 19)`,
      `${OAUTH_IT} › sign-up with Google: the account at step 3, its identity, device and session`,
    ],
  },
  20: {
    proof: [
      `${SIGNUP_IT} › the age gate holds a device until blocked_until`,
      `${SIGNUP} › refuses a device under the age-gate block (rule 20)`,
      `${ONB} › 18 on the day (UTC) is enough; before 1900 or after today is out of range`,
      `${ONB} › the birth date is locked once saved, also against an under-18 date`,
      `${ONB} › under 18: the account is removed, the device blocked, the session ended`,
      `${ONB_IT} › under 18: account and sessions gone, device blocked 30 days, session denied`,
      `${ONB_IT} › rule 20: the under-18 removal is one transaction; a failure after it keeps everything`,
      `${OAUTH_IT} › sign-up gates: registration closed, age gate, integrity`,
    ],
  },
  21: {
    proof: [
      `${SETUP} › a document consent takes the document version`,
      `${SETUP} › an old document, a stale version or a mismatched one is refused`,
      `${SETUP} › the fourth C5 consent at step 9 moves sign-up to step 10`,
      `${SETUP} › other kinds and withdrawing a C5 consent are 422`,
      `${SETUP_IT} › C5 consents under row-level security move sign-up to step 10`,
    ],
  },
  22: {
    proof: [
      `${SETUP} › a live city by GPS is saved with the point and its city`,
      `${SETUP} › a city chosen from the list is saved without a point`,
      `${SETUP_IT} › C6 by GPS: snapped to 0.01°, nearest live city; waitlist and nowhere are refused`,
    ],
  },
  23: {
    proof: [
      `${SETUP} › beta: no code is invite_required; a good code is redeemed once; a bad one is 422`,
      `${SETUP} › beta without the invite flag is saved`,
      `${SETUP_IT} › a beta city redeems the invite once, in the same transaction`,
    ],
  },
  24: {
    proof: [
      `${ONB} › the default nickname is the first name cut to 20 characters (GAP-MOD03-53)`,
      `${ONB} › a reserved first name is refused before anything is saved`,
      `${ONB_IT} › a reserved first name is refused and its hit recorded`,
      `${SETUP} › blocked names: reserved, then contact details, then any other rule`,
      `${SETUP} › length, contact details and abuse rules are 422 on nickname`,
      `${SETUP_IT} › E4 before C4: the nickname waits in the draft and C4 uses it (GAP-MOD03-53)`,
      `${SETUP_IT} › a nickname change is held for the hold days; another member cannot take it`,
    ],
    deferred:
      'names never shown to other members: the profile read is built with MOD-04 (GAP-MOD03-78)',
  },
  25: {
    proof: [
      `${GUARD} › re-authenticated within the window: the M+ route runs`,
      `${GUARD} › outside the window: 403 reauth_required, asked for the signed-in member`,
      `${TOKENS} › the re-auth window lasts 5 minutes for its session only, and fails closed`,
      `${SIGNIN_IT} › re-auth by password and by e-mail code opens the window; a wrong password is 401`,
      `${SIGNIN_IT} › M+, the current password as at re-auth, the E5 policy on new_password`,
      `${SIGNIN_IT} › must_change: 409 password_reset_required, nothing counted, nothing changed`,
      `${METHODS_IT} › writes need re-auth in the last five minutes (rule 25)`,
    ],
    deferred: 'export and deletion are built with their modules (MOD-16)',
  },
  26: {
    proof: [
      `${SIGNIN_IT} › a suspended member signs in and is told the status (rule 26)`,
      `${SIGNIN_IT} › rule 26: banned and deletion_pending members sign in and are told the status`,
      `${GUARD} › every other status is refused by default with its own answer`,
      `${MI}/infrastructure/account-status.integration.test.ts › reads each status as the member API login, with no cache`,
    ],
  },
  27: {
    proof: [
      `${SIGNIN_IT} › rule 27, API gate: a log scan at debug level finds no password, code or token`,
      'apps/api/src/platform/logger.test.ts › no sensitive field or value reaches the line',
    ],
  },
  28: {
    proof: [
      `${SIGNIN_IT} › web mode: L1 to L3 set the refresh cookie, answer the access token only, and it refreshes`,
      `${WEB} › reads the cookie, sets the next one and answers the access token only`,
      `${WEB} › bearer mode never sets the cookie, nor reads it`,
      `${WEB} › every refusal clears the cookie`,
      `${WEB} › a cookie-carrying write without X-CSRF, or from another origin, is refused`,
      `${WEB} › clears the cookie in web mode or when it is held, and only then`,
      `${MI}/infrastructure/refresh-cookie.test.ts › hosted: __Host-, HttpOnly, Secure, SameSite=Strict, Path=/, until the token expires`,
      'apps/api/src/app.test.ts › a write carrying the refresh cookie from another origin is refused before the route',
      'packages/contracts/src/client.test.ts › webSession sends the mode and CSRF headers with credentials; the app client does not',
      // #221: every other token-issuing route answers the web app the same way (GAP-MOD03-80 closed).
      `${SIGNUP} › email/verify in web mode sets the refresh cookie and answers no refresh token`,
      `${OAUTH_IT} › web mode: sign-up, OB4 and link set the refresh cookie, answer no refresh token, and it refreshes`,
      `${PHONE_IT} › web mode: verify sets the refresh cookie, answers no refresh token, and it refreshes`,
      `${RESET_IT} › complete: web mode sets the refresh cookie and answers no refresh token`,
    ],
  },
};

/** `GET /v1/me/entitlements` per role (#167; coordinator, 10 Dec 2026). */
const ENTITLEMENTS = [
  `${ACCOUNT_IT} › GET /v1/me/entitlements: the seeded BASIC row, cached in ent:{id} for 10 minutes`,
  `${ACCOUNT_IT} › GET /v1/me/entitlements: each role answers its own seeded row, BASIC to SUPER`,
];

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-02's gate rules). */
const testTitles = async (path: string): Promise<Set<string>> => {
  const source = Bun.file(new URL(path, ROOT).pathname);
  if (!(await source.exists())) return new Set();
  const titles = new Set<string>();
  for (const m of (await source.text()).matchAll(
    /(?<![.\w])test\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/g,
  )) {
    titles.add(m[2]!.replace(/\\(.)/g, '$1'));
  }
  return titles;
};

const rulesWhere = (keep: (row: Row) => boolean) =>
  Object.entries(GATE_RULES)
    .filter(([, row]) => keep(row))
    .map(([rule]) => Number(rule));

describe("MOD-03's API gate: rules 1–28", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 28 }, (_, i) => i + 1),
    );
  });

  test('the rules still open are exactly those waiting on an open pull request', () => {
    const unproven = rulesWhere((row) => row.proof.length === 0);
    const pending = rulesWhere((row) => row.pending !== undefined);
    expect(unproven).toEqual([]);
    expect(pending).toEqual([]);
    expect(rulesWhere((row) => row.deferred !== undefined)).toEqual([12, 15, 16, 24, 25]);
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    const rows: [string, string[]][] = [
      ...Object.entries(GATE_RULES).map(([rule, row]): [string, string[]] => [rule, row.proof]),
      ['entitlements', ENTITLEMENTS],
    ];
    for (const [rule, proofs] of rows) {
      for (const proof of proofs) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
