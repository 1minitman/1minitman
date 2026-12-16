import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { Logger } from '../../../platform/logger';
import type { RateLimiter } from '../../../platform/rate-limit';
import {
  createAbuseRuleEvaluator,
  type AbuseFailureRecorder,
  type AbuseHitRecorder,
  type AbuseRuleEvaluator,
  type AbuseRuleSource,
  type RestrictionPort,
  type VelocityCounter,
} from '../application/abuse-rules';
import type { AbuseRule } from '../domain/abuse-rules';

// PostgreSQL and Redis side of the abuse-rule evaluator (MOD-09-API-02, P-0482; first built in
// MOD-03-API-03a). `abuse_rules`, `abuse_rule_hits` and `abuse_rule_failures` hold ids, the surface
// and enums; no statement here carries the checked text (rule 31).

/** Active rules for a surface and locale (`locales` empty means every language). */
export const postgresAbuseRuleSource = (database: Database): AbuseRuleSource => ({
  async activeRules(surface, locale) {
    const rows = await database.db.execute<{
      id: string;
      key: string;
      kind: AbuseRule['kind'];
      pattern: string | null;
      action: AbuseRule['action'];
      version: number;
      threshold: unknown;
      regex_cap: number | null;
    }>(sql`
      SELECT id::text AS id, key, kind::text AS kind, pattern, action::text AS action, version,
             threshold,
             (SELECT (value #>> '{}')::int FROM remote_config
               WHERE key = 'abuse_rules.max_active_regex_per_surface') AS regex_cap
        FROM abuse_rules
       WHERE is_active
         AND ${surface} = ANY (applies_to)
         AND (cardinality(locales) = 0 OR ${locale}::app_locale = ANY (locales))
       ORDER BY key`);
    return rows.map(({ regex_cap: regexCap, ...rule }) =>
      regexCap === null ? rule : { ...rule, regexCap },
    );
  },
});

/** One `abuse_rule_hits` row per match; the matched text is never stored [DD §9]. */
export const postgresAbuseHitRecorder = (database: Database): AbuseHitRecorder => ({
  async record({ matches, surface, userId, subjectRef }) {
    for (const match of matches) {
      await database.db.execute(sql`
        INSERT INTO abuse_rule_hits (rule_id, user_id, surface, subject_ref, action_taken)
        VALUES (${match.ruleId}::uuid, ${userId}::uuid, ${surface}, ${subjectRef}::uuid,
                ${match.action}::rule_action_t)`);
    }
  },
});

/** One `abuse_rule_failures` row (GAP-MOD09-26): the rule, its version, the surface, the reason. */
export const postgresAbuseFailureRecorder = (database: Database): AbuseFailureRecorder => ({
  async record({ ruleId, ruleVersion, surface, reason }) {
    await database.db.execute(sql`
      INSERT INTO abuse_rule_failures (rule_id, rule_version, surface, reason)
      VALUES (${ruleId}::uuid, ${ruleVersion}, ${surface}, ${reason})`);
  },
});

/** The Redis keys of a velocity rule's count for one member, per rule version. */
export const velocityKeys = (ruleId: string, ruleVersion: number, userId: string) => {
  const name = `abuse_rule.${ruleId}.v${ruleVersion}:${userId}`;
  return { counter: `rl:${name}`, lock: `lock:${name}` };
};

/**
 * Velocity counts on the rate-limit counters (GAP-MOD09-29): a sliding window of `count - 1`
 * allowed events, so the `count`-th event in the window is the first one over it.
 */
export const rateLimiterVelocityCounter = (limiter: RateLimiter): VelocityCounter => ({
  async reached({ ruleId, ruleVersion, userId, windowSeconds, count }) {
    if (count <= 1) return true;
    const decision = await limiter.consume(velocityKeys(ruleId, ruleVersion, userId), {
      limit: count - 1,
      windowSeconds,
      algorithm: 'sliding_window',
      lockoutSeconds: null,
    });
    return decision.outcome !== 'allowed';
  },
});

/**
 * PLACEHOLDER (GAP-MOD09-30): no restriction command exists yet (MOD-05), so an `auto_restrict`
 * match is recorded as a hit and logged; no account is restricted. No seeded rule uses it.
 */
export const loggedRestrictions = (logger: Logger): RestrictionPort => ({
  async autoRestrict({ ruleId, surface }) {
    logger.warn('abuse rule asked for a restriction; none is wired yet (GAP-MOD09-30)', {
      rule: ruleId,
      surface,
    });
  },
});

/** The evaluator with every PostgreSQL and Redis part wired, as the API uses it. */
export const postgresAbuseRuleEvaluator = (deps: {
  database: Database;
  logger: Logger;
  /** The rate limiter; without it velocity rules match nothing. */
  limiter?: RateLimiter;
}): AbuseRuleEvaluator =>
  createAbuseRuleEvaluator({
    source: postgresAbuseRuleSource(deps.database),
    hits: postgresAbuseHitRecorder(deps.database),
    failures: postgresAbuseFailureRecorder(deps.database),
    ...(deps.limiter ? { velocity: rateLimiterVelocityCounter(deps.limiter) } : {}),
    restrictions: loggedRestrictions(deps.logger),
    logger: deps.logger,
  });
