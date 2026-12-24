import { z } from 'zod';
import { AdminReasonSchema } from './admin';
import { APP_LOCALES, IsoCountrySchema } from './primitives';

// MOD-05-API-04 (P-0399, TRX-213): the non-sanction actions on a member [ADM A11] (MOD-05 plan
// §4.1, rules 7, 8 and 17). Every body carries the admin's reason. Responses name what changed,
// never the values: names are personal fields, shown only by the reveal (rule 3).

const NamePart = z.string().trim().min(1).max(40);

/** `PATCH /members/{id}`: account fields only; birth date and member-written text are not here (rule 8). */
export const MemberRectifySchema = z
  .object({
    reason: AdminReasonSchema,
    first_name: NamePart.optional(),
    last_name: NamePart.nullable().optional(),
    locale: z.enum(APP_LOCALES).optional(),
    country: IsoCountrySchema.optional(),
  })
  .strict()
  .refine((body) => ['first_name', 'last_name', 'locale', 'country'].some((key) => key in body), {
    message: 'Name at least one field to change.',
  })
  .openapi('MemberRectify');

export const MemberReasonSchema = z
  .object({ reason: AdminReasonSchema })
  .strict()
  .openapi('MemberReason');

/** Profile fields an admin may clear; there is no way to write them (rule 8). */
export const CLEARABLE_PROFILE_FIELDS = ['bio', 'status_note', 'job_title', 'employer'] as const;

export const MemberContentClearSchema = z
  .object({
    reason: AdminReasonSchema,
    fields: z.array(z.enum(CLEARABLE_PROFILE_FIELDS)).min(1).max(4),
    /** An active `decision_reasons` code of domain `sanction` (GAP-MOD05-09). */
    reason_code: z.string().regex(/^[a-z_]{3,40}$/),
  })
  .strict()
  .openapi('MemberContentClear');

export const MemberActionResultSchema = z
  .object({ member_id: z.uuid(), changed: z.array(z.string()) })
  .openapi('MemberActionResult');

export const MemberSessionsRevokedSchema = z
  .object({ member_id: z.uuid(), revoked: z.number().int().min(0) })
  .openapi('MemberSessionsRevoked');

/** The bulk variant: at most `admin.bulk_action_max` members (A09). */
export const MemberBulkSessionsRevokeSchema = z
  .object({ reason: AdminReasonSchema, member_ids: z.array(z.uuid()).min(1).max(500) })
  .strict()
  .openapi('MemberBulkSessionsRevoke');

export const MemberBulkSessionsRevokedSchema = z
  .object({
    results: z.array(
      z.object({
        member_id: z.uuid(),
        /** `not_found` covers unknown, erased and out-of-scope members alike (rule 2). */
        outcome: z.enum(['revoked', 'not_found']),
        revoked: z.number().int().min(0),
      }),
    ),
  })
  .openapi('MemberBulkSessionsRevoked');

export const COMP_PLANS = ['premium', 'gold'] as const;

/** A comp plan always ends (rule 17). */
export const MemberGrantCreateSchema = z
  .object({ reason: AdminReasonSchema, plan: z.enum(COMP_PLANS), ends_at: z.iso.datetime() })
  .strict()
  .openapi('MemberGrantCreate');

export const MemberGrantSchema = z
  .object({
    grant_id: z.uuid(),
    plan: z.enum(COMP_PLANS),
    ends_at: z.iso.datetime(),
    /** The member's role after `refresh_member_role()`. */
    role: z.string(),
  })
  .openapi('MemberGrant');

/** `billing_credits.reason` values an admin chooses; the others come from lifting a sanction. */
export const ADMIN_CREDIT_REASONS = ['service_issue', 'goodwill'] as const;

export const MemberCreditCreateSchema = z
  .object({
    reason: AdminReasonSchema,
    days: z.number().int().min(1).max(366),
    credit_reason: z.enum(ADMIN_CREDIT_REASONS),
  })
  .strict()
  .openapi('MemberCreditCreate');

export const MemberCreditSchema = z
  .object({
    credit_id: z.uuid(),
    days: z.number().int(),
    /** False until billing applies it (MOD-10; the billing port is a no-op until then). */
    applied: z.boolean(),
  })
  .openapi('MemberCredit');

/**
 * `POST /admin/v1/members/{id}/reverification` (A11 "Ask to re-verify", `users.reverify`; MOD-05
 * plan §4.1; MOD-06 rule 23, P-0967): the audit reason, the request's reason code and an optional
 * note for the case.
 */
export const MemberReverificationCreateSchema = z
  .object({
    reason: AdminReasonSchema,
    reason_code: z.string().regex(/^[a-z_]{3,40}$/),
    note: z.string().min(1).max(1000).optional(),
  })
  .strict()
  .openapi('MemberReverificationCreate');

/** The open request, its case and the new badge application at `face_check`. */
export const MemberReverificationSchema = z
  .object({
    request_id: z.uuid(),
    member_id: z.uuid(),
    case_id: z.uuid(),
    application_id: z.uuid(),
    status: z.literal('open'),
  })
  .openapi('MemberReverification');
