// The API's abuse-rule matcher (`apps/api/src/modules/safety/domain/abuse-rules.ts`), copied so
// the worker moderates voice-prompt transcripts with the same text rules, and the same rule-29
// complexity check, as typed prompt answers (MOD-04-WRK-02, TRX-207; rule 15; MOD-09-API-02,
// P-0482). Apps never import each other: `abuse-rules.test.ts` fails when the two copies differ
// below this header.

import {
  checkRulePattern,
  VelocityThresholdSchema,
  type AbuseRuleAction,
  type AbuseRuleKind,
} from '@1minitman/contracts';

/** `abuse_rules.applies_to`, `rule_kind_t` and `rule_action_t` [SQL], shared with the contracts. */
export type { AbuseRuleAction, AbuseRuleKind, AbuseSurface } from '@1minitman/contracts';

/** An active rule that applies to the surface and locale being checked. */
export interface AbuseRule {
  id: string;
  key: string;
  kind: AbuseRuleKind;
  pattern: string | null;
  action: AbuseRuleAction;
  /** `abuse_rules.version`: bumped by every edit (rule 28, migration 0098). */
  version?: number;
  /** `abuse_rules.threshold` (jsonb); a `velocity` rule's window and count. */
  threshold?: unknown;
  /**
   * `abuse_rules.max_active_regex_per_surface` as the source read it: the most `regex` rules run
   * on one text (rule 29; 0098). Absent: no cap.
   */
  regexCap?: number;
}

/** A rule whose pattern matched. */
export interface AbuseRuleMatch {
  ruleId: string;
  key: string;
  action: AbuseRuleAction;
}

/** Why a rule version could not run (`abuse_rule_failures.reason`, GAP-MOD09-26). */
export type AbuseRuleFailureReason =
  'compile' | 'complexity' | 'timeout' | 'threshold' | 'capacity';

/**
 * Only the first characters of a text are checked, so one long input cannot hold the event loop
 * (rule 29). 2,000 is the longest member text (a chat or group message, `chat.message_max_chars`
 * and its database ceiling); every other checked surface's limit is below it, so no real input is
 * cut. The worst accepted pattern is quadratic in the text, so this length sets its cost.
 */
export const MAX_CHECKED_TEXT = 2000;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export type CompiledRule =
  { ok: true; regex: RegExp } | { ok: false; reason: 'compile' | 'complexity' };

/**
 * `keyword`: the pattern is a `|`-separated list of literal terms, matched without regard to case
 * where the term does not touch another letter or digit ("admin" matches "Admin" and "x.admin" but
 * not "badminton"). `regex`: the pattern as a case-insensitive regular expression, once it passes
 * the complexity check of rule 29 (`checkRulePattern`); a refused pattern never runs.
 */
export const compileRuleChecked = (rule: Pick<AbuseRule, 'kind' | 'pattern'>): CompiledRule => {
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

/** The compiled pattern, or null when the rule cannot run (the caller records why). */
export const compileRule = (rule: Pick<AbuseRule, 'kind' | 'pattern'>): RegExp | null => {
  const compiled = compileRuleChecked(rule);
  return compiled.ok ? compiled.regex : null;
};

/** True when the rule is of a kind matched against the text. */
export const isTextRule = (rule: Pick<AbuseRule, 'kind'>): boolean =>
  rule.kind === 'keyword' || rule.kind === 'regex';

/** Rule 30: `auto_restrict` only on `velocity` and `classifier` rules; any other row is ignored. */
export const isAllowedAction = (rule: Pick<AbuseRule, 'kind' | 'action'>): boolean =>
  rule.action !== 'auto_restrict' || rule.kind === 'velocity' || rule.kind === 'classifier';

/** The text rules whose pattern matches `text`, in the order given. */
export const matchRules = (
  rules: readonly AbuseRule[],
  text: string,
  onBadPattern: (rule: AbuseRule, reason: 'compile' | 'complexity') => void = () => undefined,
): AbuseRuleMatch[] => {
  const matches: AbuseRuleMatch[] = [];
  const checked = text.slice(0, MAX_CHECKED_TEXT);
  for (const rule of rules) {
    if (!isTextRule(rule) || !isAllowedAction(rule)) continue;
    const compiled = compileRuleChecked(rule);
    if (!compiled.ok) {
      onBadPattern(rule, compiled.reason);
      continue;
    }
    if (compiled.regex.test(checked)) {
      matches.push({ ruleId: rule.id, key: rule.key, action: rule.action });
    }
  }
  return matches;
};

/** True when a match refuses the input where it is typed (`block_inline`). */
export const blocksInline = (matches: readonly AbuseRuleMatch[]): boolean =>
  matches.some((match) => match.action === 'block_inline');

/** A `velocity` rule's threshold (GAP-MOD09-29): `count` events on its surfaces in the window. */
export interface VelocityThreshold {
  windowSeconds: number;
  count: number;
}

/** `{"window_seconds": int > 0, "count": int > 0}`, else null (recorded as a `threshold` failure). */
export const parseVelocityThreshold = (threshold: unknown): VelocityThreshold | null => {
  const parsed = VelocityThresholdSchema.safeParse(threshold);
  return parsed.success
    ? { windowSeconds: parsed.data.window_seconds, count: parsed.data.count }
    : null;
};
