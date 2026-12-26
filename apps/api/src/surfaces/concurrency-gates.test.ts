import { describe, expect, test } from 'bun:test';

/**
 * The concurrency rules the module gates name, each mapped to the tests that prove it (P-0991,
 * TRX-766; MOD-19-QA-01 part c, "schema and concurrency tests on a PostgreSQL 16 server";
 * GAP-MOD19-08). A proof is `path › title` from the repository root, and must be a plain `test(`
 * in that file: not skipped, `.todo`, `.if` or `.each`, so a renamed, removed or skipped proof
 * fails here. The tests run on PostgreSQL 16 locally and in CI; `packages/db`'s
 * `server-facts.test.ts` (P-0990) proves the server of each run.
 *
 * Gates with no named concurrency rule (MOD-12 and MOD-13 name only "section 9 tests", the others
 * none) have no row in CONCURRENCY_GATES. Add a row there when a plan names one.
 *
 * SURVEY_RACES is a separate record (P-1069, TRX-845): the limits, quotas and once-only rules the
 * P-1068 race survey found enforced atomically in PostgreSQL or Redis, each with the tests that
 * fire the concurrent calls at it. No plan gate names these rules, so they are not gate rows; the
 * same checks hold them to plain, existing tests, and a rule a plan later names moves to
 * CONCURRENCY_GATES.
 */
const MI = 'apps/api/src/modules/member-identity';
const V = 'apps/api/src/modules/verification';
const D = 'apps/api/src/modules/discovery';
const MSG = 'apps/api/src/modules/messaging';
const G = 'apps/api/src/modules/groups';
const MT = 'apps/api/src/modules/meetups';
const MA = 'apps/api/src/modules/member-administration';
const S = 'apps/api/src/modules/safety';
const DB = 'packages/db/src';

const CONCURRENCY_GATES: Record<string, string[]> = {
  'MOD-03 API gate: one account per email under parallel sign-ups': [
    `${MI}/signup.integration.test.ts › API gate: eight parallel sign-ups on one address, however it is spelled, make one account`,
  ],
  'MOD-03 API gate: one family revocation under parallel refresh': [
    `${MI}/infrastructure/token-sessions.test.ts › API gate: parallel reuse revokes one family only; the member's other session lives`,
    `${MI}/infrastructure/token-sessions.test.ts › five refreshes of one token at once: one pair, the family ended (strict, TRX-139)`,
  ],
  'MOD-06 API gate: concurrency tests for claim': [
    `${V}/admin-review.integration.test.ts › API gate (P-0991): two reviewers claim one application at once: one holds it, the other gets 409`,
  ],
  'MOD-06 API gate: concurrency tests for submit': [
    `${V}/submission.integration.test.ts › two submits at once: one is submitted, the other is refused`,
  ],
  'MOD-07 API gate and exit: mutual reactions': [
    'packages/db/src/discovery.test.ts › rules 1 and 6, the pair lock: Likes sent both ways at once make exactly one match for every pair',
    `${D}/reactions.integration.test.ts › API gate (P-0991): mutual Likes sent at once make one match, match.created and N03 once to each`,
  ],
  'MOD-07 API gate and exit: quota spend': [
    `${D}/spec-quota.integration.test.ts › two first reactions at once with one view left: one is 402, the count stays at the cap`,
    `${D}/spec-quota.integration.test.ts › two reactions to the same target at once spend once`,
  ],
};

const SURVEY_RACES: Record<string, string[]> = {
  'MOD-03 closed-beta invite code redeemed once': [
    `${MI}/member-setup.integration.test.ts › one beta invite code redeemed by two members at once: one redeems it, the other is refused validation (P-1069)`,
  ],
  'MOD-05 one credit per lifted restriction': [
    `${MA}/sanctions.integration.test.ts › two lifts of one restriction at once: one is 200 with its credit, the other 409; one billing_credits row (P-1069)`,
  ],
  'MOD-08 conversation slots': [
    `${MSG}/send.integration.test.ts › rules 8 and 13: the last slot is taken once under a race; a restriction stops new threads, not replies`,
    `${MSG}/send.integration.test.ts › rules 8 and 13: a request accept and a first send racing for the last slot: one takes it, the other is conversation_limit (P-1069)`,
  ],
  'MOD-08 Direct Spec caps': [
    `${DB}/direct-specs.test.ts › the week’s cap under a race: two sends at once with one left, one sent and one week_limit (P-1069)`,
    `${DB}/direct-specs.test.ts › the abroad cap of a new Gold plan under a race: two sends abroad at once with one left, one sent and one abroad_limit (P-1069)`,
  ],
  'MOD-09 report rate (reports.user)': [
    `${S}/reports.integration.test.ts › N reports sent at once by one member with reports.user set low: exactly the cap is filed, the rest are 429 (P-1069)`,
  ],
  'MOD-10 trial once per person': [
    `${DB}/change-set-0129.test.ts › review: two accounts of one person starting at once: the second is refused MT003, not a 500`,
  ],
  'MOD-10 refunds within the amount paid': [
    `${DB}/change-set-0125.test.ts › two refunds of one transaction at once: the second waits for the first and is refused`,
    'apps/worker/src/jobs/badge-refund.integration.test.ts › never twice: a second run, a second worker at once, or a retry after a lost update',
  ],
  'MOD-12 group seat cap': [
    `${G}/groups-membership.integration.test.ts › rule 9: joins racing for the last place make one member; the count never passes the cap`,
    `${G}/groups-membership.integration.test.ts › the seat cap under a race: the owner approves a request while another member joins, one seat left; one gets it, the other is group full (P-1069)`,
    `${G}/groups-invites.integration.test.ts › the seat cap under a race: two invitees accept at once with one seat left; one joins, the other is group full, the count never passes the cap (P-1069)`,
  ],
  'MOD-13 RSVP capacity': [
    `${MT}/meetups-store.integration.test.ts › RSVP capacity under a race: two going at once with one place left; one is going, the other is refused full (P-1069)`,
  ],
};

const RECORDS = { CONCURRENCY_GATES, SURVEY_RACES };

const ROOT = new URL('../../../../', import.meta.url);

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

describe('the concurrency rules the module gates name (P-0991)', () => {
  test('every rule has a proof', () => {
    expect(
      Object.entries(RECORDS).flatMap(([record, rules]) =>
        Object.entries(rules)
          .filter(([, proofs]) => proofs.length === 0)
          .map(([rule]) => `${record}: ${rule}`),
      ),
    ).toEqual([]);
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [record, rules] of Object.entries(RECORDS)) {
      for (const [rule, proofs] of Object.entries(rules)) {
        for (const proof of proofs) {
          const [path, title] = proof.split(' › ');
          if (!path || !title || !(await testTitles(path)).has(title)) {
            problems.push(`${record}: ${rule}: ${proof}`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test('no rule is in both records (P-1069)', () => {
    expect(Object.keys(SURVEY_RACES).filter((rule) => rule in CONCURRENCY_GATES)).toEqual([]);
  });

  test('a skipped or missing proof is caught', async () => {
    const titles = await testTitles('apps/api/src/surfaces/concurrency-gates.test.ts');
    expect(titles.has('every rule has a proof')).toBe(true);
    expect(titles.has('a skipped title')).toBe(false);
    expect((await testTitles('apps/api/src/surfaces/no-such-file.test.ts')).size).toBe(0);
  });
});

// Never run; read by the test above to show a skipped title is not a proof.
test.skip('a skipped title', () => {});
