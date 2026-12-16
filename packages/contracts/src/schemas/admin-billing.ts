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

// Disputes (MOD-10-API-08b, P-0520; ADM A20; rule 23; TRX-308). Flutterwave's chargebacks, copied
// hourly by `billing.disputes_sync`; an admin accepts one or declines it with a comment
// (`billing.disputes`, with a reason), once, and `billing.sync` sends that to Flutterwave. A lost
// dispute only suggests a restriction (rule 23). The evidence pack is P-0525's.

export const DISPUTE_STATUSES = [
  'needs_response',
  'under_review',
  'won',
  'lost',
  'closed',
] as const;

export const AdminDisputeSchema = z
  .object({
    id: z.uuid(),
    transaction_id: z.uuid(),
    user_id: z.uuid(),
    /** Flutterwave's chargeback id. */
    provider_dispute_id: z.string(),
    reason: z.string(),
    amount_usd_cents: z.number().int(),
    status: z.enum(DISPUTE_STATUSES),
    evidence_due_by: z.iso.datetime({ offset: true }).nullable(),
    /** Open, undecided or not yet sent, and past its due date. */
    overdue: z.boolean(),
    evidence_submitted_at: z.iso.datetime({ offset: true }).nullable(),
    closed_at: z.iso.datetime({ offset: true }).nullable(),
    decision: z.enum(['accepted', 'declined']).nullable(),
    decided_by: z.uuid().nullable(),
    decided_at: z.iso.datetime({ offset: true }).nullable(),
    created_at: z.iso.datetime({ offset: true }),
  })
  .openapi('AdminDispute');

/**
 * The evidence pack's sections (P-0525; ADM A20), in order: the receipt, the terms and privacy
 * notice accepted, the refund policy shown at purchase, proof of service (counts only), where and on
 * what it was bought (country and platform only), the 3-DS result, and the member's support tickets
 * by reference only.
 */
export const EVIDENCE_SECTION_KEYS = [
  'receipt',
  'terms',
  'refund_policy',
  'service',
  'purchase_context',
  'three_ds',
  'communications',
] as const;

export const AdminDisputeEvidenceSectionSchema = z
  .object({
    key: z.enum(EVIDENCE_SECTION_KEYS),
    /** False when we hold nothing for it (the purchase-time fields are GAP-MOD10-83). */
    recorded: z.boolean(),
    /** Kept in the pack; a decline names the sections it keeps. */
    included: z.boolean(),
    /** The section's facts: values and counts, never a member's name, address or words. */
    facts: z.record(z.string(), z.unknown()),
  })
  .openapi('AdminDisputeEvidenceSection');

export const AdminDisputeDetailSchema = z
  .object({
    ...AdminDisputeSchema.shape,
    /** The evidence pack as last built (`POST …/evidence-pack`); empty until built. */
    evidence: z.array(AdminDisputeEvidenceSectionSchema),
    /** The disputed payment. */
    transaction: z.object({
      kind: z.string(),
      status: z.string(),
      amount_usd_cents: z.number().int(),
      product_code: z.string(),
      occurred_at: z.iso.datetime({ offset: true }).nullable(),
    }),
  })
  .openapi('AdminDisputeDetail');

export const AdminDisputeQuerySchema = z
  .object({
    status: z.enum(DISPUTE_STATUSES).optional(),
    transaction_id: z.uuid().optional(),
  })
  .openapi('AdminDisputeQuery');

export const AdminDisputeListSchema = z
  .object({
    /** Soonest due first (those without a date last), then newest; at most 100. */
    items: z.array(AdminDisputeSchema),
  })
  .openapi('AdminDisputeList');

export const AdminDisputeAcceptSchema = z
  .strictObject({ reason: AdminReasonSchema })
  .openapi('AdminDisputeAccept');

export const AdminDisputeSubmitSchema = z
  .strictObject({
    /** Sent to Flutterwave with the decline; Flutterwave keeps at most 500 characters. */
    comment: z.string().trim().min(5).max(500),
    reason: AdminReasonSchema,
    /**
     * The evidence sections kept (data minimisation); the rest are left out of the pack. Absent,
     * the pack stays as built. Flutterwave receives the comment only for now (GAP-MOD10-82).
     */
    sections: z.array(z.enum(EVIDENCE_SECTION_KEYS)).max(7).optional(),
  })
  .openapi('AdminDisputeSubmit');

export const AdminDisputeEvidenceBuildSchema = z
  .strictObject({ reason: AdminReasonSchema })
  .openapi('AdminDisputeEvidenceBuild');
