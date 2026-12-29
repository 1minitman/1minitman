import {
  checkRulePattern,
  type ABUSE_TEST_OUTCOMES,
  type RulePatternRefusal,
} from '@1minitman/contracts';
import type { AbuseRuleAction, AbuseRuleMatch } from '../../safety';

// A17 abuse rules as rules without a database (MOD-09-API-09, P-0498; plan §4.3 rules 28–31;
// [ADM A17]; TRX-287). The evaluator and the pattern check are MOD-09-API-02's (#472); this
// module only uses them.

/** The approval actions of a rule change (rule 28; plan §4.1). */
export const RULE_CREATE = 'abuse_rule.create';
export const RULE_UPDATE = 'abuse_rule.update';
export const RULE_DISABLE = 'abuse_rule.disable';
export const RULES_MANAGE = 'abuse_rules.manage';

/** The rule kinds whose pattern runs on text. */
const TEXT_KINDS = ['keyword', 'regex'] as const;

/** A field error, as the approval engine and the routes return it. */
export interface FieldProblem {
  path: string;
  code: 'invalid_format' | 'not_allowed' | 'required';
  message: string;
  /** A refused `regex` pattern only: where the refused construct starts (GAP-MOD09-91, -99). */
  position?: number;
  /** A refused `regex` pattern only: the check's reason, one of `RULE_PATTERN_REFUSALS`. */
  reason?: RulePatternRefusal;
}

/**
 * Rule 29 for a written rule: a `regex` pattern passes the complexity check, a `keyword` pattern
 * has at least one term; other kinds carry no pattern. Rule 30 and "a text rule needs a pattern"
 * are the contract's own refinements.
 */
export const patternProblem = (rule: {
  kind: string;
  pattern?: string | null | undefined;
}): FieldProblem | null => {
  if (!(TEXT_KINDS as readonly string[]).includes(rule.kind)) {
    return rule.pattern
      ? {
          path: 'pattern',
          code: 'not_allowed',
          message: 'Only keyword and regex rules have a pattern',
        }
      : null;
  }
  if (!rule.pattern) return { path: 'pattern', code: 'required', message: 'Required' };
  if (rule.kind === 'keyword') {
    const terms = rule.pattern.split('|').filter((term) => term.trim().length > 0);
    return terms.length > 0
      ? null
      : { path: 'pattern', code: 'invalid_format', message: 'At least one term' };
  }
  const check = checkRulePattern(rule.pattern);
  return check.ok
    ? null
    : {
        path: 'pattern',
        code: 'invalid_format',
        message: `Refused (${check.reason}) at position ${check.position}`,
        // P-1206 (TRX-980): the same refusal as machine-readable fields (GAP-MOD09-91, -99).
        reason: check.reason,
        position: check.position,
      };
};

export type TestOutcome = (typeof ABUSE_TEST_OUTCOMES)[number];

/**
 * What a set of matches does to the text, strongest first: refused where typed, then a warning to
 * the receiver, then a flag. A dry run never counts velocity or runs a classifier, so no
 * `auto_restrict` rule can match in it.
 */
export const outcomeOf = (matches: readonly Pick<AbuseRuleMatch, 'action'>[]): TestOutcome => {
  const actions = new Set<AbuseRuleAction>(matches.map((match) => match.action));
  if (actions.has('block_inline')) return 'block_inline';
  if (actions.has('warn_receiver')) return 'warn_receiver';
  if (actions.has('flag')) return 'flag';
  return 'no_match';
};
