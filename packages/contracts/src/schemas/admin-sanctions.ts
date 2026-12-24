import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { RESTRICTION_KINDS, RESTRICTION_SCOPES } from './safety';
import { ACCOUNT_STATUSES } from './member-me';
import { LadderStepSchema, SANCTION_CATEGORIES } from './sanctions-ladder';

/*
 * A11 restrict, suspend and lift (MOD-05-API-05; plan §4.1, rules 9–12 and 15; TRX-026, TRX-214).
 * Durations come from `safety.sanction_durations`; a reason is an active `decision_reasons` code of
 * domain `sanction`, whose `member_message_key` the member is shown.
 */

/** A `decision_reasons.code` (its CHECK). */
const SanctionReasonCodeSchema = z.string().regex(/^[a-z_]{3,40}$/);

export const AdminMemberIdParamSchema = z.object({ id: z.uuid() });
export const AdminSanctionParamSchema = z.object({ id: z.uuid(), rid: z.uuid() });

export const AdminRestrictionCreateSchema = z
  .strictObject({
    /** At least one of `ck_restr_scope`'s five; all five when left out. */
    scope: z.array(z.enum(RESTRICTION_SCOPES)).min(1).max(RESTRICTION_SCOPES.length).optional(),
    reason_code: SanctionReasonCodeSchema,
    /** One of `safety.sanction_durations.restrict_hours`. */
    duration_hours: z.number().int().positive().optional(),
    /** A custom end, in the future; with neither, the restriction has no end. */
    ends_at: z.iso.datetime({ offset: true }).optional(),
    reason: AdminReasonSchema,
  })
  .refine((body) => !(body.duration_hours && body.ends_at), {
    message: 'Give a duration or an end, not both',
    path: ['ends_at'],
  })
  .openapi('AdminRestrictionCreate');

export const AdminSuspensionCreateSchema = z
  .strictObject({
    reason_code: SanctionReasonCodeSchema,
    /** One of `safety.sanction_durations.suspend_days`; none only with a `permanent_*` reason. */
    days: z.number().int().positive().optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminSuspensionCreate');

export const AdminSanctionLiftSchema = z
  .strictObject({
    /** Paid days to credit back (`billing_credits.days`, 1–366). */
    credit_days: z.number().int().min(1).max(366).optional(),
    reason: AdminReasonSchema,
  })
  .openapi('AdminSanctionLift');

export const AdminSanctionSchema = z
  .object({
    id: z.uuid(),
    member_id: z.uuid(),
    kind: z.enum(RESTRICTION_KINDS),
    scope: z.array(z.enum(RESTRICTION_SCOPES)),
    reason_code: z.string(),
    member_message_key: z.string().nullable(),
    starts_at: z.string(),
    ends_at: z.string().nullable(),
    lifted_at: z.string().nullable(),
    lifted_by: z.uuid().nullable(),
    /** Days credited back on lift (`paid_days_credited`). */
    paid_days_credited: z.number().int().nonnegative(),
    /** The member's account status after the change. */
    account_status: z.enum(ACCOUNT_STATUSES),
  })
  .openapi('AdminSanction');

/** The sanctions a reason may be used for (P-0695, TRX-472; rule 15). */
export const SANCTION_OPTION_ACTIONS = ['restrict', 'suspend', 'ban'] as const;

/**
 * `GET /members/{id}/sanction-options` (P-0695, TRX-472; GAP-MOD05-19): what the A11 dialogs offer
 * for one member. `allowed_actions` is the server's: a reason of the `minor` category is a ban only
 * (rule 15, P-0673), so the console filters by it and never by the category. A reason with no
 * member message cannot be used for a sanction and is left out. No personal data.
 */
export const AdminSanctionOptionsSchema = z
  .object({
    reasons: z.array(
      z
        .object({
          code: SanctionReasonCodeSchema,
          category: z.enum(SANCTION_CATEGORIES),
          label_key: z.string(),
          member_message_key: z.string(),
          is_permanent: z.boolean(),
          allowed_actions: z.array(z.enum(SANCTION_OPTION_ACTIONS)).min(1),
          /** The ladder's suggestion for this member and reason (rule 26); null without a step. */
          suggestion: z
            .object({ step: LadderStepSchema, prior: z.number().int().nonnegative() })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
    /** `safety.sanction_durations`: the offered restriction hours and suspension days. */
    durations: z
      .object({
        restrict_hours: z.array(z.number().int().positive()),
        suspend_days: z.array(z.number().int().positive()),
      })
      .strict(),
  })
  .strict()
  .openapi('AdminSanctionOptions');
export type AdminSanctionOptions = z.infer<typeof AdminSanctionOptionsSchema>;
