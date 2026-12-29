import { z } from '@hono/zod-openapi';
import { RESTRICTION_SCOPES } from './safety';

/*
 * The sanctions ladder (`remote_config` key `safety.sanctions_ladder`; MOD-09 plan §4.3 rules
 * 26–27, §4.4; [ADM A16]; [DD §13B.3]; AD-29). Shared by the API, which validates a write, and
 * the console, which shows the same problems inline before sending.
 *
 * Reading accepts the seeded ladder, whose categories other than `minor` have no steps yet
 * (GAP-MOD09-13). Writing (`sanctionsLadderProblems`) refuses a category with no step, so the
 * T&S lead sets every category before the first edit is approved.
 */

/** The categories of the seeded ladder, in seed order. */
export const SANCTION_CATEGORIES = [
  'minor',
  'fake',
  'harass',
  'photos',
  'money',
  'offline',
  'contact_details',
  'other',
  'abuse_rule',
  'chargeback',
  'ban_evasion',
] as const;
export type SanctionCategory = (typeof SANCTION_CATEGORIES)[number];

/** Rule 27: a step is only one of these. */
export const LADDER_STEP_ACTIONS = ['warn', 'restrict', 'suspend', 'ban'] as const;
export type LadderStepAction = (typeof LADDER_STEP_ACTIONS)[number];

/** Ten years, the longest duration or look-back the contract accepts. */
export const LADDER_MAX_HOURS = 87_600;
export const LADDER_MAX_LOOKBACK_DAYS = 3_650;
export const LADDER_MAX_STEPS = 10;

export const LadderStepSchema = z
  .strictObject({
    action: z.enum(LADDER_STEP_ACTIONS),
    /** Hours; restrict and suspend only. Left out: open-ended. */
    duration_hours: z.number().int().min(1).max(LADDER_MAX_HOURS).optional(),
    /** Restrict only; the five restriction scopes. Left out: all five. */
    scope: z.array(z.enum(RESTRICTION_SCOPES)).min(1).max(RESTRICTION_SCOPES.length).optional(),
  })
  .openapi('SanctionsLadderStep');
export type LadderStep = z.infer<typeof LadderStepSchema>;

export const LadderCategorySchema = z
  .strictObject({
    /** Days of the member's `moderation_actions` the suggestion counts; null: all time. */
    lookback_days: z.number().int().min(1).max(LADDER_MAX_LOOKBACK_DAYS).nullable(),
    steps: z.array(LadderStepSchema).max(LADDER_MAX_STEPS),
  })
  .openapi('SanctionsLadderCategory');
export type LadderCategory = z.infer<typeof LadderCategorySchema>;

const categories = Object.fromEntries(
  SANCTION_CATEGORIES.map((category) => [category, LadderCategorySchema]),
) as Record<SanctionCategory, typeof LadderCategorySchema>;

/**
 * The ladder as stored and served. The seed's documentation members (`step_shape`,
 * `reason_codes`) are not part of it: reason codes live in `decision_reasons`.
 */
export const SanctionsLadderSchema = z
  .strictObject({
    version: z.number().int().min(1),
    categories: z.strictObject(categories),
  })
  .openapi('SanctionsLadder');
export type SanctionsLadder = z.infer<typeof SanctionsLadderSchema>;

/**
 * `GET /admin/v1/sanctions/ladder`: the ladder and, P-1204 (GAP-MOD09-93), the change to it
 * waiting for a second admin, if any (the newest pending `sanctions.ladder.update` not past its
 * expiry). The stored and written ladder stays `SanctionsLadderSchema`.
 */
export const AdminSanctionsLadderSchema = SanctionsLadderSchema.extend({
  pending_approval_id: z.uuid().nullable(),
}).openapi('AdminSanctionsLadder');

export const LADDER_PROBLEM_CODES = [
  'no_steps',
  'minor_not_ban',
  'step_after_ban',
  'duration_not_allowed',
  'scope_not_allowed',
] as const;
export type LadderProblemCode = (typeof LADDER_PROBLEM_CODES)[number];

export interface LadderProblem {
  category: SanctionCategory;
  /** Index of the step at fault; absent for a problem of the whole category. */
  step?: number;
  code: LadderProblemCode;
}

/**
 * What stops a well-formed ladder from being saved (rule 27; [ADM A16] validator): every
 * category has a step; `minor` is exactly one `ban`; nothing follows a `ban`; a duration only on
 * restrict or suspend (a ban never ends, `account_restrictions` CHECK); a scope only on restrict.
 * Empty when the ladder may be saved.
 */
export const sanctionsLadderProblems = (ladder: SanctionsLadder): LadderProblem[] => {
  const problems: LadderProblem[] = [];
  for (const category of SANCTION_CATEGORIES) {
    const { steps } = ladder.categories[category];
    if (steps.length === 0) {
      problems.push({ category, code: 'no_steps' });
      continue;
    }
    if (category === 'minor' && (steps.length !== 1 || steps[0]!.action !== 'ban')) {
      problems.push({ category, code: 'minor_not_ban' });
    }
    steps.forEach((step, index) => {
      if (index > 0 && steps[index - 1]!.action === 'ban') {
        problems.push({ category, step: index, code: 'step_after_ban' });
      }
      if (step.duration_hours !== undefined && !['restrict', 'suspend'].includes(step.action)) {
        problems.push({ category, step: index, code: 'duration_not_allowed' });
      }
      if (step.scope !== undefined && step.action !== 'restrict') {
        problems.push({ category, step: index, code: 'scope_not_allowed' });
      }
    });
  }
  return problems;
};

/** The ladder a `PUT /admin/v1/sanctions/ladder` accepts: well formed and without problems. */
export const SanctionsLadderWriteSchema = SanctionsLadderSchema.superRefine((ladder, ctx) => {
  for (const problem of sanctionsLadderProblems(ladder)) {
    ctx.addIssue({
      code: 'custom',
      path:
        problem.step === undefined
          ? ['categories', problem.category, 'steps']
          : ['categories', problem.category, 'steps', problem.step],
      message: problem.code,
      params: { field_code: 'not_allowed', ladder_problem: problem.code },
    });
  }
}).openapi('SanctionsLadderWrite');
