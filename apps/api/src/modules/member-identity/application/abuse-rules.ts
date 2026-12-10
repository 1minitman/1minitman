import type { Logger } from '../../../platform/logger';
import {
  blocksInline,
  matchRules,
  type AbuseRule,
  type AbuseRuleMatch,
  type AbuseSurface,
} from '../domain/abuse-rules';

/**
 * The abuse-rule evaluator port (ruling R9). Sign-up uses it on `email` (03a) and on
 * `first_name` and `nickname` (03b, 03c); `MOD-09-API-02` adopts the same port for messages and
 * the other surfaces and adds the `velocity` and `classifier` kinds.
 */

export interface AbuseRuleSource {
  /** Active rules for the surface whose `locales` is empty or holds `locale`. */
  activeRules(surface: AbuseSurface, locale: string): Promise<AbuseRule[]>;
}

/** `abuse_rule_hits` [SQL]: one row per matched rule; the matched text is never stored. */
export interface AbuseHitRecorder {
  record(input: {
    matches: readonly AbuseRuleMatch[];
    surface: AbuseSurface;
    userId: string | null;
    subjectRef: string | null;
  }): Promise<void>;
}

export interface AbuseCheck {
  surface: AbuseSurface;
  text: string;
  locale: string;
  /** The member, when there is one (null before an account exists). */
  userId?: string | null;
  /** The row the text belongs to, when there is one. */
  subjectRef?: string | null;
}

export interface AbuseVerdict {
  matches: AbuseRuleMatch[];
  /** A `block_inline` rule matched: the caller refuses the input. */
  blocked: boolean;
}

export interface AbuseRuleEvaluator {
  evaluate(check: AbuseCheck): Promise<AbuseVerdict>;
}

export const createAbuseRuleEvaluator = (deps: {
  source: AbuseRuleSource;
  hits: AbuseHitRecorder;
  logger: Logger;
}): AbuseRuleEvaluator => ({
  async evaluate(check) {
    const rules = await deps.source.activeRules(check.surface, check.locale);
    const matches = matchRules(rules, check.text, (rule) =>
      deps.logger.error('abuse rule pattern does not compile, skipped', { rule: rule.key }),
    );
    if (matches.length > 0) {
      await deps.hits.record({
        matches,
        surface: check.surface,
        userId: check.userId ?? null,
        subjectRef: check.subjectRef ?? null,
      });
    }
    return { matches, blocked: blocksInline(matches) };
  },
});
