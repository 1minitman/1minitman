import { checkRulePattern } from '@1minitman/contracts';
import { describe, expect, test } from 'bun:test';
import type { Logger } from '../../platform/logger';
import { createMemoryRateLimiter } from '../../platform/rate-limit';
import {
  createAbuseRuleEvaluator,
  EVALUATE_TIME_BUDGET_MS,
  MAX_CHECKED_TEXT,
  parseVelocityThreshold,
  RULE_TIME_BUDGET_MS,
  type AbuseFailureRecorder,
  type AbuseHitRecorder,
  type AbuseRule,
} from './index';
import { rateLimiterVelocityCounter, velocityKeys } from './index';

// MOD-09-API-02 (P-0482), unit level: the evaluator with fakes for every port. MOD-09 rules 28–31
// and the velocity count of GAP-MOD09-29; rule 32 and the tables are in
// abuse-rules.integration.test.ts, rule 33 in packages/db and packages/contracts.

/**
 * Rule 29's timings are taken in a fresh `bun` process (abuse-rules.timing.ts), once per file: in
 * the API suite's own process, work left over from other files (timers, garbage collection) lands
 * inside the measured runs and the numbers stop describing the patterns.
 *
 * P-1223: the harness's positive control, a nested quantifier the pattern check refuses. It is
 * passed on the command line, so the only regex built from it is the harness's own, from data.
 */
const CATASTROPHIC_PATTERN = '(a+)+$';
type Timings = {
  control: { ok: boolean; ms: number };
  shapes: { pattern: string; ok: boolean; ms: number }[];
  cap: { rules: number; allAccepted: boolean; matches: number; failures: number; bestMs: number };
};
let measured: Timings | undefined;
const timings = (): Timings => {
  if (!measured) {
    const run = Bun.spawnSync([
      'bun',
      new URL('./abuse-rules.timing.ts', import.meta.url).pathname,
      CATASTROPHIC_PATTERN,
    ]);
    expect(run.exitCode).toBe(0);
    measured = JSON.parse(run.stdout.toString()) as Timings;
  }
  return measured;
};

const silent: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child: () => silent,
};

const rule = (over: Partial<AbuseRule> & Pick<AbuseRule, 'id'>): AbuseRule => ({
  key: over.id,
  kind: 'regex',
  pattern: 'x',
  action: 'block_inline',
  version: 1,
  threshold: {},
  ...over,
});

const harness = (
  rules: AbuseRule[],
  options: { budgetMs?: number; now?: () => number; velocity?: boolean } = {},
) => {
  const state = { rules };
  const hits: Parameters<AbuseHitRecorder['record']>[0][] = [];
  const failures: Parameters<AbuseFailureRecorder['record']>[0][] = [];
  const reads: string[] = [];
  const evaluator = createAbuseRuleEvaluator({
    source: {
      activeRules: async (surface) => {
        reads.push(surface);
        return state.rules;
      },
    },
    hits: { record: async (input) => void hits.push(input) },
    failures: { record: async (input) => void failures.push(input) },
    ...(options.velocity === false
      ? {}
      : { velocity: rateLimiterVelocityCounter(createMemoryRateLimiter(() => 1_000_000)) }),
    logger: silent,
    ...(options.budgetMs !== undefined ? { budgetMs: options.budgetMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { state, evaluator, hits, failures, reads };
};

const member = '00000000-0000-4000-8000-000000000482';
const check = (text: string, over: Record<string, unknown> = {}) => ({
  surface: 'message' as const,
  text,
  locale: 'en',
  userId: member,
  subjectRef: null,
  ...over,
});

describe('MOD-09-API-02: the abuse-rule evaluator', () => {
  test('rule 28: an edited rule (new version) runs its new pattern on the next check', async () => {
    const h = harness([rule({ id: 'r1', pattern: 'apple', version: 1 })]);
    expect((await h.evaluator.evaluate(check('an apple'))).blocked).toBe(true);
    h.state.rules = [rule({ id: 'r1', pattern: 'pear', version: 2 })];
    expect((await h.evaluator.evaluate(check('an apple'))).blocked).toBe(false);
    expect((await h.evaluator.evaluate(check('a pear'))).blocked).toBe(true);
  });

  test('rule 28: the same version is compiled once and kept', async () => {
    const h = harness([rule({ id: 'r1', pattern: 'apple', version: 3 })]);
    await h.evaluator.evaluate(check('apple'));
    // Same id and version with another pattern: the cached compile is used.
    h.state.rules = [rule({ id: 'r1', pattern: 'pear', version: 3 })];
    expect((await h.evaluator.evaluate(check('apple'))).blocked).toBe(true);
  });

  test('rule 29: a pattern refused by the complexity check never runs and is recorded once', async () => {
    const h = harness([rule({ id: 'r1', key: 'bad.rule', pattern: '(a+)+$', version: 4 })]);
    const hostile = `${'a'.repeat(40)}!`;
    expect((await h.evaluator.evaluate(check(hostile))).matches).toEqual([]);
    expect((await h.evaluator.evaluate(check(hostile))).matches).toEqual([]);
    expect(h.failures).toEqual([
      { ruleId: 'r1', ruleVersion: 4, surface: 'message', reason: 'complexity' },
    ]);
  });

  test('rule 29: a pattern that does not compile is recorded as compile and retried once edited', async () => {
    const h = harness([rule({ id: 'r1', pattern: '(ab', version: 1 })]);
    await h.evaluator.evaluate(check('ab'));
    expect(h.failures.map((f) => f.reason)).toEqual(['compile']);
    h.state.rules = [rule({ id: 'r1', pattern: 'ab', version: 2 })];
    expect((await h.evaluator.evaluate(check('ab'))).blocked).toBe(true);
  });

  test('rule 29: a rule over its time budget is recorded as timeout and skipped until edited', async () => {
    let clock = 0;
    const h = harness([rule({ id: 'r1', pattern: 'slow', version: 1 })], {
      now: () => {
        clock += RULE_TIME_BUDGET_MS + 1;
        return clock;
      },
    });
    // The over-budget run still answers for this text.
    expect((await h.evaluator.evaluate(check('slow'))).blocked).toBe(true);
    expect(h.failures).toEqual([
      { ruleId: 'r1', ruleVersion: 1, surface: 'message', reason: 'timeout' },
    ]);
    expect((await h.evaluator.evaluate(check('slow'))).blocked).toBe(false);
    expect(h.failures).toHaveLength(1);
    h.state.rules = [rule({ id: 'r1', pattern: 'slow', version: 2 })];
    expect((await h.evaluator.evaluate(check('slow'))).blocked).toBe(true);
  });

  test('rule 29: every accepted pattern shape finishes under the budget on MAX_CHECKED_TEXT adversarial characters', () => {
    const { shapes } = timings();
    expect(shapes.length).toBeGreaterThan(10);
    for (const shape of shapes) {
      expect({
        pattern: shape.pattern,
        ok: shape.ok,
        fast: shape.ms < RULE_TIME_BUDGET_MS,
      }).toEqual({
        pattern: shape.pattern,
        ok: true,
        fast: true,
      });
    }
  });

  test('rule 29: the reviewer polynomial patterns (#472) are refused before they run', () => {
    for (const pattern of [
      'a*a*a*a*b',
      '\\d*\\d*\\d*\\d*x',
      '.*.*.*.*=',
      '\\w+\\s*\\w+\\s*\\w+\\s*\\w+!',
    ]) {
      expect(checkRulePattern(pattern).ok).toBe(false);
    }
  });

  test('rule 29: only the first MAX_CHECKED_TEXT characters are checked', async () => {
    const h = harness([rule({ id: 'r1', pattern: 'tail', version: 1 })]);
    const text = `${'a'.repeat(MAX_CHECKED_TEXT)}tail`;
    expect((await h.evaluator.evaluate(check(text))).blocked).toBe(false);
    expect((await h.evaluator.evaluate(check(text.slice(4)))).blocked).toBe(true);
  });

  test('rule 29: past the regex cap the remaining rules wait and are recorded once as capacity', async () => {
    const capped = (id: string) => rule({ id, pattern: 'x', regexCap: 2 });
    const h = harness([
      capped('a'),
      capped('b'),
      capped('c'),
      rule({ id: 'k', kind: 'keyword', pattern: 'x', regexCap: 2 }),
    ]);
    const verdict = await h.evaluator.evaluate(check('x'));
    // Keyword rules do not count toward the cap.
    expect(verdict.matches.map((m) => m.ruleId)).toEqual(['a', 'b', 'k']);
    await h.evaluator.evaluate(check('x'));
    expect(h.failures).toEqual([
      { ruleId: 'c', ruleVersion: 1, surface: 'message', reason: 'capacity' },
    ]);
  });

  test('rule 29: one evaluate at the regex cap of the slowest accepted shape stays under the total budget', () => {
    const { cap } = timings();
    expect(cap.rules).toBe(10);
    expect(cap.allAccepted).toBe(true);
    expect(cap.matches).toBe(0);
    expect(cap.failures).toBe(0);
    expect(cap.bestMs).toBeLessThan(EVALUATE_TIME_BUDGET_MS);
  });

  test('rule 29: the timings are CPU time, and the clock sees a catastrophic pattern (P-1223)', () => {
    // The CPU clock leaves out a loaded machine's waits; this control shows it still counts the
    // regex work: a nested quantifier the pattern check refuses reads far over a rule's budget.
    const { control } = timings();
    expect(control.ok).toBe(false);
    expect(control.ms).toBeGreaterThan(RULE_TIME_BUDGET_MS * 4);
  });

  test('rule 30: auto_restrict on a text rule is ignored; on a velocity rule its hit is the request', async () => {
    const h = harness([
      rule({ id: 'r1', kind: 'regex', pattern: 'x', action: 'auto_restrict' }),
      rule({
        id: 'v1',
        kind: 'velocity',
        pattern: null,
        action: 'auto_restrict',
        threshold: { window_seconds: 60, count: 1 },
      }),
    ]);
    const verdict = await h.evaluator.evaluate(check('x'));
    expect(verdict.matches.map((m) => m.ruleId)).toEqual(['v1']);
    // P-0680 (TRX-460): the recorded hit is what `abuse.auto_restrict` (worker) takes.
    expect(h.hits).toEqual([
      {
        matches: [{ ruleId: 'v1', key: 'v1', action: 'auto_restrict' }],
        surface: 'message',
        userId: member,
        subjectRef: null,
      },
    ]);
  });

  test('rule 31: hits and failures carry ids, the surface and enums, never the text', async () => {
    const secret = 'call me on 0803 555 0101';
    const h = harness([
      rule({ id: 'r1', pattern: '\\d{4}', action: 'flag' }),
      rule({ id: 'r2', pattern: '(a|b)+' }),
    ]);
    await h.evaluator.evaluate(check(secret, { subjectRef: 'row-1' }));
    expect(h.hits).toEqual([
      {
        matches: [{ ruleId: 'r1', key: 'r1', action: 'flag' }],
        surface: 'message',
        userId: member,
        subjectRef: 'row-1',
      },
    ]);
    expect(h.failures).toEqual([
      { ruleId: 'r2', ruleVersion: 1, surface: 'message', reason: 'complexity' },
    ]);
    const written = JSON.stringify([h.hits, h.failures]);
    for (const piece of ['0803', '555', '0101', 'call me']) expect(written).not.toContain(piece);
  });

  test('rule 31: a dry run (the test panel) records, counts and restricts nothing', async () => {
    const h = harness([
      rule({ id: 'r1', pattern: 'x' }),
      rule({ id: 'r2', pattern: '(a+)+' }),
      rule({
        id: 'v1',
        kind: 'velocity',
        pattern: null,
        action: 'auto_restrict',
        threshold: { window_seconds: 60, count: 1 },
      }),
    ]);
    const verdict = await h.evaluator.evaluate(check('x'), { record: false });
    expect(verdict).toEqual({
      matches: [{ ruleId: 'r1', key: 'r1', action: 'block_inline' }],
      blocked: true,
    });
    expect([h.hits, h.failures]).toEqual([[], []]);
    // The refused pattern was not cached as failed by the dry run: a real check records it.
    await h.evaluator.evaluate(check('x'));
    expect(h.failures.map((f) => f.ruleId)).toEqual(['r2']);
  });

  test('velocity: the rule fires on the Nth plain event with no other rule matching', async () => {
    const h = harness([
      rule({
        id: 'v1',
        kind: 'velocity',
        pattern: null,
        action: 'flag',
        threshold: { window_seconds: 60, count: 3 },
      }),
    ]);
    const fired: boolean[] = [];
    for (let i = 0; i < 4; i += 1) {
      fired.push((await h.evaluator.evaluate(check(`hello ${i}`))).matches.length > 0);
    }
    expect(fired).toEqual([false, false, true, true]);
    expect(h.hits).toHaveLength(2);
    // Another member has their own count.
    const other = await h.evaluator.evaluate(check('hello', { userId: 'someone-else' }));
    expect(other.matches).toEqual([]);
  });

  test('velocity: counts start again when the rule is edited (new version)', async () => {
    const velocity = (version: number): AbuseRule =>
      rule({
        id: 'v1',
        kind: 'velocity',
        pattern: null,
        action: 'flag',
        version,
        threshold: { window_seconds: 60, count: 2 },
      });
    const h = harness([velocity(1)]);
    await h.evaluator.evaluate(check('a'));
    expect((await h.evaluator.evaluate(check('b'))).matches).toHaveLength(1);
    h.state.rules = [velocity(2)];
    expect((await h.evaluator.evaluate(check('c'))).matches).toEqual([]);
  });

  test('velocity: a bad threshold is a threshold failure; no member or no counter matches nothing', async () => {
    const bad = rule({
      id: 'v1',
      kind: 'velocity',
      pattern: null,
      action: 'flag',
      threshold: { window_seconds: 0 },
    });
    const h = harness([bad]);
    expect((await h.evaluator.evaluate(check('a'))).matches).toEqual([]);
    await h.evaluator.evaluate(check('a'));
    expect(h.failures).toEqual([
      { ruleId: 'v1', ruleVersion: 1, surface: 'message', reason: 'threshold' },
    ]);
    const good = rule({
      id: 'v2',
      kind: 'velocity',
      pattern: null,
      action: 'flag',
      threshold: { window_seconds: 60, count: 1 },
    });
    expect(
      (await harness([good]).evaluator.evaluate(check('a', { userId: null }))).matches,
    ).toEqual([]);
    expect(
      (await harness([good], { velocity: false }).evaluator.evaluate(check('a'))).matches,
    ).toEqual([]);
  });

  test('classifier rules have no provider yet and match nothing (GAP-MOD09-31)', async () => {
    const h = harness([
      rule({ id: 'c1', kind: 'classifier', pattern: null, action: 'auto_restrict' }),
    ]);
    expect((await h.evaluator.evaluate(check('anything'))).matches).toEqual([]);
    expect(h.failures).toEqual([]);
  });

  test('parseVelocityThreshold takes positive integers only', () => {
    expect(parseVelocityThreshold({ window_seconds: 60, count: 5 })).toEqual({
      windowSeconds: 60,
      count: 5,
    });
    for (const bad of [
      null,
      'x',
      {},
      { window_seconds: 60 },
      { window_seconds: 1.5, count: 2 },
      { window_seconds: 60, count: -1 },
      { window_seconds: '60', count: 2 },
    ]) {
      expect(parseVelocityThreshold(bad)).toBeNull();
    }
  });

  test('velocity keys are per rule version and member, under the rate-limit prefixes', () => {
    expect(velocityKeys('r', 2, 'm')).toEqual({
      counter: 'rl:abuse_rule.r.v2:m',
      lock: 'lock:abuse_rule.r.v2:m',
    });
  });
});
