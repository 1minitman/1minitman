import { ProblemError } from '../../../platform/errors';
import { createAbuseRuleEvaluator, type AbuseRule, type AbuseRuleSource } from '../../safety';
import type { Logger } from '../../../platform/logger';
import { outcomeOf, patternProblem, RULE_CREATE, RULE_DISABLE, RULE_UPDATE } from '../domain/rules';
import type {
  RuleCreateInput,
  RuleHitsPage,
  RuleHitsQuery,
  RuleListQuery,
  RulePage,
  RulePatchInput,
  RuleStore,
  RuleTestInput,
  RuleTestResult,
  RuleView,
} from './ports';

// A17 abuse rules as a service (MOD-09-API-09, P-0498; rules 28–31; TRX-287). Reads, the dry run of
// the test panel on MOD-09-API-02's evaluator (`record: false`: no hit, failure, velocity count or
// restriction), and every change handed to the approval engine.

/** Files an approval request; answers the 202 body, or throws the engine's refusal. */
export type RequestApproval = (input: {
  action: string;
  targetId: string | null;
  change: Record<string, unknown>;
  reason: string;
}) => Promise<unknown>;

export interface SafetyRules {
  list(query: RuleListQuery): Promise<RulePage>;
  hits(id: string, query: RuleHitsQuery): Promise<RuleHitsPage>;
  /** The rule's version (the If-Match value) and kind. */
  version(id: string): Promise<number>;
  create(input: RuleCreateInput, ask: RequestApproval): Promise<unknown>;
  update(id: string, input: RulePatchInput, ask: RequestApproval): Promise<unknown>;
  test(id: string, input: RuleTestInput): Promise<RuleTestResult & { counts: TestCounts }>;
  recordTest: RuleStore['recordTest'];
}

/** What the audit row of a test run keeps: counts only, never the sample (rule 31). */
export interface TestCounts {
  sample_length: number;
  matched_rules: number;
}

export interface SafetyRulesDeps {
  store: RuleStore;
  /** The live active rules of a surface and locale (MOD-09-API-02's source). */
  source: AbuseRuleSource;
  logger: Logger;
}

const refusePattern = (rule: { kind: string; pattern?: string | null }, path: string) => {
  const problem = patternProblem(rule);
  if (problem) {
    throw new ProblemError('validation', { errors: [{ ...problem, path }] });
  }
};

const asRule = (view: RuleView, draft?: RuleTestInput['draft']): AbuseRule => ({
  id: view.id,
  key: view.key,
  kind: draft?.kind ?? view.kind,
  pattern: draft ? (draft.pattern ?? null) : view.pattern,
  action: draft?.action ?? view.action,
  version: view.version,
  threshold: view.threshold,
});

/** A dry-run evaluator over a fixed rule list: nothing is ever recorded. */
const dryRun = (rules: AbuseRule[], logger: Logger) =>
  createAbuseRuleEvaluator({
    source: { activeRules: () => Promise.resolve(rules) },
    hits: { record: () => Promise.resolve() },
    logger,
  });

export const createSafetyRules = (deps: SafetyRulesDeps): SafetyRules => ({
  list: (query) => deps.store.list(query),
  hits: (id, query) => deps.store.hits(id, query),
  version: async (id) => (await deps.store.one(id)).version,
  recordTest: (context, ruleId, counts) => deps.store.recordTest(context, ruleId, counts),

  async create(input, ask) {
    // Rule 29 at once, so a refused pattern never becomes a request; the executor checks again.
    refusePattern(input, 'pattern');
    const { reason, ...change } = input;
    return ask({ action: RULE_CREATE, targetId: null, change, reason });
  },

  async update(id, input, ask) {
    refusePattern(input, 'pattern');
    const { reason, ...change } = input;
    // Q4 (coordinator, 14 Dec 2026): switching a rule off is its own action.
    const action = input.is_active ? RULE_UPDATE : RULE_DISABLE;
    return ask({ action, targetId: id, change, reason });
  },

  async test(id, input) {
    const stored = await deps.store.one(id);
    if (input.draft) refusePattern(input.draft, 'draft.pattern');
    const rule = asRule(stored, input.draft);
    const locale = input.locale ?? 'en';
    const check = { surface: input.surface, text: input.sample, locale };
    // The rule (or draft) alone, wherever it applies.
    const alone = await dryRun([rule], deps.logger).evaluate(check, { record: false });
    // The live set of the surface and locale, with the draft in place of the stored rule.
    const live = await deps.source.activeRules(input.surface, locale);
    const appliesHere = input.draft
      ? input.draft.applies_to.includes(input.surface) &&
        (input.draft.locales.length === 0 ||
          (input.draft.locales as readonly string[]).includes(locale))
      : live.some((r) => r.id === stored.id);
    const others = live.filter((r) => r.id !== stored.id);
    const set = appliesHere
      ? [
          ...others,
          live[0]?.regexCap === undefined ? rule : { ...rule, regexCap: live[0].regexCap },
        ].sort((a, b) => a.key.localeCompare(b.key))
      : others;
    const all = await dryRun(set, deps.logger).evaluate(check, { record: false });
    return {
      rule: outcomeOf(alone.matches),
      rule_set: outcomeOf(all.matches),
      matched_rule_keys: all.matches.map((match) => match.key),
      counts: { sample_length: input.sample.length, matched_rules: all.matches.length },
    };
  },
});
