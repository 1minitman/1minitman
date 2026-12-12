// The API's abuse-rule matcher (`apps/api/src/modules/member-identity/domain/abuse-rules.ts`),
// copied so the worker moderates voice-prompt transcripts with the same text rules as typed prompt
// answers (MOD-04-WRK-02, TRX-207; rule 15). Apps never import each other: `abuse-rules.test.ts`
// fails when the two copies differ below this header.

/** `abuse_rules.applies_to` values [SQL]. */
export type AbuseSurface =
  | 'nickname'
  | 'first_name'
  | 'bio'
  | 'job_title'
  | 'message_early'
  | 'message'
  | 'group_name'
  | 'group_rule'
  | 'dm_note'
  | 'prompt_text'
  | 'status_note'
  | 'report'
  | 'email';

/** `rule_kind_t` [SQL]. */
export type AbuseRuleKind = 'keyword' | 'regex' | 'velocity' | 'classifier';

/** `rule_action_t` [SQL]. */
export type AbuseRuleAction = 'block_inline' | 'warn_receiver' | 'flag' | 'auto_restrict';

/** An active rule that applies to the surface and locale being checked. */
export interface AbuseRule {
  id: string;
  key: string;
  kind: AbuseRuleKind;
  pattern: string | null;
  action: AbuseRuleAction;
}

/** A rule whose pattern matched. */
export interface AbuseRuleMatch {
  ruleId: string;
  key: string;
  action: AbuseRuleAction;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `keyword`: the pattern is a `|`-separated list of literal terms, matched without regard to case
 * where the term does not touch another letter or digit ("admin" matches "Admin" and "x.admin" but
 * not "badminton"). `regex`: the pattern as a case-insensitive regular expression. A pattern that
 * cannot be compiled matches nothing (the caller logs it).
 */
export const compileRule = (rule: Pick<AbuseRule, 'kind' | 'pattern'>): RegExp | null => {
  if (rule.pattern === null) return null;
  try {
    if (rule.kind === 'keyword') {
      const terms = rule.pattern
        .split('|')
        .map((term) => term.trim())
        .filter((term) => term.length > 0)
        .map(escapeRegExp);
      if (terms.length === 0) return null;
      return new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
    }
    if (rule.kind === 'regex') return new RegExp(rule.pattern, 'iu');
    return null;
  } catch {
    return null;
  }
};

/** True when the rule is of a kind this evaluator runs. */
export const isTextRule = (rule: Pick<AbuseRule, 'kind'>): boolean =>
  rule.kind === 'keyword' || rule.kind === 'regex';

/** The rules whose pattern matches `text`, in the order given. */
export const matchRules = (
  rules: readonly AbuseRule[],
  text: string,
  onBadPattern: (rule: AbuseRule) => void = () => undefined,
): AbuseRuleMatch[] => {
  const matches: AbuseRuleMatch[] = [];
  for (const rule of rules) {
    if (!isTextRule(rule)) continue;
    const pattern = compileRule(rule);
    if (!pattern) {
      onBadPattern(rule);
      continue;
    }
    if (pattern.test(text)) matches.push({ ruleId: rule.id, key: rule.key, action: rule.action });
  }
  return matches;
};

/** True when a match refuses the input where it is typed (`block_inline`). */
export const blocksInline = (matches: readonly AbuseRuleMatch[]): boolean =>
  matches.some((match) => match.action === 'block_inline');
