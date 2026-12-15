import { z } from '@hono/zod-openapi';
import { AdminReasonSchema } from './admin';
import { cursorPage, directedListQuerySchema } from './pagination';
import { boundedText } from './text';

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

export const AdminSubscriptionsQuerySchema = z.object({
  ...directedListQuerySchema(['created_at:desc', 'created_at:asc'], 'created_at:desc').shape,
  user_id: uuid.optional(),
  status: z.string().max(20).optional(),
  provider: PROVIDER.optional(),
  environment: ENVIRONMENT.optional(),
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

/** Why a paid row waits (GAP-MOD10-29, GAP-MOD10-60; `transactions.failure_code`). */
export const PENDING_CAUSES = [
  'subscription_exists',
  'subscription_changed',
  'badge_unfulfilled',
  'other',
] as const;

export const AdminPendingFulfilmentQuerySchema = z.object({
  ...directedListQuerySchema(['fulfilment_pending_at:asc'], 'fulfilment_pending_at:asc').shape,
});
export const AdminPendingFulfilmentSchema = z
  .object({
    transaction: AdminTransactionSchema,
    cause: z.enum(PENDING_CAUSES),
    /** The refund form that settles it (A20, MOD-10-API-08): `POST` there with this transaction. */
    refund_path: z.literal('/admin/v1/billing/refunds'),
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
        version: z.number().int(),
        provider: PROVIDER,
        provider_product_id: z.string(),
        amount_usd_cents: z.number().int(),
        interval: z.string(),
        trial_days: z.number().int(),
        valid_from: at,
        valid_to: atOrNull,
        is_active: z.boolean(),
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
