import { describe, expect, test } from 'bun:test';

/**
 * MOD-02 API gate, rules 1–24 (plan §4.3; MOD-02-QA-01a): each rule names the tests that
 * prove it, as `path › title` from the repository root. A title must be a plain `test(` in that
 * file, not skipped, `.todo`, `.if` or `.each`, and the proofs assert with `toEqual` or `toBe`.
 * Database tests run against PostgreSQL 16 in CI; the approval tests (rule 5, rule 6) use a
 * connection with `app.env = 'production'`.
 *
 * - `proof`: the tests.
 * - `partB`: the open pull requests whose proofs are still to come; none now. Part (b)
 *   (MOD-02-QA-01a-b) added rules 15, 16 and 17 and the proofs of #173, #165 and #166
 *   (coordinator, 10 Dec 2026). #166's poller writes `job_run_requests` and pg-boss rows only,
 *   none of rule 5's tables, so it proves rule 17's run.
 * - `recommendation`: the plan states it as a recommendation, not a check, so nothing enforces it.
 */
type Row =
  | { proof: string[]; partB?: string }
  | { partB: string; proof?: undefined }
  | { recommendation: string; proof?: undefined };

const API = 'apps/api/src/modules';
const PC = `${API}/platform-config`;
const CA = `${PC}/config-admin.integration.test.ts`;
const PA = `${PC}/platform-admin.integration.test.ts`;
const RL = 'apps/api/src/platform/rate-limit';
const SEEDS = 'packages/db/src/schema/seeds.test.ts';
const CAT = `${API}/catalogues/catalogues.integration.test.ts`;
const RUNS = 'apps/worker/src/platform/run-requests.integration.test.ts';
const RULE46 = `${CA} › MOD-01 rule 46: admin.* values are checked beyond their range`;

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${PC}/application/platform-config.test.ts › rule 1: the public payload has only is_public keys`,
      `${PC}/platform-config.integration.test.ts › the seeded public config: set public keys only, typed (rules 1 and 2)`,
    ],
  },
  2: {
    proof: [
      `${PC}/application/platform-config.test.ts › rule 2: a JSON null key is not set, left out of the payload, and gets the safe default`,
      `${PC}/domain/remote-config.test.ts › JSON null is not set for every type (rule 2)`,
      `${PC}/domain/config-admin.test.ts › JSON null clears a key of any type (rule 2)`,
    ],
  },
  3: {
    proof: [
      `${PC}/platform-config.integration.test.ts › rule 3: the snapshot is cached as one hash per kind, living at most 60 s`,
      `${PC}/http/routes.test.ts › 200 with the bootstrap and a 60 s public cache`,
    ],
  },
  4: {
    proof: [
      `${CA} › the value only, typed and in range; approved, the version goes up`,
      `${CA} › rule 4: a value over each database ceiling is 422`,
      RULE46,
    ],
  },
  5: {
    proof: [
      `${CA} › a change needs If-Match and goes through approval; is_kill_switch is not editable`,
      `${CA} › the database refuses an unapproved flag or remote-config write (42501)`,
      `${CA} › rule 5: an approval is used once, and only for its own permission, table and key`,
      `${CA} › the approved change goes through; the kill switch off needs none`,
      `${PA} › the database refuses unapproved writes to rate limits, vendors and markets`,
      `${PA} › approved, a rate limit, a rotation and a new city go through the trigger`,
      RULE46,
      // #165: a language's app-locale switch under markets is a 202 request before any write.
      `${CAT} › only is_app_locale, with If-Match, through the catalogue approval`,
    ],
  },
  6: {
    proof: [
      `${CA} › rule 6: the row's own permission decides who may ask and approve`,
      `${CA} › rule 6: changing a key's permission needs an approval under the old permission`,
    ],
  },
  7: {
    proof: [
      `${CA} › off at once with a review item for super admins; an override never turns it on`,
      `${CA} › rule 7: turning a kill switch off still needs a fresh re-auth`,
    ],
  },
  8: {
    proof: [
      `${PC}/domain/flags.test.ts › a member is on exactly when the bucket is below the percent`,
      `${PC}/domain/flags.test.ts › rules are checked before the rollout`,
      `${PC}/domain/flags.test.ts › an override even wins over rules that do not parse`,
      `${PC}/domain/flags.test.ts › a kill switch that is off stays off, overrides included (GAP-MOD02-14)`,
      `${PC}/platform-config.integration.test.ts › rule 8: a member's override row is read and wins, except over a killed kill switch`,
    ],
  },
  9: {
    proof: [
      `${CA} › rule 9: a version not in the x.y.z form, or an unknown platform, is 422`,
      `${CA} › append a row: no approval, latest at least min_supported, current per platform`,
    ],
  },
  10: {
    proof: [
      `${PC}/domain/bootstrap.test.ts › rule 10: below min_supported is required, below latest recommended, else none`,
      `${PC}/domain/bootstrap.test.ts › versions compare as numbers, not text`,
      `${PC}/platform-config.integration.test.ts › the seeded public config: set public keys only, typed (rules 1 and 2)`,
    ],
  },
  11: {
    proof: [
      `${PC}/domain/bootstrap.test.ts › active: started, not ended, not cancelled, for the platform`,
      `${PC}/bootstrap.integration.test.ts › maintenance windows that may be active: started, not ended, not cancelled`,
      `${PC}/site-config.integration.test.ts › only an active maintenance window for web counts (plan §4.3 rule 11)`,
    ],
  },
  12: {
    proof: [
      `${PC}/http/read-only.test.ts › every write method answers 503 maintenance with Retry-After (rule 12)`,
      `${PC}/http/read-only.test.ts › reads keep working, and the gate is not asked`,
      `${PC}/bootstrap.integration.test.ts › the read-only gate on the member login (rule 12)`,
    ],
  },
  13: {
    proof: [
      `${PC}/domain/site-config.test.ts › forms are open outside maintenance; during it only the exempt ones`,
      `${PC}/http/site-config-routes.test.ts › during maintenance a form answers 503 maintenance with Retry-After`,
      `${PC}/http/site-config-routes.test.ts › a maintenance window for web pauses forms as well`,
      `${PC}/http/site-config-routes.test.ts › the safety report stays open during maintenance`,
    ],
  },
  14: {
    proof: [
      `${PC}/domain/site-config.test.ts › an offer only while offers.enabled is on (OD-01)`,
      `${PC}/domain/site-config.test.ts › during maintenance only an incident or a maintenance banner is returned`,
      `${PC}/http/site-config-routes.test.ts › an offer banner shows only while the flag is on; maintenance hides it`,
      `${PC}/http/site-config-routes.test.ts › an incident still shows during maintenance`,
    ],
  },
  15: {
    proof: [
      `${PA} › a change needs If-Match, a field and an approval; approved, every instance reloads`,
      `${RL}/rate-limit.integration.test.ts › edit the limit, deactivate, then give it a lockout`,
      `${RL}/policies.test.ts › a change message reloads; other config messages do not`,
      `${RL}/policies.test.ts › a reconnect subscribes again, then reloads (a message sent while down is lost)`,
    ],
  },
  16: {
    proof: [
      `${PA} › cards show secret metadata and health, never a secret or where it is`,
      `${PA} › a secret-like key at any depth is refused before approval`,
      `${PA} › a rotation request marks the secret due and tells the super admins`,
      `${PA} › rule 16: no vendor secret reaches a log line, an answer or an audit row`,
      `${PC}/domain/platform-admin.test.ts › the same keys as jsonb_has_secret_keys()`,
      `${SEEDS} › vendor_settings: 13 vendors, no secret referenced, carrier off`,
      // "Never logged": the scan above, and every log line's redaction backstop (MOD-00 behaviour 16).
      'apps/api/src/platform/logger.test.ts › no sensitive field or value reaches the line',
    ],
  },
  17: {
    proof: [
      `${PA} › run now: filed for the worker, once at a time, never for a job that forbids it`,
      `${PC}/domain/platform-admin.test.ts › only an active job that allows it, never a destructive one`,
      'apps/worker/src/jobs/catalogue.integration.test.ts › rule 26: every catalogued cron has five fields, and no destructive job runs on demand',
      `${SEEDS} › worker_jobs: none both destructive and runnable now`,
      // #166: the worker runs a filed request once, and re-checks the catalogue first.
      `${RUNS} › a run is sent once, with the request id as the job id, and audited`,
      `${RUNS} › the catalogue refuses an inactive job; a missing queue fails by its label`,
      `${RUNS} › two pollers at once take each request exactly once`,
    ],
  },
  18: {
    proof: [
      `${API}/catalogues/catalogues.integration.test.ts › is_active false deactivates (no DELETE) and audits .deactivate`,
      `${API}/catalogues/catalogues.integration.test.ts › an option goes into an existing set; option sets are read-only`,
      `${API}/catalogues/catalogues.integration.test.ts › a message effect is never below CLASSIC (rule 18)`,
    ],
  },
  19: {
    proof: [
      `${API}/translations/translations.test.ts › review: never by the last editor, only a draft, and a missing row is not_found`,
      'packages/db/src/mod02-rules.test.ts › rule 19: the database refuses a translation reviewed by its last editor',
    ],
  },
  20: {
    proof: [
      `${API}/translations/translations.test.ts › save keeps stored settings that are left out, and refuses bad values on \`value\``,
      `${API}/translations/domain.test.ts › ICU errors name the kind, line and column; plurals need \`other\``,
      `${API}/translations/domain.test.ts › a non-ICU value skips the parser; max_length counts code points`,
      'packages/i18n/src/index.test.ts › pcm and fr fall back to English for a key they do not have',
    ],
  },
  21: {
    recommendation:
      'key prefixes name the surface; the plan gives no closed list of prefixes to check against',
  },
  22: {
    proof: [
      'packages/db/src/mod02-rules.test.ts › rule 22: only en, pcm and fr are app locales (app_locale)',
      `${API}/catalogues/catalogues.integration.test.ts › is_app_locale: only en, pcm, fr; never en off; through approval`,
      `${API}/translations/domain.test.ts › the brand name and slogan are never translated; English may change them`,
    ],
  },
  23: {
    proof: [
      `${PC}/domain/platform-admin.test.ts › live and beta warn; waitlist, no status and a verified country do not`,
      `${PA} › a city opened where no emergency number is verified warns, and still asks`,
      `${PA} › a city moved to live warns only while the number is unverified`,
    ],
  },
  24: {
    proof: [
      'packages/db/src/schema/seeds.test.ts › offers off, international discovery on',
      'packages/db/src/schema/seeds.test.ts › Lagos live, other Nigerian cities beta, every other city waitlist',
      'packages/db/src/schema/seeds.test.ts › only NG is a launch market, and only NG has an emergency number: 112',
    ],
  },
};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in the App. E audit contract). */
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

describe("MOD-02's API gate: rules 1–24", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 24 }, (_, i) => i + 1),
    );
  });

  test('part (b) and the recommendation are exactly the rules agreed for them', () => {
    const partB = Object.entries(GATE_RULES)
      .filter(([, row]) => 'partB' in row && row.partB !== undefined)
      .map(([rule]) => Number(rule));
    const recommendations = Object.entries(GATE_RULES)
      .filter(([, row]) => 'recommendation' in row)
      .map(([rule]) => Number(rule));
    const unproven = Object.entries(GATE_RULES)
      .filter(([, row]) => !row.proof || row.proof.length === 0)
      .map(([rule]) => Number(rule));
    expect([partB, recommendations, unproven]).toEqual([[], [21], [21]]);
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof ?? []) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
