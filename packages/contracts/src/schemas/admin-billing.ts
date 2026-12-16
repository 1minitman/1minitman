import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';

// Admin refunds (MOD-10-API-08a, P-0519; plan §4.3 A20; rules 13–15; TRX-308). Every admin refund
// is approved by a second admin first (rule 14; `billing.refund_large`, the threshold being 0);
// once approved, `billing.sync` asks the provider and records the outcome. App Store purchases are
// refunded by Apple, never by us (rule 13): asking answers 409 `store_billed`.

/** The reasons an admin may give; `badge_not_approved` and `store_refund` are the system's own. */
export const ADMIN_REFUND_REASONS = [
  'customer_request',
  'duplicate',
  'service_issue',
  'goodwill',
] as const;
export const REFUND_ACCESS_ACTIONS = [
  'keep_until_period_end',
  'revoke_now',
  'not_applicable',
] as const;
export const REFUND_STATUSES = [
  'pending_approval',
  'pending',
  'processing',
  'succeeded',
  'failed',
  'cancelled',
] as const;

export const AdminRefundCreateSchema = z
  .strictObject({
    transaction_id: z.uuid(),
    /** At most what was paid less the refunds already asked for or made (rule 15). */
    amount_usd_cents: z.number().int().min(1).max(100_000_000),
    refund_reason: z.enum(ADMIN_REFUND_REASONS),
    /** Absent: `revoke_now` for a plan, `not_applicable` for the badge (GAP-MOD10-65). */
    access_action: z.enum(REFUND_ACCESS_ACTIONS).optional(),
    reason: AdminReasonSchema,
    approver_id: z.uuid().optional(),
  })
  .openapi('AdminRefundCreate');

export const AdminRefundSchema = z
  .object({
    id: z.uuid(),
    /** `RF-n`. */
    public_ref: z.string(),
    transaction_id: z.uuid(),
    amount_usd_cents: z.number().int(),
    reason: z.string(),
    status: z.enum(REFUND_STATUSES),
    initiated_by: z.enum(['system', 'admin']),
    admin_id: z.uuid().nullable(),
    approval_id: z.uuid().nullable(),
    provider_refund_id: z.string().nullable(),
    access_action: z.enum(REFUND_ACCESS_ACTIONS).nullable(),
    failure_message: z.string().nullable(),
    attempts: z.number().int(),
    /**
     * An App Store refund the member asks Apple for (rule 13): recorded `pending`, settled when
     * Apple refunds, never by us; `false` for a refund we are processing.
     */
    store_guided: z.boolean(),
    /**
     * Why the refund waits for an admin: the provider's answer was lost or unclear
     * (`provider_answer_lost`, `provider_answer_unreadable`, `provider_lookup_refused`,
     * `provider_has_no_refund`, `provider_no_answer`); nothing more is sent while it is set.
     */
    attention: z.string().nullable(),
    created_at: z.iso.datetime({ offset: true }),
    completed_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .openapi('AdminRefund');

export const AdminRefundQuerySchema = z
  .object({
    transaction_id: z.uuid().optional(),
    status: z.enum(REFUND_STATUSES).optional(),
  })
  .openapi('AdminRefundQuery');

export const AdminRefundListSchema = z
  .object({
    /** Newest first; at most 100. */
    items: z.array(AdminRefundSchema),
  })
  .openapi('AdminRefundList');
