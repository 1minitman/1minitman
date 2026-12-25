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
 * none) have no row. Add a row when a plan names one.
 */
const MI = 'apps/api/src/modules/member-identity';
const V = 'apps/api/src/modules/verification';
const D = 'apps/api/src/modules/discovery';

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
    expect(Object.entries(CONCURRENCY_GATES).filter(([, proofs]) => proofs.length === 0)).toEqual(
      [],
    );
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [rule, proofs] of Object.entries(CONCURRENCY_GATES)) {
      for (const proof of proofs) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`${rule}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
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
