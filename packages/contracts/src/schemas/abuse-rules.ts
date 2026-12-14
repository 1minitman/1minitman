import { z } from '@hono/zod-openapi';

/*
 * The abuse-rule vocabulary (MOD-09 plan §3.1, §4.3 rules 28–31; [SQL] `rule_kind_t`,
 * `rule_action_t`, `abuse_rules.applies_to`). Shared by the admin rule contracts (MOD-09-API-01)
 * and the evaluator (MOD-09-API-02); both carry this file unchanged.
 */

/** `rule_kind_t` [SQL], in baseline order. */
export const RULE_KINDS = ['keyword', 'regex', 'velocity', 'classifier'] as const;
export const AbuseRuleKindSchema = z.enum(RULE_KINDS);
export type AbuseRuleKind = z.infer<typeof AbuseRuleKindSchema>;

/** `rule_action_t` [SQL], in baseline order. */
export const RULE_ACTIONS = ['block_inline', 'warn_receiver', 'flag', 'auto_restrict'] as const;
export const AbuseRuleActionSchema = z.enum(RULE_ACTIONS);
export type AbuseRuleAction = z.infer<typeof AbuseRuleActionSchema>;

/** The `abuse_rules.applies_to` CHECK [SQL], in baseline order (v3.4 adds `report`, `email`). */
export const ABUSE_RULE_SURFACES = [
  'nickname',
  'first_name',
  'bio',
  'job_title',
  'message_early',
  'message',
  'group_name',
  'group_rule',
  'dm_note',
  'prompt_text',
  'status_note',
  'report',
  'email',
] as const;
export const AbuseSurfaceSchema = z.enum(ABUSE_RULE_SURFACES);
export type AbuseSurface = z.infer<typeof AbuseSurfaceSchema>;

/**
 * A `velocity` rule's `threshold` [ADM A17]: the rule matches from the `count`-th event of a
 * member on its surfaces within `window_seconds` (GAP-MOD09-29).
 */
export const VelocityThresholdSchema = z.object({
  window_seconds: z.number().int().positive(),
  count: z.number().int().positive(),
});
export type VelocityThreshold = z.infer<typeof VelocityThresholdSchema>;
