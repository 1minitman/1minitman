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
 * (rule 27). `GET /v1/me/entitlements` comes with #167.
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
const RL_SEEDED = `${RL} › the 16 seeded policies load with their seeded values`;
const RL_ENFORCED = `${RL} › every seeded policy is enforced by its key: request N allowed, N+1 refused`;
const GUARD = 'apps/api/src/platform/auth/member.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [`${SIGNIN} › a provider-only member is checked against the dummy hash`],
    pending: '#191 (the E5 password step), #197 (provider-only accounts), #199 (adding a password)',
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
    ],
    pending: '#168 (reset start answers the same for an unknown address)',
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
      `${CORE_IT} › wrong codes stop at max_attempts; a lock and a consume are written once`,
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
    ],
    pending: '#169 (L2 and L3 on the web app)',
  },
  12: {
    proof: [
      `${SIGNIN_IT} › PM6 not_me ends every session, retires the password and is answered once`,
      `${SIGNIN_IT} › PM6 not_me answers 503 and records nothing when the deny list fails`,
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
  15: { proof: [], pending: '#201 (phone sign-in)' },
  16: { proof: [], pending: '#197 (Google and Apple, S2 linking)' },
  17: { proof: [], pending: '#199 (sign-in methods)' },
  18: {
    proof: [
      `${SIGNUP_IT} › an unfinished account resumes at its step on the same device row`,
      `${SIGNUP_IT} › an account past onboarding answers account_exists and nothing is written`,
    ],
    pending: '#197 (OB4 for a provider id or verified email)',
  },
  19: {
    proof: [
      `${SIGNUP_IT} › an unfinished account resumes at its step on the same device row`,
      'packages/db/src/change-set-0018.test.ts › the name may be empty in onboarding up to step 3, the step a provider sign-up enters at',
    ],
    pending: '#191 (every step saved and resumed), #197 (providers start at step 5)',
  },
  20: {
    proof: [
      `${SIGNUP_IT} › the age gate holds a device until blocked_until`,
      `${SIGNUP} › refuses a device under the age-gate block (rule 20)`,
    ],
    pending:
      '#191 (the 18-or-over check, the locked date, deletion in one transaction, the 30-day block)',
  },
  21: { proof: [], pending: '#192 (C5 consents)' },
  22: { proof: [], pending: '#192 (C6 location snapped to the grid)' },
  23: { proof: [], pending: '#192 (beta invites)' },
  24: { proof: [], pending: '#192 (nickname rules), #167 (names never shown)' },
  25: {
    proof: [
      `${GUARD} › re-authenticated within the window: the M+ route runs`,
      `${GUARD} › outside the window: 403 reauth_required, asked for the signed-in member`,
      `${TOKENS} › the re-auth window lasts 5 minutes for its session only, and fails closed`,
      `${SIGNIN_IT} › re-auth by password and by e-mail code opens the window; a wrong password is 401`,
    ],
    pending: '#167 (password change), #199 (sign-in methods)',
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
  28: { proof: [], pending: '#169 (cookie session mode)' },
};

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
    expect(unproven).toEqual([15, 16, 17, 21, 22, 23, 24, 28]);
    expect(unproven.every((rule) => pending.includes(rule))).toBe(true);
    expect(pending).toEqual([1, 4, 11, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 28]);
    expect(rulesWhere((row) => row.deferred !== undefined)).toEqual([12, 25]);
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
