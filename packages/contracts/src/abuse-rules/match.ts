// MOD-09 rules 28–29 (P-0482, TRX-275; GAP-MOD09-12, P-1194): how a text abuse rule's pattern
// becomes the regular expression that runs on member text. The API's evaluator and the app's
// instant feedback from the client rule pack (`GET /v1/abuse-rules/pack`) both compile here, so a
// pattern matches the same text in both places.

import { checkRulePattern } from './pattern';

/** The text rule kinds; `velocity` and `classifier` rules have no pattern to run. */
export type TextRuleKind = 'keyword' | 'regex';

/** The compiled pattern, or why it cannot run (`abuse_rule_failures.reason`). */
export type CompiledRule =
  { ok: true; regex: RegExp } | { ok: false; reason: 'compile' | 'complexity' };

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `keyword`: the pattern is a `|`-separated list of literal terms, matched without regard to case
 * where the term does not touch another letter or digit ("admin" matches "Admin" and "x.admin" but
 * not "badminton"). `regex`: the pattern as a case-insensitive regular expression, once it passes
 * the complexity check of rule 29 (`checkRulePattern`); a refused pattern never runs. Any other
 * kind, or no pattern, does not compile.
 */
export const compileRulePattern = (rule: {
  kind: string;
  pattern: string | null;
}): CompiledRule => {
  if (rule.pattern === null) return { ok: false, reason: 'compile' };
  if (rule.kind === 'keyword') {
    const terms = rule.pattern
      .split('|')
      .map((term) => term.trim())
      .filter((term) => term.length > 0)
      .map(escapeRegExp);
    if (terms.length === 0) return { ok: false, reason: 'compile' };
    return {
      ok: true,
      regex: new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.join('|')})(?![\\p{L}\\p{N}])`, 'iu'),
    };
  }
  if (rule.kind !== 'regex') return { ok: false, reason: 'compile' };
  const check = checkRulePattern(rule.pattern);
  if (!check.ok) {
    return { ok: false, reason: check.reason === 'does_not_compile' ? 'compile' : 'complexity' };
  }
  return { ok: true, regex: new RegExp(rule.pattern, 'iu') };
};
