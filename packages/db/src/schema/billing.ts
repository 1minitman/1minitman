import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { plan } from './identity';
import { memberRole } from './catalogues';
import { actorKind } from './admin';
import { TIMESTAMPTZ, isoCountry, sha256Hash } from './types';

// Billing, plans and entitlements (MOD-10-DB-01, P-0504; MOD-10 plan §3.1). Drizzle models, column
// for column with the migrated tables, of what MOD-10 owns. `webhook_events` (webhooks.ts),
// `pending_actions` (badge.ts) and `upgrade_progress` (profile.ts) already have models; the offers
// tables wait with offers. The CHECKs, foreign keys and unique indexes live in the migrations;
// the schema lint and `billing-models.test.ts` prove the models match the tables. Defaults are the
// migrations' own, word for word (the seller identity on an invoice is the baseline's).

const uuidV7 = sql`uuid_v7()`;

/** `payment_provider_t` [SQL]. */
export const PAYMENT_PROVIDERS = ['app_store', 'google_play', 'stripe', 'flutterwave'] as const;
export const paymentProvider = pgEnum('payment_provider_t', PAYMENT_PROVIDERS);

/** `product_kind_t` [SQL]. */
export const PRODUCT_KINDS = ['one_off', 'subscription'] as const;
export const productKind = pgEnum('product_kind_t', PRODUCT_KINDS);

/** `billing_interval_t` [SQL]. */
export const BILLING_INTERVALS = ['none', 'month'] as const;
export const billingInterval = pgEnum('billing_interval_t', BILLING_INTERVALS);

/** `subscription_status_t` [SQL]. */
export const SUBSCRIPTION_STATUSES = [
  'trialing',
  'active',
  'grace',
  'on_hold',
  'cancelled',
  'lapsed',
  'paused',
  'refunded',
  'revoked',
] as const;
export const subscriptionStatus = pgEnum('subscription_status_t', SUBSCRIPTION_STATUSES);

/** `subscription_event_t` [SQL]. */
export const SUBSCRIPTION_EVENTS = [
  'created',
  'trial_started',
  'trial_converted',
  'trial_cancelled',
  'renewed',
  'upgraded',
  'downgrade_scheduled',
  'downgraded',
  'cancel_scheduled',
  'uncancelled',
  'billing_issue',
  'grace_started',
  'recovered',
  'lapsed',
  'paused',
  'resumed',
  'refunded',
  'revoked',
  'restored',
  'on_hold',
] as const;
export const subscriptionEvent = pgEnum('subscription_event_t', SUBSCRIPTION_EVENTS);

/** `transaction_kind_t` [SQL]. */
export const TRANSACTION_KINDS = [
  'purchase',
  'renewal',
  'upgrade',
  'trial_conversion',
  'refund',
  'chargeback',
  'chargeback_reversal',
] as const;
export const transactionKind = pgEnum('transaction_kind_t', TRANSACTION_KINDS);

/** `transaction_status_t` [SQL]. */
export const TRANSACTION_STATUSES = [
  'pending',
  'requires_action',
  'succeeded',
  'failed',
  'refunded',
  'partially_refunded',
  'disputed',
] as const;
export const transactionStatus = pgEnum('transaction_status_t', TRANSACTION_STATUSES);

/** `pay_method_t` [SQL]. */
export const PAY_METHODS = [
  'store',
  'card',
  'apple_pay',
  'google_pay',
  'link',
  'usdc',
  'bank_transfer',
  'ussd',
] as const;
export const payMethod = pgEnum('pay_method_t', PAY_METHODS);

/** `refund_reason_t` [SQL]. */
export const REFUND_REASONS = [
  'badge_not_approved',
  'customer_request',
  'store_refund',
  'duplicate',
  'service_issue',
  'goodwill',
] as const;
export const refundReason = pgEnum('refund_reason_t', REFUND_REASONS);

/** `dispute_status_t` [SQL]. */
export const DISPUTE_STATUSES = [
  'needs_response',
  'under_review',
  'won',
  'lost',
  'closed',
] as const;
export const disputeStatus = pgEnum('dispute_status_t', DISPUTE_STATUSES);

/** `grant_source_t` [SQL]. */
export const GRANT_SOURCES = [
  'subscription',
  'trial',
  'badge',
  'admin_comp',
  'restriction_credit',
] as const;
export const grantSource = pgEnum('grant_source_t', GRANT_SOURCES);

export const plans = pgTable('plans', {
  code: plan().primaryKey(),
  rank: smallint().notNull(),
  grantsRole: memberRole('grants_role'),
  nameKey: text('name_key').notNull(),
  tierColourLight: text('tier_colour_light').notNull(),
  tierColourDark: text('tier_colour_dark').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  taglineKey: text('tagline_key'),
  keyPerkKeys: text('key_perk_keys')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
});

export const products = pgTable('products', {
  id: smallint().primaryKey(),
  code: text().notNull(),
  kind: productKind().notNull(),
  planCode: plan('plan_code'),
  nameKey: text('name_key').notNull(),
  isActive: boolean('is_active').notNull().default(true),
});

export const prices = pgTable('prices', {
  id: uuid().primaryKey().default(uuidV7),
  productId: smallint('product_id').notNull(),
  version: smallint().notNull(),
  provider: paymentProvider().notNull(),
  providerProductId: text('provider_product_id').notNull(),
  amountUsdCents: bigint('amount_usd_cents', { mode: 'number' }).notNull(),
  currency: text().notNull().default('USD'),
  interval: billingInterval().notNull(),
  trialDays: smallint('trial_days').notNull().default(0),
  validFrom: timestamp('valid_from', TIMESTAMPTZ).notNull().defaultNow(),
  validTo: timestamp('valid_to', TIMESTAMPTZ),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const entitlements = pgTable('entitlements', {
  key: text().primaryKey(),
  valueType: text('value_type').notNull(),
  description: text().notNull(),
  uiScreens: text('ui_screens')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
});

export const roleEntitlements = pgTable(
  'role_entitlements',
  {
    role: memberRole().notNull(),
    entitlementKey: text('entitlement_key').notNull(),
    value: jsonb().notNull(),
  },
  (table) => [primaryKey({ columns: [table.role, table.entitlementKey] })],
);

export const planCompareRows = pgTable('plan_compare_rows', {
  key: text().primaryKey(),
  labelKey: text('label_key').notNull(),
  entitlementKey: text('entitlement_key'),
  remoteConfigKey: text('remote_config_key'),
  freeValueKey: text('free_value_key'),
  premiumValueKey: text('premium_value_key'),
  goldValueKey: text('gold_value_key'),
  noteKey: text('note_key'),
  featureFlag: text('feature_flag'),
  sort: smallint().notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
});

export const billingCustomers = pgTable('billing_customers', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  provider: paymentProvider().notNull(),
  providerCustomerId: text('provider_customer_id').notNull(),
  revenuecatAppUserId: text('revenuecat_app_user_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const subscriptions = pgTable('subscriptions', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  planCode: plan('plan_code').notNull(),
  priceId: uuid('price_id').notNull(),
  provider: paymentProvider().notNull(),
  providerSubscriptionId: text('provider_subscription_id').notNull(),
  originalTransactionId: text('original_transaction_id'),
  environment: text().notNull().default('production'),
  status: subscriptionStatus().notNull(),
  currentPeriodStart: timestamp('current_period_start', TIMESTAMPTZ).notNull(),
  currentPeriodEnd: timestamp('current_period_end', TIMESTAMPTZ).notNull(),
  trialStart: timestamp('trial_start', TIMESTAMPTZ),
  trialEnd: timestamp('trial_end', TIMESTAMPTZ),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  cancelledAt: timestamp('cancelled_at', TIMESTAMPTZ),
  cancelReason: text('cancel_reason'),
  graceEndsAt: timestamp('grace_ends_at', TIMESTAMPTZ),
  scheduledPlanCode: plan('scheduled_plan_code'),
  scheduledChangeAt: timestamp('scheduled_change_at', TIMESTAMPTZ),
  pausedAt: timestamp('paused_at', TIMESTAMPTZ),
  pausedReason: text('paused_reason'),
  lapsedAt: timestamp('lapsed_at', TIMESTAMPTZ),
  latestEventAt: timestamp('latest_event_at', TIMESTAMPTZ).notNull().defaultNow(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  cancelReasons: text('cancel_reasons')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
});

export const subscriptionEvents = pgTable('subscription_events', {
  id: bigint({ mode: 'number' }).primaryKey(),
  subscriptionId: uuid('subscription_id').notNull(),
  event: subscriptionEvent().notNull(),
  fromPlan: plan('from_plan'),
  toPlan: plan('to_plan'),
  occurredAt: timestamp('occurred_at', TIMESTAMPTZ).notNull(),
  webhookEventId: uuid('webhook_event_id'),
  details: jsonb()
    .notNull()
    .default(sql`'{}'::jsonb`),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const trials = pgTable('trials', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  identityKeyHash: sha256Hash('identity_key_hash').notNull(),
  planCode: plan('plan_code').notNull().default('premium'),
  provider: paymentProvider().notNull(),
  subscriptionId: uuid('subscription_id'),
  startedAt: timestamp('started_at', TIMESTAMPTZ).notNull().defaultNow(),
  endsAt: timestamp('ends_at', TIMESTAMPTZ).notNull(),
  reminderSentAt: timestamp('reminder_sent_at', TIMESTAMPTZ),
  convertedAt: timestamp('converted_at', TIMESTAMPTZ),
  cancelledAt: timestamp('cancelled_at', TIMESTAMPTZ),
});

export const transactions = pgTable('transactions', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  subscriptionId: uuid('subscription_id'),
  productId: smallint('product_id').notNull(),
  priceId: uuid('price_id').notNull(),
  provider: paymentProvider().notNull(),
  providerTransactionId: text('provider_transaction_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  kind: transactionKind().notNull(),
  status: transactionStatus().notNull(),
  amountUsdCents: bigint('amount_usd_cents', { mode: 'number' }).notNull(),
  prorationCreditUsdCents: bigint('proration_credit_usd_cents', { mode: 'number' })
    .notNull()
    .default(0),
  taxUsdCents: bigint('tax_usd_cents', { mode: 'number' }).notNull().default(0),
  chargedAmountMinor: bigint('charged_amount_minor', { mode: 'number' }),
  chargedCurrency: text('charged_currency'),
  settlementAsset: text('settlement_asset').notNull().default('USD'),
  cryptoNetwork: text('crypto_network'),
  paymentMethod: payMethod('payment_method').notNull(),
  cardBrand: text('card_brand'),
  cardLast4: text('card_last4'),
  threeDsRequired: boolean('three_ds_required').notNull().default(false),
  failureCode: text('failure_code'),
  feeUsdCents: bigint('fee_usd_cents', { mode: 'number' }),
  occurredAt: timestamp('occurred_at', TIMESTAMPTZ).notNull().defaultNow(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  environment: text().notNull().default('production'),
  termsDocumentId: uuid('terms_document_id'),
  refundPolicyDocumentId: uuid('refund_policy_document_id'),
  threeDsResult: text('three_ds_result'),
  deviceId: uuid('device_id'),
  ipCountry: isoCountry('ip_country'),
  /** GAP-MOD10-29 (0116): set while a paid product waits to be fulfilled. */
  fulfilmentPendingAt: timestamp('fulfilment_pending_at', TIMESTAMPTZ),
});

export const paymentMethods = pgTable('payment_methods', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  provider: paymentProvider().notNull(),
  providerTokenRef: text('provider_token_ref').notNull(),
  method: payMethod().notNull().default('card'),
  cardBrand: text('card_brand'),
  cardLast4: text('card_last4'),
  expMonth: smallint('exp_month'),
  expYear: smallint('exp_year'),
  isDefault: boolean('is_default').notNull().default(true),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', TIMESTAMPTZ).notNull().defaultNow(),
  removedAt: timestamp('removed_at', TIMESTAMPTZ),
});

export const invoices = pgTable('invoices', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  transactionId: uuid('transaction_id').notNull(),
  number: text().notNull(),
  sellerName: text('seller_name').notNull().default('1MINITMAN DATING SERVICES'),
  sellerRegNo: text('seller_reg_no').notNull().default('9997907'),
  sellerAddress: text('seller_address').notNull().default('Block 9 Flat G, FHS Zuba, Abuja, FCT'),
  lineDescription: text('line_description').notNull(),
  subtotalUsdCents: bigint('subtotal_usd_cents', { mode: 'number' }).notNull(),
  creditUsdCents: bigint('credit_usd_cents', { mode: 'number' }).notNull().default(0),
  totalUsdCents: bigint('total_usd_cents', { mode: 'number' }).notNull(),
  billedVia: paymentProvider('billed_via').notNull(),
  pdfStorageKey: text('pdf_storage_key'),
  providerInvoiceId: text('provider_invoice_id'),
  issuedAt: timestamp('issued_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const refunds = pgTable('refunds', {
  id: uuid().primaryKey().default(uuidV7),
  transactionId: uuid('transaction_id').notNull(),
  amountUsdCents: bigint('amount_usd_cents', { mode: 'number' }).notNull(),
  reason: refundReason().notNull(),
  status: text().notNull().default('pending'),
  providerRefundId: text('provider_refund_id'),
  initiatedBy: actorKind('initiated_by').notNull(),
  adminId: uuid('admin_id'),
  approvalId: uuid('approval_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  completedAt: timestamp('completed_at', TIMESTAMPTZ),
  publicRef: text('public_ref')
    .notNull()
    .default(sql`('RF-'::text || nextval('refund_ref_seq'::regclass))`),
  failureMessage: text('failure_message'),
  idempotencyKey: text('idempotency_key'),
  attempts: smallint().notNull().default(0),
  accessAction: text('access_action'),
  /** 0125 (P-0519): an App Store refund the member asks Apple for; we never call a provider. */
  storeGuided: boolean('store_guided').notNull().default(false),
  /** 0125: when the provider was first asked; a retry looks the refund up, never asks again. */
  submittedAt: timestamp('submitted_at', TIMESTAMPTZ),
  /** 0125: why the refund waits for an admin (an unclear provider answer); null otherwise. */
  attention: text(),
});

export const disputes = pgTable('disputes', {
  id: uuid().primaryKey().default(uuidV7),
  transactionId: uuid('transaction_id').notNull(),
  providerDisputeId: text('provider_dispute_id').notNull(),
  reason: text().notNull(),
  amountUsdCents: bigint('amount_usd_cents', { mode: 'number' }).notNull(),
  status: disputeStatus().notNull().default('needs_response'),
  evidenceDueBy: timestamp('evidence_due_by', TIMESTAMPTZ),
  evidenceSubmittedAt: timestamp('evidence_submitted_at', TIMESTAMPTZ),
  closedAt: timestamp('closed_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  feeUsdCents: bigint('fee_usd_cents', { mode: 'number' }),
  decision: text(),
  decidedBy: uuid('decided_by'),
  decidedAt: timestamp('decided_at', TIMESTAMPTZ),
  evidenceSections: jsonb('evidence_sections')
    .notNull()
    .default(sql`'[]'::jsonb`),
  evidencePdfStorageKey: text('evidence_pdf_storage_key'),
  cardNetworkReason: text('card_network_reason'),
});

export const entitlementGrants = pgTable('entitlement_grants', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  source: grantSource().notNull(),
  sourceId: uuid('source_id'),
  planCode: plan('plan_code'),
  grantsVerified: boolean('grants_verified').notNull().default(false),
  startsAt: timestamp('starts_at', TIMESTAMPTZ).notNull().defaultNow(),
  endsAt: timestamp('ends_at', TIMESTAMPTZ),
  revokedAt: timestamp('revoked_at', TIMESTAMPTZ),
  revokeReason: text('revoke_reason'),
  adminId: uuid('admin_id'),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const billingCredits = pgTable('billing_credits', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  subscriptionId: uuid('subscription_id'),
  days: smallint().notNull(),
  reason: text().notNull(),
  restrictionId: uuid('restriction_id'),
  appliedAt: timestamp('applied_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
  part: smallint().notNull().default(1),
});

export const lapseChoices = pgTable('lapse_choices', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  subscriptionId: uuid('subscription_id').notNull(),
  fromPlan: plan('from_plan').notNull(),
  toRole: memberRole('to_role').notNull(),
  keptMediaIds: uuid('kept_media_ids')
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`),
  keptConversationIds: uuid('kept_conversation_ids')
    .array()
    .notNull()
    .default(sql`'{}'::uuid[]`),
  hideUntil: timestamp('hide_until', TIMESTAMPTZ).notNull(),
  savedAt: timestamp('saved_at', TIMESTAMPTZ),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const reconciliationRuns = pgTable('reconciliation_runs', {
  id: uuid().primaryKey().default(uuidV7),
  provider: paymentProvider().notNull(),
  rangeFrom: timestamp('range_from', TIMESTAMPTZ).notNull(),
  rangeTo: timestamp('range_to', TIMESTAMPTZ).notNull(),
  status: text().notNull().default('running'),
  matched: integer().notNull().default(0),
  missingOurs: integer('missing_ours').notNull().default(0),
  missingProvider: integer('missing_provider').notNull().default(0),
  amountMismatch: integer('amount_mismatch').notNull().default(0),
  statusMismatch: integer('status_mismatch').notNull().default(0),
  items: jsonb()
    .notNull()
    .default(sql`'[]'::jsonb`),
  error: text(),
  runBy: uuid('run_by'),
  startedAt: timestamp('started_at', TIMESTAMPTZ).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', TIMESTAMPTZ),
});

export const reconciliationItems = pgTable('reconciliation_items', {
  id: uuid().primaryKey().default(uuidV7),
  firstRunId: uuid('first_run_id').notNull(),
  lastSeenRunId: uuid('last_seen_run_id'),
  provider: paymentProvider().notNull(),
  kind: text().notNull(),
  providerTransactionId: text('provider_transaction_id').notNull(),
  transactionId: uuid('transaction_id'),
  ours: jsonb(),
  theirs: jsonb(),
  status: text().notNull().default('open'),
  explainedBy: uuid('explained_by'),
  explainedAt: timestamp('explained_at', TIMESTAMPTZ),
  note: text(),
  createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const payouts = pgTable('payouts', {
  id: uuid().primaryKey().default(uuidV7),
  provider: paymentProvider().notNull(),
  providerPayoutId: text('provider_payout_id').notNull(),
  amountUsdCents: bigint('amount_usd_cents', { mode: 'number' }).notNull(),
  feesUsdCents: bigint('fees_usd_cents', { mode: 'number' }),
  currency: text().notNull(),
  amountMinor: bigint('amount_minor', { mode: 'number' }),
  periodFrom: date('period_from', { mode: 'string' }).notNull(),
  periodTo: date('period_to', { mode: 'string' }).notNull(),
  arrivalDate: date('arrival_date', { mode: 'string' }),
  status: text().notNull(),
  sourceFile: text('source_file'),
  importedBy: uuid('imported_by'),
  importedAt: timestamp('imported_at', TIMESTAMPTZ).notNull().defaultNow(),
});

export const internationalCountries = pgTable(
  'international_countries',
  {
    userId: uuid('user_id').notNull(),
    country: isoCountry().notNull(),
    position: smallint().notNull().default(0),
    addedAt: timestamp('added_at', TIMESTAMPTZ).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.country] })],
);

export const safetyBriefingAcks = pgTable('safety_briefing_acks', {
  id: uuid().primaryKey().default(uuidV7),
  userId: uuid('user_id').notNull(),
  briefingVersion: text('briefing_version').notNull(),
  cardsViewed: smallint('cards_viewed').array().notNull(),
  acknowledgedAt: timestamp('acknowledged_at', TIMESTAMPTZ).notNull().defaultNow(),
  /** No default since 0369 (P-1377): the member API writes it from `gold.briefing_refresh_months`. */
  expiresAt: timestamp('expires_at', TIMESTAMPTZ).notNull(),
});

export const featureWaitlist = pgTable(
  'feature_waitlist',
  {
    userId: uuid('user_id').notNull(),
    featureKey: text('feature_key').notNull(),
    createdAt: timestamp('created_at', TIMESTAMPTZ).notNull().defaultNow(),
    notifiedAt: timestamp('notified_at', TIMESTAMPTZ),
  },
  (table) => [primaryKey({ columns: [table.userId, table.featureKey] })],
);

/**
 * The one row that issues invoice numbers (migration 0113; TRX-080, GAP-MOD10-16): lock it in the
 * invoice transaction and increment it there.
 */
export const invoiceCounter = pgTable('invoice_counter', {
  id: boolean().primaryKey().default(true),
  nextNumber: bigint('next_number', { mode: 'number' }).notNull().default(1),
});
