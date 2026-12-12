import { z } from 'zod';
import { AdminReasonSchema } from './admin';

// MOD-05-API-06 (P-0402, TRX-216): ban, unban and duplicate resolution (MOD-05 plan §4.1, rules
// 13, 14, 16 and 18). Each is asked here and executed by a second admin's approval
// ([ADM §1.2]); `approver_id` names one, as on every approval-gated write.

const ReasonCode = z.string().regex(/^[a-z_]{3,40}$/);

export const MemberBanRequestSchema = z
  .object({
    reason: AdminReasonSchema,
    /** An active `decision_reasons` code of domain `sanction` (rule 15). */
    reason_code: ReasonCode,
    approver_id: z.uuid().optional(),
  })
  .strict()
  .openapi('MemberBanRequest');

export const MemberUnbanRequestSchema = z
  .object({ reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .strict()
  .openapi('MemberUnbanRequest');

export const DUPLICATE_OUTCOMES = ['ban_evasion', 'innocent'] as const;

/**
 * Rule 16: one account is closed, nothing is merged. A ban-evasion duplicate is banned (with a
 * `reason_code`); an innocent one is scheduled for deletion with the 14-day grace.
 */
export const MemberDuplicateResolveSchema = z
  .object({
    reason: AdminReasonSchema,
    keep_id: z.uuid(),
    close_id: z.uuid(),
    outcome: z.enum(DUPLICATE_OUTCOMES),
    reason_code: ReasonCode.optional(),
    approver_id: z.uuid().optional(),
  })
  .strict()
  .refine((body) => body.keep_id !== body.close_id, {
    path: ['close_id'],
    message: 'The account to close must differ from the one kept.',
  })
  .refine((body) => body.outcome !== 'ban_evasion' || body.reason_code !== undefined, {
    path: ['reason_code'],
    message: 'A ban needs a reason code.',
  })
  .openapi('MemberDuplicateResolve');
