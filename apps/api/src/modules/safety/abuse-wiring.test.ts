import { describe, expect, test } from 'bun:test';

// The wiring of `main.ts` for the A17 abuse rules: every member path that runs them
// gets the full evaluator, with hits, refused-pattern failures, velocity from the rate limiter and
// logged restrictions (`postgresAbuseRuleEvaluator`, proven in abuse-rules.integration.test.ts),
// never a bare `createAbuseRuleEvaluator` that would drop velocity and restrictions. main.ts starts
// the server when imported, so this reads it, as passwords.test.ts does.

const FULL = 'abuse: postgresAbuseRuleEvaluator({ database, logger, limiter: rateLimits.limiter })';

/** The text of the call `name(` opens in `main`, up to its matching close. */
const callOf = (main: string, name: string): string => {
  const start = main.indexOf(`${name}(`);
  expect({ name, found: start >= 0 }).toEqual({ name, found: true });
  let depth = 0;
  for (let i = start + name.length; i < main.length; i += 1) {
    if (main[i] === '(') depth += 1;
    if (main[i] === ')') depth -= 1;
    if (depth === 0) return main.slice(start, i + 1);
  }
  return main.slice(start);
};

describe('the abuse evaluator as main.ts wires it', () => {
  test('profile, intro, chat send, Direct Specs, reports, the D2 status note, group create, group messages and group edits each get the full evaluator', async () => {
    const main = await Bun.file(new URL('../../main.ts', import.meta.url).pathname).text();
    for (const service of [
      'createProfileService',
      'createIntroService',
      'createMessageSender',
      'createDirectSpecs',
      'createReports',
      'createMemberStatus',
      // MOD-12-API-03 (P-0536): group create, its name, description and rules.
      'createGroupsCreate',
      // MOD-12-API-06 (P-0561): group messages.
      'createGroupsMessages',
      // MOD-12-API-08 (P-0580): the owner and admin controls (group edits).
      'createGroupsManage',
    ]) {
      expect({ service, full: callOf(main, service).includes(FULL) }).toEqual({
        service,
        full: true,
      });
    }
    expect(main.split(FULL).length - 1).toBe(9);
    expect(main.includes('createAbuseRuleEvaluator(')).toBe(false);
  });
});
