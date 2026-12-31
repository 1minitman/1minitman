import { z } from '@hono/zod-openapi';
import { DISPUTE_STATUSES } from './dispute-status';
import { AdminReasonSchema } from './admin';
import { cursorPage, directedListQuerySchema, PAGE_LIMITS } from './pagination';
import { CursorSchema } from './primitives';
import { PLAN_PRICE_PROVIDERS } from './plans';
import { boundedText } from './text';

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
    /**
     * P-1301 (TRX-1075): a payment kept as `renewal_unmatched` (a Flutterwave charge on the
     * member's own live plan, P-1297) may be a real renewal. Its refund is refused with 409
     * `renewal_unmatched_review` unless this is `true`, after the admin has checked the plan.
     */
    confirm_unmatched_renewal: z.boolean().optional(),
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
    // P-0939 (TRX-714, GAP-MOD10-117): A20's member, product and provider columns.
    /** The paying member, by the name members see (`profiles.nickname`; null without a profile). */
    member: z.object({ id: z.uuid(), nickname: z.string().nullable() }),
    /** `products.code` of the refunded transaction. */
    product: z.string(),
    /** `payment_provider_t` of the refunded transaction. */
    provider: z.enum(PLAN_PRICE_PROVIDERS),
  })
  .openapi('AdminRefund');

/** `refund_reason_t`: the admin's reasons and the system's own. */
export const REFUND_REASONS = [
  ...ADMIN_REFUND_REASONS,
  'badge_not_approved',
  'store_refund',
] as const;

export const AdminRefundQuerySchema = z
  .object({
    transaction_id: z.uuid().optional(),
    status: z.enum(REFUND_STATUSES).optional(),
    // P-0939 (TRX-714): A20's filters, each optional and combined with AND.
    reason: z.enum(REFUND_REASONS).optional(),
    provider: z.enum(PLAN_PRICE_PROVIDERS).optional(),
    initiated_by: z.enum(['system', 'member', 'admin']).optional(),
    /** Created at or after (inclusive). */
    created_from: z.iso.datetime({ offset: true }).optional(),
    /** Created before (exclusive). */
    created_to: z.iso.datetime({ offset: true }).optional(),
    amount_min_usd_cents: z.coerce.number().int().min(0).optional(),
    amount_max_usd_cents: z.coerce.number().int().min(0).optional(),
    /** Keyset paging, newest first (P-0939); 100 by default, as before. */
    limit: z.coerce.number().pipe(z.literal(PAGE_LIMITS)).default(100),
    cursor: CursorSchema.optional(),
  })
  .openapi('AdminRefundQuery');

/** P-0939 (TRX-714): retry a failed refund, approved by a second admin as a new one is. */
export const AdminRefundRetrySchema = z
  .strictObject({ reason: AdminReasonSchema, approver_id: z.uuid().optional() })
  .openapi('AdminRefundRetry');

export const AdminRefundListSchema = z
  .object({
    /** Newest first, a page of `limit` (P-0939). */
    items: z.array(AdminRefundSchema),
    next_cursor: CursorSchema.nullable(),
    has_more: z.boolean(),
  })
  .openapi('AdminRefundList');

// Disputes (MOD-10-API-08b, P-0520; ADM A20; rule 23; TRX-308). Flutterwave's chargebacks, copied
// hourly by `billing.disputes_sync`; an admin accepts one or declines it with a comment
// (`billing.disputes`, with a reason), once, and `billing.sync` sends that to Flutterwave. A lost
// dispute only suggests a restriction (rule 23). The evidence pack is P-0525's.

export { DISPUTE_STATUSES };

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

// MOD-10-API-10a (P-0523): admin billing reads.
// Admin billing reads (MOD-10-API-10a, P-0523; plan §4.1 "Admin"; [ADM A19], [ADM A21], [ADM A22],
// [ADM A23]; TRX-311). Read-only: the writes (replay, resync, "Mark explained", prices, matrix,
// exports) are MOD-10-API-10b (P-0524) and refunds are MOD-10-API-08 (P-0519). The admin sees
// vendor references, which the member API never does (TRX-298).

const at = z.iso.datetime();
const atOrNull = at.nullable();
const uuid = z.uuid();
const PLAN = z.enum(['free', 'premium', 'gold']);
const PROVIDER = z.enum(['app_store', 'google_play', 'flutterwave', 'stripe', 'crypto']);
const ENVIRONMENT = z.enum(['production', 'sandbox']);

export const AdminBillingIdParamSchema = z.object({ id: uuid });
export const AdminUserIdParamSchema = z.object({ user_id: uuid });

// ---------------------------------------------------------------------- A19 subscriptions

/**
 * P-1203 (TRX-977; GAP-MOD10-41; TRX-300): a store trial started on an identity already used for a
 * trial, or on none, is flagged on its event (`subscription_events.details.trial_flag`) by
 * billing.sync; the store has granted it, so nothing is revoked and staff review it in A19.
 */
export const TRIAL_FLAGS = ['trial_already_used', 'identity_unavailable'] as const;
const TRIAL_FLAG = z.enum(TRIAL_FLAGS);

/**
 * P-1305 (TRX-1079; GAP-MOD10-101): a store Premium or Gold purchase by a member not verified when
 * billing.sync records it is honoured (the store cannot refuse it) and its purchase event flagged
 * (`subscription_events.details.review_flag`) for A19's review; gated features still check
 * verification. The flag stays if the member verifies later.
 */
export const REVIEW_FLAGS = ['verification_required'] as const;
const REVIEW_FLAG = z.enum(REVIEW_FLAGS);

export const AdminSubscriptionsQuerySchema = z.object({
  ...directedListQuerySchema(['created_at:desc', 'created_at:asc'], 'created_at:desc').shape,
  user_id: uuid.optional(),
  status: z.string().max(20).optional(),
  provider: PROVIDER.optional(),
  environment: ENVIRONMENT.optional(),
  /** P-1203: subscriptions with a flagged store trial; `any` for either flag. */
  trial_flag: z.enum(['any', ...TRIAL_FLAGS]).optional(),
  /** P-1305: subscriptions with a purchase flagged for review; `any` for any review flag. */
  review_flag: z.enum(['any', ...REVIEW_FLAGS]).optional(),
});

export const AdminSubscriptionSchema = z
  .object({
    id: uuid,
    user_id: uuid,
    plan: PLAN,
    provider: PROVIDER,
    environment: ENVIRONMENT,
    status: z.string(),
    provider_subscription_id: z.string(),
    current_period_end: at,
    cancel_at_period_end: z.boolean(),
    grace_ends_at: atOrNull,
    trial_end: atOrNull,
    scheduled_plan: PLAN.nullable(),
    scheduled_change_at: atOrNull,
    /** Why a paused plan is paused: a MOD-05 suspension, the store, or an admin (P-0875; P-0912). */
    paused_reason: z.enum(['suspension', 'store_pause', 'admin']).nullable(),
    /** P-1203: the flag on the subscription's latest flagged store-trial event; null when none. */
    trial_flag: TRIAL_FLAG.nullable(),
    /** P-1305: the review flag on the subscription's latest flagged event; null when none. */
    review_flag: REVIEW_FLAG.nullable(),
    created_at: at,
  })
  .openapi('AdminSubscription');
export const AdminSubscriptionPageSchema =
  cursorPage(AdminSubscriptionSchema).openapi('AdminSubscriptionPage');

export const AdminTransactionSchema = z
  .object({
    id: uuid,
    user_id: uuid,
    subscription_id: uuid.nullable(),
    product: z.string(),
    provider: PROVIDER,
    provider_transaction_id: z.string(),
    environment: ENVIRONMENT,
    kind: z.string(),
    status: z.string(),
    amount_usd_cents: z.number().int(),
    proration_credit_usd_cents: z.number().int(),
    charged_amount_minor: z.number().int().nullable(),
    charged_currency: z.string().nullable(),
    /** P-1331 (TRX-030, GAP-STD15-02): the charged amount pre-formatted (`$9.75`, `15000.00 NGN`); null when it cannot be formatted. */
    charged_display: z.string().nullable(),
    payment_method: z.string(),
    three_ds_required: z.boolean().nullable(),
    failure_code: z.string().nullable(),
    fulfilment_pending_at: atOrNull,
    occurred_at: at,
  })
  .openapi('AdminTransaction');

export const AdminSubscriptionDetailSchema = z
  .object({
    subscription: AdminSubscriptionSchema,
    /** The timeline, oldest first. */
    events: z.array(
      z.object({
        event: z.string(),
        from_plan: PLAN.nullable(),
        to_plan: PLAN.nullable(),
        /** P-1203: a flagged store trial's flag on its event; null otherwise. */
        trial_flag: TRIAL_FLAG.nullable(),
        /** P-1305: a purchase flagged for review on its event; null otherwise. */
        review_flag: REVIEW_FLAG.nullable(),
        occurred_at: at,
      }),
    ),
    grants: z.array(
      z.object({
        id: uuid,
        source: z.string(),
        plan: PLAN.nullable(),
        starts_at: at,
        ends_at: atOrNull,
        revoked_at: atOrNull,
      }),
    ),
    /** The subscription's money rows, newest first (at most 100). */
    transactions: z.array(AdminTransactionSchema),
    trial: z
      .object({
        id: uuid,
        started_at: at,
        ends_at: at,
        converted_at: atOrNull,
        cancelled_at: atOrNull,
      })
      .nullable(),
    /** The member's saved BL6 choice, when there is one. */
    lapse_choice: z
      .object({ to_role: z.string().nullable(), hide_until: atOrNull, created_at: at })
      .nullable(),
  })
  .openapi('AdminSubscriptionDetail');

// ---------------------------------------------------------------------- A19 transactions

export const AdminTransactionsQuerySchema = z.object({
  ...directedListQuerySchema(['occurred_at:desc', 'occurred_at:asc'], 'occurred_at:desc').shape,
  user_id: uuid.optional(),
  subscription_id: uuid.optional(),
  status: z.string().max(30).optional(),
  kind: z.string().max(30).optional(),
  provider: PROVIDER.optional(),
  environment: ENVIRONMENT.optional(),
});
export const AdminTransactionPageSchema =
  cursorPage(AdminTransactionSchema).openapi('AdminTransactionPage');

export const AdminTransactionDetailSchema = z
  .object({
    transaction: AdminTransactionSchema,
    invoice: z
      .object({
        id: uuid,
        number: z.string(),
        total_usd_cents: z.number().int(),
        rendered: z.boolean(),
      })
      .nullable(),
    refunds: z.array(
      z.object({
        id: uuid,
        amount_usd_cents: z.number().int(),
        status: z.string(),
        reason: z.string(),
        created_at: at,
      }),
    ),
  })
  .openapi('AdminTransactionDetail');

/**
 * Why a paid row waits (GAP-MOD10-29, GAP-MOD10-60; `transactions.failure_code`).
 * `renewal_unmatched` (P-1297, P-1301): a Flutterwave charge on the member's own live plan, which
 * may be a real renewal; it is looked into before any refund.
 */
export const PENDING_CAUSES = [
  'subscription_exists',
  'subscription_changed',
  'badge_unfulfilled',
  'renewal_unmatched',
  'other',
] as const;

/** P-1301: what settles a waiting row: look into it first, or refund it. */
export const PENDING_NEXT_STEPS = ['investigate', 'refund'] as const;

export const AdminPendingFulfilmentQuerySchema = z.object({
  ...directedListQuerySchema(['fulfilment_pending_at:asc'], 'fulfilment_pending_at:asc').shape,
});
export const AdminPendingFulfilmentSchema = z
  .object({
    transaction: AdminTransactionSchema,
    cause: z.enum(PENDING_CAUSES),
    /**
     * P-1301 (TRX-1075): `investigate` for a `renewal_unmatched` row (check the member's plan before
     * any refund; its refund needs `confirm_unmatched_renewal`), `refund` for every other row.
     */
    next_step: z.enum(PENDING_NEXT_STEPS),
    /** The refund form that settles it (A20, MOD-10-API-08): `POST` there with this transaction. */
    refund_path: z.literal('/admin/v1/billing/refunds'),
    /** P-1301: the transaction's own A19 detail route (`GET /admin/v1/billing/transactions/{id}`). */
    investigate_path: z.string(),
  })
  .openapi('AdminPendingFulfilment');
export const AdminPendingFulfilmentPageSchema = cursorPage(AdminPendingFulfilmentSchema).openapi(
  'AdminPendingFulfilmentPage',
);

// ---------------------------------------------------------------------- A19 invoices

export const AdminInvoicesQuerySchema = z.object({
  ...directedListQuerySchema(['issued_at:desc', 'issued_at:asc'], 'issued_at:desc').shape,
  user_id: uuid.optional(),
});
export const AdminInvoiceSchema = z
  .object({
    id: uuid,
    number: z.string(),
    user_id: uuid,
    transaction_id: uuid,
    total_usd_cents: z.number().int(),
    billed_via: PROVIDER,
    issued_at: at,
    rendered: z.boolean(),
  })
  .openapi('AdminInvoice');
export const AdminInvoicePageSchema = cursorPage(AdminInvoiceSchema).openapi('AdminInvoicePage');
export const AdminInvoicePdfLinkSchema = z
  .object({ url: z.url(), expires_at: at })
  .openapi('AdminInvoicePdfLink');

// ---------------------------------------------------------------------- A19 drift, webhooks, reconciliation

export const AdminRoleDriftSchema = z
  .object({
    items: z.array(
      z.object({
        user_id: uuid,
        cached_role: z.string().nullable(),
        computed_role: z.string().nullable(),
        cached_plan: PLAN.nullable(),
        computed_plan: PLAN.nullable(),
      }),
    ),
    /** True when more than the 500 shown drifted. */
    truncated: z.boolean(),
  })
  .openapi('AdminRoleDrift');

export const AdminWebhooksQuerySchema = z.object({
  ...directedListQuerySchema(['received_at:desc', 'received_at:asc'], 'received_at:desc').shape,
  provider: z.enum(['revenuecat', 'flutterwave']).optional(),
  status: z.enum(['received', 'processing', 'processed', 'failed', 'ignored']).optional(),
});
export const AdminWebhookSchema = z
  .object({
    id: uuid,
    provider: z.string(),
    event_id: z.string(),
    event_type: z.string(),
    signature_valid: z.boolean(),
    status: z.string(),
    attempts: z.number().int(),
    /** The last attempt's error code, when it failed. */
    last_error: z.string().nullable(),
    /** The last attempt was a refusal that can never pass (never retried). */
    permanent: z.boolean(),
    received_at: at,
    processed_at: atOrNull,
  })
  .openapi('AdminWebhook');
export const AdminWebhookPageSchema = cursorPage(AdminWebhookSchema).openapi('AdminWebhookPage');
export const AdminWebhookDetailSchema = z
  .object({
    webhook: AdminWebhookSchema,
    payload: z.unknown(),
    attempt_log: z.array(z.record(z.string(), z.unknown())),
  })
  .openapi('AdminWebhookDetail');

export const AdminReconciliationQuerySchema = z.object({
  ...directedListQuerySchema(['started_at:desc'], 'started_at:desc').shape,
});
export const AdminReconciliationRunSchema = z
  .object({
    id: uuid,
    provider: PROVIDER,
    range_from: at,
    range_to: at,
    status: z.string(),
    matched: z.number().int(),
    missing_ours: z.number().int(),
    missing_provider: z.number().int(),
    amount_mismatch: z.number().int(),
    status_mismatch: z.number().int(),
    started_at: at,
    finished_at: atOrNull,
  })
  .openapi('AdminReconciliationRun');
export const AdminReconciliationPageSchema = cursorPage(AdminReconciliationRunSchema).openapi(
  'AdminReconciliationPage',
);
export const AdminReconciliationDetailSchema = z
  .object({
    run: AdminReconciliationRunSchema,
    /** The differences first seen or last seen in this run (at most 500). */
    items: z.array(
      z.object({
        id: uuid,
        kind: z.string(),
        provider_transaction_id: z.string(),
        transaction_id: uuid.nullable(),
        status: z.string(),
        note: z.string().nullable(),
        explained_at: atOrNull,
      }),
    ),
  })
  .openapi('AdminReconciliationDetail');

// ---------------------------------------------------------------------- A21

export const AdminPlansSchema = z
  .object({
    items: z.array(
      z.object({
        code: PLAN,
        rank: z.number().int(),
        grants_role: z.string().nullable(),
        name_key: z.string(),
        is_active: z.boolean(),
      }),
    ),
  })
  .openapi('AdminPlans');

export const AdminPricesQuerySchema = z.object({
  /** Every version when true; the current versions only otherwise. */
  history: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export const AdminPricesSchema = z
  .object({
    items: z.array(
      z.object({
        id: uuid,
        product: z.string(),
        /**
         * The product's `plan_code`: null for the Black Badge, a one-off. Rule 12: only Premium
         * has a trial, so a new version's `trial_days` is offered for `premium` only.
         */
        plan: PLAN.nullable(),
        version: z.number().int(),
        provider: PROVIDER,
        provider_product_id: z.string(),
        amount_usd_cents: z.number().int(),
        interval: z.string(),
        trial_days: z.number().int(),
        valid_from: at,
        valid_to: atOrNull,
        is_active: z.boolean(),
        /**
         * P-1253 (TRX-1027; GAP-MOD10-123): the newest request waiting for a second admin that
         * would change this row, else null: a close of this version, or, on an open version, a new
         * version of its product and provider. One past its `expires_at` no longer counts. The
         * console says so, links to it and sends no second one.
         */
        pending_approval_id: uuid.nullable(),
      }),
    ),
  })
  .openapi('AdminPrices');

export const AdminEntitlementMatrixSchema = z
  .object({
    /** `entitlement_matrix_version` (0115): a change bumps it. */
    version: z.number().int(),
    entitlements: z.array(
      z.object({ key: z.string(), value_type: z.string(), description: z.string() }),
    ),
    /** role → entitlement key → value. */
    values: z.record(z.string(), z.record(z.string(), z.unknown())),
    /**
     * P-1253 (TRX-1027; GAP-MOD10-123): the newest change to the matrix waiting for a second
     * admin, not past its `expires_at`, else null. The console says so and sends no second one.
     */
    pending_approval_id: uuid.nullable(),
  })
  .openapi('AdminEntitlementMatrix');

export const AdminTrialsQuerySchema = z.object({
  ...directedListQuerySchema(['started_at:desc'], 'started_at:desc').shape,
  user_id: uuid.optional(),
});
export const AdminTrialSchema = z
  .object({
    id: uuid,
    user_id: uuid,
    plan: PLAN,
    provider: PROVIDER,
    subscription_id: uuid.nullable(),
    started_at: at,
    ends_at: at,
    converted_at: atOrNull,
    cancelled_at: atOrNull,
  })
  .openapi('AdminTrial');
export const AdminTrialPageSchema = cursorPage(AdminTrialSchema).openapi('AdminTrialPage');

// ---------------------------------------------------------------------- A23

export const AdminRevenueQuerySchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    /** A23's "include sandbox": read from the ledger directly instead of the daily view. */
    include_sandbox: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  .refine((q) => q.from <= q.to, { message: 'from must not be after to', path: ['from'] })
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000, {
    message: 'at most 366 days',
    path: ['to'],
  });
export const AdminRevenueSchema = z
  .object({
    /** By day, provider, product and member country (ZZ unknown), in US dollars. */
    rows: z.array(
      z.object({
        day: z.iso.date(),
        provider: z.string(),
        product: z.string(),
        country: z.string(),
        paid_count: z.number().int(),
        gross_usd_cents: z.number().int(),
        refunds_usd_cents: z.number().int(),
      }),
    ),
    /** Sandbox rows included (never in the totals the daily view keeps). */
    include_sandbox: z.boolean(),
  })
  .openapi('AdminRevenue');

// ---------------------------------------------------------------------- A22

export const AdminOffersSchema = z
  .object({
    /** `offers.enabled`: false until the owner turns A22 on (OD-01); the console shows a banner. */
    enabled: z.boolean(),
    items: z.array(
      z.object({
        id: uuid,
        slug: z.string(),
        type: z.string(),
        status: z.string(),
        starts_at: at,
        ends_at: at,
      }),
    ),
  })
  .openapi('AdminOffers');

// ---------------------------------------------------------------------- A19 writes (P-0524)

export const AdminBillingReasonSchema = z.object({ reason: AdminReasonSchema });

export const AdminWebhookReplaySchema = z
  .object({
    id: uuid,
    /** `received`: `billing.sync` applies it on its next run. */
    status: z.literal('received'),
  })
  .openapi('AdminWebhookReplay');

export const AdminDriftResyncSchema = z
  .object({
    user_id: uuid,
    role_before: z.string(),
    role_after: z.string(),
    /** The RevenueCat re-read recorded for `billing.sync` (P-0511's restore path). */
    store_resync: z.literal('requested'),
  })
  .openapi('AdminDriftResync');

export const AdminReconciliationExplainSchema = z.object({
  reason: AdminReasonSchema,
  note: boundedText({ min: 1, max: 2000, multiline: true }),
});
export const AdminReconciliationItemSchema = z
  .object({
    id: uuid,
    status: z.literal('explained'),
    note: z.string(),
    explained_at: at,
  })
  .openapi('AdminReconciliationItem');

// ---------------------------------------------------------------------- A21 changes (P-0528)

/**
 * The entitlement-matrix cells A21 keeps read-only (GAP-MOD10-92; plan §3.4: "Daily caps and
 * Spotlight cells are read-only there and owned by remote config"). The single list: the API's
 * matrix executor refuses them and the console shows them read-only.
 */
export const READ_ONLY_MATRIX_KEYS = [
  'discovery.specs_per_day',
  'spotlight.turns_per_week',
  'spotlight.priority',
] as const;

const approvalFields = { reason: AdminReasonSchema, approver_id: uuid.optional() };

export const AdminPriceCreateSchema = z
  .object({
    product: z.string().regex(/^[a-z_]+$/),
    provider: z.enum(['app_store', 'google_play', 'flutterwave']),
    amount_usd_cents: z.number().int().positive(),
    trial_days: z.number().int().min(0).max(30),
    ...approvalFields,
  })
  .openapi('AdminPriceCreate');

export const AdminPriceCloseSchema = z.object(approvalFields).openapi('AdminPriceClose');

export const AdminMatrixUpdateSchema = z
  .object({
    changes: z
      .array(
        z.object({
          role: z.enum(['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER']),
          key: z.string().regex(/^[a-z_]+\.[a-z_]+$/),
          /** `null` is "unlimited" for an `int_or_unlimited` cell. */
          value: z.union([z.boolean(), z.number().int().min(0), z.null()]),
        }),
      )
      .min(1)
      .max(200),
    ...approvalFields,
  })
  .openapi('AdminMatrixUpdate');

// Billing and revenue exports (P-0529, MOD-10-API-10d, TRX-311). CSV only (GAP-MOD10-93); member
// rows carry user ids, never email, phone, name or nickname: Member 360 identifies a member.

/** What a billing export holds: A19's transactions, subscriptions or invoices. */
export const BILLING_EXPORT_KINDS = ['transactions', 'subscriptions', 'invoices'] as const;
export const BILLING_EXPORT_FORMATS = ['csv'] as const;

const inRange = (q: { from: string; to: string }) =>
  q.from <= q.to && Date.parse(q.to) - Date.parse(q.from) <= 366 * 86_400_000;
const RANGE_RULE = { message: 'from must not be after to, at most 366 days', path: ['to'] };

export const AdminBillingExportSchema = z
  .object({
    kind: z.enum(BILLING_EXPORT_KINDS),
    from: z.iso.date(),
    to: z.iso.date(),
    format: z.enum(BILLING_EXPORT_FORMATS),
    ...approvalFields,
  })
  .refine(inRange, RANGE_RULE)
  .openapi('AdminBillingExport');

export const AdminRevenueExportSchema = z
  .object({
    from: z.iso.date(),
    to: z.iso.date(),
    /** As on A23: straight from the ledger with sandbox rows instead of the daily view. */
    include_sandbox: z.boolean().default(false),
    format: z.enum(BILLING_EXPORT_FORMATS),
    reason: AdminReasonSchema,
  })
  .refine(inRange, RANGE_RULE)
  .openapi('AdminRevenueExport');

// ---------------------------------------------------------------------- A19 subscription actions

/**
 * The admin actions on a web (Flutterwave) subscription (MOD-10, P-0875; TRX-077, TRX-650;
 * GAP-MOD10-03; coordinator rulings of 23 Dec 2026). A store-billed one is changed by the member in
 * the store. Each is handed to `billing.sync`, which tells Flutterwave first and then records it.
 */
export const ADMIN_SUBSCRIPTION_ACTIONS = [
  'cancel',
  'resume',
  'pause',
  'unpause',
  'change',
] as const;

/** A plan change: a downgrade only, scheduled at the period end (an upgrade is the member's to pay). */
export const AdminSubscriptionChangeSchema = z
  .object({
    reason: AdminReasonSchema,
    plan: z.enum(['premium', 'gold']).meta({
      description: 'The plan from the period end: a lower plan than the current one.',
    }),
  })
  .strict()
  .openapi('AdminSubscriptionChange');

export const AdminSubscriptionActionSchema = z
  .object({
    subscription_id: uuid,
    action: z.enum(ADMIN_SUBSCRIPTION_ACTIONS),
    /** `billing.sync` applies it on its next run: Flutterwave first, then the subscription row. */
    status: z.literal('requested'),
    /** The hand-off `billing.sync` applies (a `webhook_events` row; A19's webhooks list shows it). */
    hand_off_id: uuid,
    requested_at: z.iso.datetime({ offset: true }),
  })
  .openapi('AdminSubscriptionAction');
