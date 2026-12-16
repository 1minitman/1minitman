import type { Logger } from '../../../platform/logger';
import {
  blocksInline,
  compileRuleChecked,
  isAllowedAction,
  isTextRule,
  MAX_CHECKED_TEXT,
  parseVelocityThreshold,
  type AbuseRule,
  type AbuseRuleFailureReason,
  type AbuseRuleMatch,
  type AbuseSurface,
} from '../domain/abuse-rules';

/**
 * The abuse-rule evaluator (MOD-09-API-02, P-0482; MOD-09 rules 28–32; TRX-275). The port and its
 * first version came from MOD-03-API-03 (ruling R9); sign-up, the profile, prompts and chat call
 * it through the same `evaluate`.
 *
 * - Rule 28: compiled rules are kept per rule and `version`; an edit bumps the version (0098), so
 *   the next read compiles the new pattern and a failed version is retried once it is edited.
 * - Rule 29: a `regex` rule runs only after the complexity check (`checkRulePattern`), on at most
 *   `MAX_CHECKED_TEXT` characters, and a rule over `budgetMs` (50 ms) is recorded as a `timeout` failure
 *   and skipped until it is edited. The check is the guard; the budget is the backstop.
 * - Rule 30: an `auto_restrict` rule that is not `velocity` or `classifier` is ignored.
 * - Rule 31: hits and failures carry ids, the surface and enums only, never the text; a dry run
 *   (`record: false`, the A17 test panel) writes nothing and counts nothing.
 * - Velocity (GAP-MOD09-29): the member's events on the rule's surfaces are counted per rule
 *   version in a sliding window; the rule matches from the `count`-th event in the window.
 * - `auto_restrict` goes to a `RestrictionPort` (GAP-MOD09-30); `flag` records the hit only.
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

/** `abuse_rule_failures` (GAP-MOD09-26): a rule version that could not run; no text, no member. */
export interface AbuseFailureRecorder {
  record(input: {
    ruleId: string;
    ruleVersion: number;
    surface: AbuseSurface;
    reason: AbuseRuleFailureReason;
  }): Promise<void>;
}

/** Counts one event of the member for a velocity rule; true from the `count`-th in the window. */
export interface VelocityCounter {
  reached(input: {
    ruleId: string;
    ruleVersion: number;
    userId: string;
    windowSeconds: number;
    count: number;
  }): Promise<boolean>;
}

/** Where an `auto_restrict` match goes (GAP-MOD09-30: MOD-05's restriction command). */
export interface RestrictionPort {
  autoRestrict(input: { userId: string; ruleId: string; surface: AbuseSurface }): Promise<void>;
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

export interface EvaluateOptions {
  /** False for a dry run: no hit, failure, velocity count or restriction (rule 31). */
  record?: boolean;
}

export interface AbuseRuleEvaluator {
  evaluate(check: AbuseCheck, options?: EvaluateOptions): Promise<AbuseVerdict>;
}

/**
 * Rule 29's backstop: a rule taking longer than this on one text is skipped until edited. The
 * complexity check keeps every accepted pattern well under it: about four milliseconds at worst
 * for the one unbounded repeat over `MAX_CHECKED_TEXT` (2,000) adversarial characters, under one
 * with bounded repeats only
 * (abuse-rules.test.ts measures each shape against this budget).
 */
export const RULE_TIME_BUDGET_MS = 50;

/**
 * The most one whole `evaluate` may take with `abuse_rules.max_active_regex_per_surface` at its
 * highest allowed value (10) and every rule of the slowest accepted shape, on `MAX_CHECKED_TEXT`
 * adversarial characters: about 150 to 170 ms measured, under half of this (abuse-rules.test.ts
 * measures it). At the default of 5, and on the 2,000 characters of the longest member text, it is
 * a quarter of that or less.
 */
export const EVALUATE_TIME_BUDGET_MS = 400;

type CacheEntry =
  | { version: number; state: 'ready'; regex: RegExp }
  | { version: number; state: 'failed'; reason: AbuseRuleFailureReason };

export const createAbuseRuleEvaluator = (deps: {
  source: AbuseRuleSource;
  hits: AbuseHitRecorder;
  failures?: AbuseFailureRecorder;
  velocity?: VelocityCounter;
  restrictions?: RestrictionPort;
  logger: Logger;
  budgetMs?: number;
  now?: () => number;
}): AbuseRuleEvaluator => {
  const budget = deps.budgetMs ?? RULE_TIME_BUDGET_MS;
  const now = deps.now ?? (() => performance.now());
  /** Per rule id: the version last compiled and its outcome; one entry per rule. */
  const cache = new Map<string, CacheEntry>();

  const fail = async (
    rule: AbuseRule,
    version: number,
    surface: AbuseSurface,
    reason: AbuseRuleFailureReason,
    record: boolean,
  ) => {
    if (!record) return;
    cache.set(rule.id, { version, state: 'failed', reason });
    deps.logger.error('abuse rule skipped', { rule: rule.key, version, reason });
    await deps.failures?.record({ ruleId: rule.id, ruleVersion: version, surface, reason });
  };

  const textMatch = async (
    rule: AbuseRule,
    version: number,
    text: string,
    surface: AbuseSurface,
    record: boolean,
  ): Promise<boolean> => {
    const cached = cache.get(rule.id);
    let regex: RegExp;
    if (cached?.version === version) {
      if (cached.state === 'failed') return false;
      regex = cached.regex;
    } else {
      const compiled = compileRuleChecked(rule);
      if (!compiled.ok) {
        await fail(rule, version, surface, compiled.reason, record);
        return false;
      }
      regex = compiled.regex;
      if (record) cache.set(rule.id, { version, state: 'ready', regex });
    }
    const started = now();
    const matched = regex.test(text);
    if (now() - started > budget) await fail(rule, version, surface, 'timeout', record);
    return matched;
  };

  const velocityMatch = async (
    rule: AbuseRule,
    version: number,
    check: AbuseCheck,
    record: boolean,
  ): Promise<boolean> => {
    if (!record || !deps.velocity || !check.userId) return false;
    const cached = cache.get(rule.id);
    if (cached?.version === version && cached.state === 'failed') return false;
    const threshold = parseVelocityThreshold(rule.threshold);
    if (!threshold) {
      await fail(rule, version, check.surface, 'threshold', record);
      return false;
    }
    return deps.velocity.reached({
      ruleId: rule.id,
      ruleVersion: version,
      userId: check.userId,
      windowSeconds: threshold.windowSeconds,
      count: threshold.count,
    });
  };

  return {
    async evaluate(check, options = {}) {
      const record = options.record !== false;
      const rules = await deps.source.activeRules(check.surface, check.locale);
      const text = check.text.slice(0, MAX_CHECKED_TEXT);
      const matches: AbuseRuleMatch[] = [];
      let regexRun = 0;
      for (const rule of rules) {
        if (!isAllowedAction(rule)) continue;
        const version = rule.version ?? 1;
        if (rule.kind === 'regex') {
          // Rule 29: past the cap (a cap lowered below what is active), the rest wait, recorded.
          if (rule.regexCap !== undefined && regexRun >= rule.regexCap) {
            const cached = cache.get(rule.id);
            if (!(cached?.version === version && cached.state === 'failed')) {
              await fail(rule, version, check.surface, 'capacity', record);
            }
            continue;
          }
          regexRun += 1;
        }
        const matched = isTextRule(rule)
          ? await textMatch(rule, version, text, check.surface, record)
          : rule.kind === 'velocity'
            ? await velocityMatch(rule, version, check, record)
            : false;
        if (matched) matches.push({ ruleId: rule.id, key: rule.key, action: rule.action });
      }
      if (record && matches.length > 0) {
        await deps.hits.record({
          matches,
          surface: check.surface,
          userId: check.userId ?? null,
          subjectRef: check.subjectRef ?? null,
        });
        const userId = check.userId;
        if (userId && deps.restrictions) {
          for (const match of matches.filter((m) => m.action === 'auto_restrict')) {
            await deps.restrictions.autoRestrict({
              userId,
              ruleId: match.ruleId,
              surface: check.surface,
            });
          }
        }
      }
      return { matches, blocked: blocksInline(matches) };
    },
  };
};
