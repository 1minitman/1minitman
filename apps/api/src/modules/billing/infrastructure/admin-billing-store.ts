import { formatCharged } from '@1minitman/i18n';
import { type Database, type Tx } from '@1minitman/db';
import {
  invoices,
  reconciliationRuns,
  subscriptions,
  transactions,
  trials,
  webhookEvents,
} from '@1minitman/db/schema';
import { and, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { defineKeysetList, type ListPage } from '../../../platform/pagination';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { recordMemberView } from '../../member-administration';
import { MATRIX_UPDATE_ACTION, PRICE_CLOSE_ACTION, PRICE_CREATE_ACTION } from './billing-executors';

// Admin billing reads (MOD-10-API-10a, P-0523; [ADM A19], [ADM A21], [ADM A22], [ADM A23];
// TRX-311). On the admin login (BYPASSRLS, every column): nothing here writes billing data. The
// three detail reads of a member's billing write one audit row each (rule 37 for personal data);
// a list filtered to one member (`user_id`) writes `member.view` naming that member, in the read's
// transaction (P-1042 (TRX-818), STD-11 THR-55); the other lists and the catalogue reads write none.

type Row = Record<string, unknown>;
type Page<T> = ListPage & { items: T[] };

export const SUBSCRIPTION_VIEW_ACTION = 'billing.subscription.view';
export const TRANSACTION_VIEW_ACTION = 'billing.transaction.view';
export const WEBHOOK_VIEW_ACTION = 'billing.webhook.view';
/** P-1043 (TRX-819): the admin receipt-PDF link, audited as the member's own receipt download is. */
export const INVOICE_DOWNLOAD_ACTION = 'billing.invoice.download';
/** The billing providers whose webhook events A19 shows. */
export const BILLING_WEBHOOK_PROVIDERS = ['revenuecat', 'flutterwave'] as const;
/** Drift rows shown at most (`v_role_drift` should be empty). */
export const DRIFT_LIMIT = 500;
const BILLING_PROVIDERS_SQL = sql.join(
  BILLING_WEBHOOK_PROVIDERS.map((p) => sql`${p}`),
  sql`, `,
);

const iso = (v: unknown): string => new Date(v as string).toISOString();
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));
const num = (v: unknown): number => Number(v);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const rows = async (tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as Row[];

/**
 * A stored webhook payload is kept as the provider sent it: Flutterwave's carries the customer's
 * e-mail, phone, name, card digits, IP and device fingerprint, and RevenueCat's subscriber
 * attributes may carry an e-mail, phone or display name, push tokens and device or ad ids. A19
 * shows the payload safe by default, as MOD-01 rule 37 does for audit rows (`auditDiff`):
 * P-1042 (TRX-818) turned the old deny-list of personal keys into this allow-list. A key is shown
 * as sent only when it is listed in `WEBHOOK_PLAIN_FIELDS`: an object or a list under a listed key
 * is walked the same way, and a scalar under it is kept. Every other key's value, whatever its
 * shape, is `[masked]` (a null stays null), so a field a provider adds tomorrow is masked until
 * someone lists it here. A field wrongly masked costs an operator a lookup at the provider; one
 * wrongly shown cannot be taken back.
 */
export const WEBHOOK_PLAIN_FIELDS: ReadonlySet<string> = new Set([
  // Containers, walked key by key (their personal keys stay masked).
  'event',
  'data',
  'meta',
  'card',
  'customer',
  // Types, states and workflow keys.
  'type',
  'event_type',
  'event.type',
  'source',
  'status',
  'environment',
  'store',
  'api_version',
  'payment_type',
  'auth_model',
  'period_type',
  'cancel_reason',
  'expiration_reason',
  'is_family_share',
  'is_trial_conversion',
  'plan',
  'paused_reason',
  'reasons',
  'requested_by',
  'renewal_number',
  // Our own and the providers' references.
  'id',
  'tx_ref',
  'flw_ref',
  'transaction_id',
  'original_transaction_id',
  'product_id',
  'new_product_id',
  'entitlement_id',
  'entitlement_ids',
  'presented_offering_id',
  'app_user_id',
  'member_id',
  'price_id',
  'subscription_id',
  'provider_subscription_id',
  'dispute_id',
  // Amounts and times.
  'amount',
  'charged_amount',
  'amount_settled',
  'app_fee',
  'merchant_fee',
  'currency',
  'price',
  'price_in_purchased_currency',
  'tax_percentage',
  'commission_percentage',
  'takehome_percentage',
  'created_at',
  'event_timestamp_ms',
  'purchased_at_ms',
  'expiration_at_ms',
  'grace_period_expiration_at_ms',
  'auto_resume_at_ms',
]);
export const MASKED = '[masked]';
const maskEntry = (key: string, inner: unknown): unknown => {
  if (inner === null) return null;
  if (!WEBHOOK_PLAIN_FIELDS.has(key.toLowerCase())) return MASKED;
  return maskPayload(inner);
};
export const maskPayload = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(maskPayload);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
      key,
      maskEntry(key, inner),
    ]),
  );
};

/** A read the audited transaction found nothing for: rolled back, nothing audited, 404. */
class NotFound extends Error {}

const directed = (
  list: string,
  column: AnyPgColumn,
  id: AnyPgColumn,
  field: string,
  directions: readonly ('asc' | 'desc')[],
) =>
  defineKeysetList({
    list,
    sorts: Object.fromEntries(
      directions.map((d) => [
        `${field}:${d}`,
        { column, kind: 'timestamp' as const, direction: d },
      ]),
    ),
    id,
  });

const subscriptionList = directed(
  'admin.billing.subscriptions',
  subscriptions.createdAt,
  subscriptions.id,
  'created_at',
  ['desc', 'asc'],
);
const transactionList = directed(
  'admin.billing.transactions',
  transactions.occurredAt,
  transactions.id,
  'occurred_at',
  ['desc', 'asc'],
);
const pendingList = directed(
  'admin.billing.pending_fulfilment',
  transactions.fulfilmentPendingAt,
  transactions.id,
  'fulfilment_pending_at',
  ['asc'],
);
const invoiceList = directed(
  'admin.billing.invoices',
  invoices.issuedAt,
  invoices.id,
  'issued_at',
  ['desc', 'asc'],
);
const webhookList = directed(
  'admin.billing.webhooks',
  webhookEvents.receivedAt,
  webhookEvents.id,
  'received_at',
  ['desc', 'asc'],
);
const reconciliationList = directed(
  'admin.billing.reconciliation',
  reconciliationRuns.startedAt,
  reconciliationRuns.id,
  'started_at',
  ['desc'],
);
const trialList = directed('admin.billing.trials', trials.startedAt, trials.id, 'started_at', [
  'desc',
]);

interface ListQuery {
  limit: number;
  cursor?: string;
  sort: string;
}

/** One keyset page of `table` (named as in SQL, unaliased, so the cursor's columns resolve). */
const pageOf = async <T>(
  tx: Tx,
  list: ReturnType<typeof directed>,
  query: ListQuery,
  select: (extra: SQL) => SQL,
  where: (SQL | undefined)[],
  toItem: (row: Row) => T,
): Promise<Page<T>> => {
  const page = list.plan(query);
  const found = await rows(
    tx,
    sql`${select(sql`, ${page.key} AS cursor_key`)}
         WHERE ${and(...where, page.where) ?? sql`true`}
         ORDER BY ${sql.join(page.orderBy, sql`, `)}
         LIMIT ${page.fetch}`,
  );
  return page.toResponse(found as (Row & { cursor_key: string; id: string })[], toItem);
};

const eq = (column: SQL, value: unknown) =>
  value === undefined ? undefined : sql`${column} = ${value}`;

// ---------------------------------------------------------------------- shapes

const SUBSCRIPTION_COLUMNS = (extra: SQL = sql``) => sql`
  SELECT subscriptions.id::text AS id, subscriptions.user_id::text AS user_id,
         subscriptions.plan_code::text AS plan, subscriptions.provider::text AS provider,
         subscriptions.environment, subscriptions.status::text AS status,
         subscriptions.provider_subscription_id, subscriptions.current_period_end,
         subscriptions.cancel_at_period_end, subscriptions.grace_ends_at, subscriptions.trial_end,
         subscriptions.scheduled_plan_code::text AS scheduled_plan,
         subscriptions.scheduled_change_at, subscriptions.paused_reason,
         (SELECT e.details ->> 'trial_flag' FROM subscription_events e
           WHERE e.subscription_id = subscriptions.id AND e.details ->> 'trial_flag' IS NOT NULL
           ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) AS trial_flag,
         (SELECT e.details ->> 'review_flag' FROM subscription_events e
           WHERE e.subscription_id = subscriptions.id AND e.details ->> 'review_flag' IS NOT NULL
           ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) AS review_flag,
         subscriptions.created_at${extra}
    FROM subscriptions`;

/** P-1203: subscriptions with a flagged store trial (`any`, or that flag). */
const trialFlagged = (flag: string | undefined) =>
  flag === undefined
    ? undefined
    : sql`EXISTS (SELECT 1 FROM subscription_events e
                  WHERE e.subscription_id = subscriptions.id
                    AND ${flag === 'any' ? sql`e.details ->> 'trial_flag' IS NOT NULL` : sql`e.details ->> 'trial_flag' = ${flag}`})`;
/** A stored flag, or null: an unknown value is not passed on (the contract's two only). */
const trialFlagOf = (value: unknown) =>
  value === 'trial_already_used' || value === 'identity_unavailable' ? value : null;
/** P-1305 (TRX-1079; GAP-MOD10-101): subscriptions with a purchase flagged for review. */
const reviewFlagged = (flag: string | undefined) =>
  flag === undefined
    ? undefined
    : sql`EXISTS (SELECT 1 FROM subscription_events e
                  WHERE e.subscription_id = subscriptions.id
                    AND ${flag === 'any' ? sql`e.details ->> 'review_flag' IS NOT NULL` : sql`e.details ->> 'review_flag' = ${flag}`})`;
/** A stored review flag, or null: an unknown value is not passed on. */
const reviewFlagOf = (value: unknown) => (value === 'verification_required' ? value : null);
const subscriptionOf = (r: Row) => ({
  id: r.id as string,
  user_id: r.user_id as string,
  plan: r.plan as 'free' | 'premium' | 'gold',
  provider: r.provider as never,
  environment: r.environment as 'production' | 'sandbox',
  status: r.status as string,
  provider_subscription_id: r.provider_subscription_id as string,
  current_period_end: iso(r.current_period_end),
  cancel_at_period_end: Boolean(r.cancel_at_period_end),
  grace_ends_at: isoOrNull(r.grace_ends_at),
  trial_end: isoOrNull(r.trial_end),
  scheduled_plan: (r.scheduled_plan ?? null) as 'free' | 'premium' | 'gold' | null,
  scheduled_change_at: isoOrNull(r.scheduled_change_at),
  paused_reason: (r.paused_reason ?? null) as 'suspension' | 'store_pause' | 'admin' | null,
  trial_flag: trialFlagOf(r.trial_flag),
  review_flag: reviewFlagOf(r.review_flag),
  created_at: iso(r.created_at),
});

const TRANSACTION_COLUMNS = (extra: SQL = sql``) => sql`
  SELECT transactions.id::text AS id, transactions.user_id::text AS user_id,
         transactions.subscription_id::text AS subscription_id, products.code AS product,
         transactions.provider::text AS provider, transactions.provider_transaction_id,
         transactions.environment, transactions.kind::text AS kind,
         transactions.status::text AS status, transactions.amount_usd_cents,
         transactions.proration_credit_usd_cents, transactions.charged_amount_minor,
         transactions.charged_currency, transactions.payment_method::text AS payment_method,
         transactions.three_ds_required, transactions.failure_code,
         transactions.fulfilment_pending_at, transactions.occurred_at${extra}
    FROM transactions JOIN products ON products.id = transactions.product_id`;
const transactionOf = (r: Row) => ({
  id: r.id as string,
  user_id: r.user_id as string,
  subscription_id: (r.subscription_id ?? null) as string | null,
  product: r.product as string,
  provider: r.provider as never,
  provider_transaction_id: r.provider_transaction_id as string,
  environment: r.environment as 'production' | 'sandbox',
  kind: r.kind as string,
  status: r.status as string,
  amount_usd_cents: num(r.amount_usd_cents),
  proration_credit_usd_cents: num(r.proration_credit_usd_cents),
  charged_amount_minor: numOrNull(r.charged_amount_minor),
  charged_currency: (r.charged_currency ?? null) as string | null,
  charged_display: formatCharged(
    numOrNull(r.charged_amount_minor),
    (r.charged_currency ?? null) as string | null,
  ),
  payment_method: r.payment_method as string,
  three_ds_required: (r.three_ds_required ?? null) as boolean | null,
  failure_code: (r.failure_code ?? null) as string | null,
  fulfilment_pending_at: isoOrNull(r.fulfilment_pending_at),
  occurred_at: iso(r.occurred_at),
});

/** Why a paid row waits: its failure code first, else a Black Badge, else other. */
export const pendingCauseOf = (t: { failure_code: string | null; product: string }) => {
  if (
    t.failure_code === 'subscription_exists' ||
    t.failure_code === 'subscription_changed' ||
    // P-1301 (TRX-1075): P-1297's charge on the member's own live plan, maybe a real renewal.
    t.failure_code === 'renewal_unmatched'
  ) {
    return t.failure_code;
  }
  if (t.failure_code === null && t.product === 'black_badge') return 'badge_unfulfilled' as const;
  return 'other' as const;
};

const WEBHOOK_COLUMNS = (extra: SQL = sql``) => sql`
  SELECT webhook_events.id::text AS id, webhook_events.provider, webhook_events.event_id,
         webhook_events.event_type, webhook_events.signature_valid, webhook_events.status,
         webhook_events.attempts, webhook_events.attempt_log -> -1 ->> 'error' AS last_error,
         COALESCE((webhook_events.attempt_log -> -1 ->> 'permanent')::boolean, false) AS permanent,
         webhook_events.received_at, webhook_events.processed_at${extra}
    FROM webhook_events`;
const webhookOf = (r: Row) => ({
  id: r.id as string,
  provider: r.provider as string,
  event_id: r.event_id as string,
  event_type: r.event_type as string,
  signature_valid: Boolean(r.signature_valid),
  status: r.status as string,
  attempts: num(r.attempts),
  last_error: (r.last_error ?? null) as string | null,
  permanent: Boolean(r.permanent),
  received_at: iso(r.received_at),
  processed_at: isoOrNull(r.processed_at),
});

const RUN_COLUMNS = (extra: SQL = sql``) => sql`
  SELECT reconciliation_runs.id::text AS id, reconciliation_runs.provider::text AS provider,
         reconciliation_runs.range_from, reconciliation_runs.range_to, reconciliation_runs.status,
         reconciliation_runs.matched, reconciliation_runs.missing_ours,
         reconciliation_runs.missing_provider, reconciliation_runs.amount_mismatch,
         reconciliation_runs.status_mismatch, reconciliation_runs.started_at,
         reconciliation_runs.finished_at${extra}
    FROM reconciliation_runs`;
const runOf = (r: Row) => ({
  id: r.id as string,
  provider: r.provider as never,
  range_from: iso(r.range_from),
  range_to: iso(r.range_to),
  status: r.status as string,
  matched: num(r.matched),
  missing_ours: num(r.missing_ours),
  missing_provider: num(r.missing_provider),
  amount_mismatch: num(r.amount_mismatch),
  status_mismatch: num(r.status_mismatch),
  started_at: iso(r.started_at),
  finished_at: isoOrNull(r.finished_at),
});

// ---------------------------------------------------------------------- the store

export const createAdminBillingStore = (database: Database) => {
  // Plain reads run on the admin pool without a transaction (rule 37 audits writes; the reads
  // of a member's billing go through `audited`).
  const read = <T>(fn: (tx: Tx) => Promise<T>) => fn(database.db as unknown as Tx);
  /**
   * An audited detail read: null (nothing audited) when the row does not exist. P-1043 (TRX-819):
   * `after` names the member the row belongs to (`member_id`), so the row says whose billing was
   * read.
   */
  const audited = async <T>(
    context: AuditContext,
    fn: (tx: Tx) => Promise<T | null>,
    entry: (value: T) => {
      action: string;
      targetType: string;
      targetId: string;
      after?: Record<string, unknown>;
      plain?: readonly string[];
    },
  ): Promise<T | null> => {
    try {
      return await withAuditedAdminTx(database, context, async (tx, audit) => {
        const value = await fn(tx);
        if (value === null) throw new NotFound();
        await audit({ after: null, ...entry(value), before: null });
        return value;
      });
    } catch (error) {
      if (error instanceof NotFound) return null;
      throw error;
    }
  };

  /**
   * P-1042 (TRX-818): a list filtered to one member is that member's billing history, so it writes
   * `member.view` for them in the read's transaction (a failed read writes nothing). Unfiltered,
   * it is a plain read.
   */
  const memberRead = <T>(
    context: AuditContext,
    userId: string | undefined,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> =>
    userId === undefined
      ? read(fn)
      : withAuditedAdminTx(database, context, async (tx, audit) => {
          const value = await fn(tx);
          await recordMemberView(audit, userId);
          return value;
        });

  return {
    subscriptions: (
      context: AuditContext,
      q: ListQuery & {
        user_id?: string;
        status?: string;
        provider?: string;
        environment?: string;
        trial_flag?: string;
        review_flag?: string;
      },
    ) =>
      memberRead(context, q.user_id, (tx) =>
        pageOf(
          tx,
          subscriptionList,
          q,
          SUBSCRIPTION_COLUMNS,
          [
            eq(sql`subscriptions.user_id`, q.user_id),
            q.status === undefined ? undefined : sql`subscriptions.status::text = ${q.status}`,
            q.provider === undefined
              ? undefined
              : sql`subscriptions.provider::text = ${q.provider}`,
            eq(sql`subscriptions.environment`, q.environment),
            trialFlagged(q.trial_flag),
            reviewFlagged(q.review_flag),
          ],
          subscriptionOf,
        ),
      ),

    subscription: (context: AuditContext, id: string) =>
      audited(
        context,
        async (tx) => {
          const [row] = await rows(
            tx,
            sql`${SUBSCRIPTION_COLUMNS()} WHERE subscriptions.id = ${id}::uuid`,
          );
          if (!row) return null;
          const subscription = subscriptionOf(row);
          const events = await rows(
            tx,
            sql`
            SELECT event::text AS event, from_plan::text AS from_plan, to_plan::text AS to_plan,
                   details ->> 'trial_flag' AS trial_flag,
                   details ->> 'review_flag' AS review_flag, occurred_at
              FROM subscription_events WHERE subscription_id = ${id}::uuid ORDER BY id`,
          );
          const grants = await rows(
            tx,
            sql`
            SELECT id::text AS id, source::text AS source, plan_code::text AS plan, starts_at,
                   ends_at, revoked_at
              FROM entitlement_grants WHERE source_id = ${id}::uuid ORDER BY starts_at, id`,
          );
          const money = await rows(
            tx,
            sql`${TRANSACTION_COLUMNS()}
            WHERE transactions.subscription_id = ${id}::uuid
            ORDER BY transactions.occurred_at DESC, transactions.id DESC LIMIT 100`,
          );
          const [trial] = await rows(
            tx,
            sql`
            SELECT id::text AS id, started_at, ends_at, converted_at, cancelled_at
              FROM trials WHERE subscription_id = ${id}::uuid ORDER BY started_at DESC LIMIT 1`,
          );
          const [choice] = await rows(
            tx,
            sql`
            SELECT to_role::text AS to_role, hide_until, created_at FROM lapse_choices
             WHERE user_id = ${subscription.user_id}::uuid ORDER BY created_at DESC LIMIT 1`,
          );
          return {
            subscription,
            events: events.map((e) => ({
              event: e.event as string,
              from_plan: (e.from_plan ?? null) as 'free' | 'premium' | 'gold' | null,
              to_plan: (e.to_plan ?? null) as 'free' | 'premium' | 'gold' | null,
              trial_flag: trialFlagOf(e.trial_flag),
              review_flag: reviewFlagOf(e.review_flag),
              occurred_at: iso(e.occurred_at),
            })),
            grants: grants.map((g) => ({
              id: g.id as string,
              source: g.source as string,
              plan: (g.plan ?? null) as 'free' | 'premium' | 'gold' | null,
              starts_at: iso(g.starts_at),
              ends_at: isoOrNull(g.ends_at),
              revoked_at: isoOrNull(g.revoked_at),
            })),
            transactions: money.map(transactionOf),
            trial: trial
              ? {
                  id: trial.id as string,
                  started_at: iso(trial.started_at),
                  ends_at: iso(trial.ends_at),
                  converted_at: isoOrNull(trial.converted_at),
                  cancelled_at: isoOrNull(trial.cancelled_at),
                }
              : null,
            lapse_choice: choice
              ? {
                  to_role: (choice.to_role ?? null) as string | null,
                  hide_until: isoOrNull(choice.hide_until),
                  created_at: iso(choice.created_at),
                }
              : null,
          };
        },
        (v) => ({
          action: SUBSCRIPTION_VIEW_ACTION,
          targetType: 'subscriptions',
          targetId: v.subscription.id,
          // P-1043 (TRX-819): whose subscription was read.
          after: { member_id: v.subscription.user_id },
          plain: ['member_id'],
        }),
      ),

    transactions: (
      context: AuditContext,
      q: ListQuery & {
        user_id?: string;
        subscription_id?: string;
        status?: string;
        kind?: string;
        provider?: string;
        environment?: string;
      },
    ) =>
      memberRead(context, q.user_id, (tx) =>
        pageOf(
          tx,
          transactionList,
          q,
          TRANSACTION_COLUMNS,
          [
            eq(sql`transactions.user_id`, q.user_id),
            eq(sql`transactions.subscription_id`, q.subscription_id),
            q.status === undefined ? undefined : sql`transactions.status::text = ${q.status}`,
            q.kind === undefined ? undefined : sql`transactions.kind::text = ${q.kind}`,
            q.provider === undefined ? undefined : sql`transactions.provider::text = ${q.provider}`,
            eq(sql`transactions.environment`, q.environment),
          ],
          transactionOf,
        ),
      ),

    transaction: (context: AuditContext, id: string) =>
      audited(
        context,
        async (tx) => {
          const [row] = await rows(
            tx,
            sql`${TRANSACTION_COLUMNS()} WHERE transactions.id = ${id}::uuid`,
          );
          if (!row) return null;
          const [invoice] = await rows(
            tx,
            sql`
            SELECT id::text AS id, number, total_usd_cents, pdf_storage_key IS NOT NULL AS rendered
              FROM invoices WHERE transaction_id = ${id}::uuid`,
          );
          const refunds = await rows(
            tx,
            sql`
            SELECT id::text AS id, amount_usd_cents, status::text AS status, reason::text AS reason,
                   created_at
              FROM refunds WHERE transaction_id = ${id}::uuid ORDER BY created_at, id`,
          );
          return {
            transaction: transactionOf(row),
            invoice: invoice
              ? {
                  id: invoice.id as string,
                  number: invoice.number as string,
                  total_usd_cents: num(invoice.total_usd_cents),
                  rendered: Boolean(invoice.rendered),
                }
              : null,
            refunds: refunds.map((r) => ({
              id: r.id as string,
              amount_usd_cents: num(r.amount_usd_cents),
              status: r.status as string,
              reason: r.reason as string,
              created_at: iso(r.created_at),
            })),
          };
        },
        (v) => ({
          action: TRANSACTION_VIEW_ACTION,
          targetType: 'transactions',
          targetId: v.transaction.id,
          // P-1043 (TRX-819): whose payment was read.
          after: { member_id: v.transaction.user_id },
          plain: ['member_id'],
        }),
      ),

    pendingFulfilment: (q: ListQuery) =>
      read((tx) =>
        pageOf(
          tx,
          pendingList,
          q,
          TRANSACTION_COLUMNS,
          [sql`transactions.fulfilment_pending_at IS NOT NULL`],
          (r) => {
            const transaction = transactionOf(r);
            const cause = pendingCauseOf(transaction);
            return {
              transaction,
              cause,
              // P-1301 (TRX-1075): a possible renewal is looked into before any refund.
              next_step:
                cause === 'renewal_unmatched' ? ('investigate' as const) : ('refund' as const),
              refund_path: '/admin/v1/billing/refunds' as const,
              investigate_path: `/admin/v1/billing/transactions/${transaction.id}`,
            };
          },
        ),
      ),

    invoices: (context: AuditContext, q: ListQuery & { user_id?: string }) =>
      memberRead(context, q.user_id, (tx) =>
        pageOf(
          tx,
          invoiceList,
          q,
          (extra) =>
            sql`SELECT invoices.id::text AS id, invoices.number, invoices.user_id::text AS user_id,
                     invoices.transaction_id::text AS transaction_id, invoices.total_usd_cents,
                     invoices.billed_via::text AS billed_via, invoices.issued_at,
                     invoices.pdf_storage_key IS NOT NULL AS rendered ${extra}
                FROM invoices`,
          [eq(sql`invoices.user_id`, q.user_id)],
          (r) => ({
            id: r.id as string,
            number: r.number as string,
            user_id: r.user_id as string,
            transaction_id: r.transaction_id as string,
            total_usd_cents: num(r.total_usd_cents),
            billed_via: r.billed_via as never,
            issued_at: iso(r.issued_at),
            rendered: Boolean(r.rendered),
          }),
        ),
      ),

    /**
     * P-1043 (TRX-819): a rendered receipt's link, signed by `sign`, and one
     * `billing.invoice.download` row (the invoice; `after: { member_id }`) in the transaction that
     * reads it. Null when there is no such invoice; `not_rendered` while it has no PDF. A refusal
     * (`sign` throws when no bucket is set) rolls back, so only a link given is audited.
     */
    invoiceDownload: async <T>(
      context: AuditContext,
      id: string,
      sign: (key: string) => Promise<T>,
    ): Promise<T | null> => {
      try {
        return await withAuditedAdminTx(database, context, async (tx, audit) => {
          const [row] = await rows(
            tx,
            sql`SELECT pdf_storage_key AS key, user_id::text AS user_id
                  FROM invoices WHERE id = ${id}::uuid`,
          );
          if (!row) throw new NotFound();
          if (row.key === null || row.key === undefined) throw new ProblemError('not_rendered');
          const link = await sign(row.key as string);
          await audit({
            action: INVOICE_DOWNLOAD_ACTION,
            targetType: 'invoices',
            targetId: id,
            before: null,
            after: { member_id: row.user_id as string },
            plain: ['member_id'],
          });
          return link;
        });
      } catch (error) {
        if (error instanceof NotFound) return null;
        throw error;
      }
    },

    drift: () =>
      read(async (tx) => {
        const found = await rows(
          tx,
          sql`
          SELECT user_id::text AS user_id, cached_role::text AS cached_role,
                 computed_role::text AS computed_role, cached_plan::text AS cached_plan,
                 computed_plan::text AS computed_plan
            FROM v_role_drift ORDER BY user_id LIMIT ${DRIFT_LIMIT + 1}`,
        );
        return {
          items: found.slice(0, DRIFT_LIMIT).map((r) => ({
            user_id: r.user_id as string,
            cached_role: (r.cached_role ?? null) as string | null,
            computed_role: (r.computed_role ?? null) as string | null,
            cached_plan: (r.cached_plan ?? null) as 'free' | 'premium' | 'gold' | null,
            computed_plan: (r.computed_plan ?? null) as 'free' | 'premium' | 'gold' | null,
          })),
          truncated: found.length > DRIFT_LIMIT,
        };
      }),

    webhooks: (q: ListQuery & { provider?: string; status?: string }) =>
      read((tx) =>
        pageOf(
          tx,
          webhookList,
          q,
          WEBHOOK_COLUMNS,
          [
            sql`webhook_events.provider IN (${BILLING_PROVIDERS_SQL})`,
            eq(sql`webhook_events.provider`, q.provider),
            eq(sql`webhook_events.status`, q.status),
          ],
          webhookOf,
        ),
      ),

    webhook: (context: AuditContext, id: string) =>
      audited(
        context,
        async (tx) => {
          const [base] = await rows(
            tx,
            sql`${WEBHOOK_COLUMNS()}
            WHERE webhook_events.id = ${id}::uuid
              AND webhook_events.provider IN (${BILLING_PROVIDERS_SQL})`,
          );
          if (!base) return null;
          const [raw] = await rows(
            tx,
            sql`
            SELECT payload, attempt_log FROM webhook_events WHERE id = ${id}::uuid`,
          );
          return {
            webhook: webhookOf(base),
            payload: maskPayload(raw!.payload),
            attempt_log: raw!.attempt_log as Record<string, unknown>[],
          };
        },
        (v) => ({
          action: WEBHOOK_VIEW_ACTION,
          targetType: 'webhook_events',
          targetId: v.webhook.id,
        }),
      ),

    reconciliation: (q: ListQuery) =>
      read((tx) => pageOf(tx, reconciliationList, q, RUN_COLUMNS, [], runOf)),

    reconciliationRun: (id: string) =>
      read(async (tx) => {
        const [run] = await rows(
          tx,
          sql`${RUN_COLUMNS()} WHERE reconciliation_runs.id = ${id}::uuid`,
        );
        if (!run) return null;
        const items = await rows(
          tx,
          sql`
          SELECT id::text AS id, kind, provider_transaction_id, transaction_id::text AS transaction_id,
                 status, note, explained_at
            FROM reconciliation_items
           WHERE first_run_id = ${id}::uuid OR last_seen_run_id = ${id}::uuid
           ORDER BY created_at, id LIMIT 500`,
        );
        return {
          run: runOf(run),
          items: items.map((i) => ({
            id: i.id as string,
            kind: i.kind as string,
            provider_transaction_id: i.provider_transaction_id as string,
            transaction_id: (i.transaction_id ?? null) as string | null,
            status: i.status as string,
            note: (i.note ?? null) as string | null,
            explained_at: isoOrNull(i.explained_at),
          })),
        };
      }),

    plans: () =>
      read(async (tx) => ({
        items: (
          await rows(
            tx,
            sql`
          SELECT code::text AS code, rank, grants_role::text AS grants_role, name_key, is_active
            FROM plans ORDER BY rank`,
          )
        ).map((p) => ({
          code: p.code as 'free' | 'premium' | 'gold',
          rank: num(p.rank),
          grants_role: (p.grants_role ?? null) as string | null,
          name_key: p.name_key as string,
          is_active: Boolean(p.is_active),
        })),
      })),

    prices: (history: boolean) =>
      read(async (tx) => ({
        items: (
          await rows(
            tx,
            sql`
          SELECT prices.id::text AS id, products.code AS product,
                 products.plan_code::text AS plan, prices.version,
                 prices.provider::text AS provider, prices.provider_product_id,
                 prices.amount_usd_cents, prices.interval::text AS interval, prices.trial_days,
                 prices.valid_from, prices.valid_to, prices.is_active,
                 -- P-1253 (TRX-1027; GAP-MOD10-123): the newest waiting request that would change
                 -- this row (a close of it, or a new version replacing it while open), not expired.
                 (SELECT a.id::text FROM admin_approvals a
                   WHERE a.status = 'pending' AND a.expires_at > now() AND a.target_type = 'prices'
                     AND ((a.action = ${PRICE_CLOSE_ACTION} AND a.target_id = prices.id::text)
                       OR (a.action = ${PRICE_CREATE_ACTION} AND prices.valid_to IS NULL
                           AND a.target_id = products.code || '/' || prices.provider::text))
                   ORDER BY a.requested_at DESC LIMIT 1) AS pending_approval_id
            FROM prices JOIN products ON products.id = prices.product_id
           WHERE ${history ? sql`true` : sql`prices.valid_to IS NULL`}
           ORDER BY products.code, prices.provider, prices.version DESC`,
          )
        ).map((p) => ({
          id: p.id as string,
          product: p.product as string,
          plan: (p.plan ?? null) as 'free' | 'premium' | 'gold' | null,
          version: num(p.version),
          provider: p.provider as never,
          provider_product_id: p.provider_product_id as string,
          amount_usd_cents: num(p.amount_usd_cents),
          interval: p.interval as string,
          trial_days: num(p.trial_days),
          valid_from: iso(p.valid_from),
          valid_to: isoOrNull(p.valid_to),
          is_active: Boolean(p.is_active),
          pending_approval_id: (p.pending_approval_id ?? null) as string | null,
        })),
      })),

    matrix: () =>
      read(async (tx) => {
        const [version] = await rows(tx, sql`SELECT version FROM entitlement_matrix_version`);
        const keys = await rows(
          tx,
          sql`
          SELECT key, value_type, description FROM entitlements ORDER BY key`,
        );
        const cells = await rows(
          tx,
          sql`
          SELECT role::text AS role, entitlement_key AS key, value FROM role_entitlements
           ORDER BY role, entitlement_key`,
        );
        const values: Record<string, Record<string, unknown>> = {};
        for (const c of cells) (values[c.role as string] ??= {})[c.key as string] = c.value;
        // P-1253 (TRX-1027; GAP-MOD10-123): a change to the matrix already waiting, not expired.
        const [pending] = await rows(
          tx,
          sql`
          SELECT id::text AS id FROM admin_approvals
           WHERE action = ${MATRIX_UPDATE_ACTION} AND target_type = 'role_entitlements'
             AND status = 'pending' AND expires_at > now()
           ORDER BY requested_at DESC LIMIT 1`,
        );
        return {
          version: num(version?.version ?? 0),
          entitlements: keys.map((k) => ({
            key: k.key as string,
            value_type: k.value_type as string,
            description: k.description as string,
          })),
          values,
          pending_approval_id: (pending?.id ?? null) as string | null,
        };
      }),

    trials: (context: AuditContext, q: ListQuery & { user_id?: string }) =>
      memberRead(context, q.user_id, (tx) =>
        pageOf(
          tx,
          trialList,
          q,
          (extra) =>
            sql`SELECT trials.id::text AS id, trials.user_id::text AS user_id,
                     trials.plan_code::text AS plan, trials.provider::text AS provider,
                     trials.subscription_id::text AS subscription_id, trials.started_at,
                     trials.ends_at, trials.converted_at, trials.cancelled_at ${extra}
                FROM trials`,
          [eq(sql`trials.user_id`, q.user_id)],
          (r) => ({
            id: r.id as string,
            user_id: r.user_id as string,
            plan: r.plan as 'free' | 'premium' | 'gold',
            provider: r.provider as never,
            subscription_id: (r.subscription_id ?? null) as string | null,
            started_at: iso(r.started_at),
            ends_at: iso(r.ends_at),
            converted_at: isoOrNull(r.converted_at),
            cancelled_at: isoOrNull(r.cancelled_at),
          }),
        ),
      ),

    revenue: (q: { from: string; to: string; include_sandbox: boolean }) =>
      read(async (tx) => {
        const found = q.include_sandbox
          ? await rows(
              tx,
              sql`
              SELECT date_trunc('day', t.occurred_at)::date::text AS day, t.provider::text AS provider,
                     pr.code AS product, coalesce(p.country::text, 'ZZ') AS country,
                     count(*) FILTER (WHERE t.kind IN ('purchase','renewal','upgrade','trial_conversion') AND t.status = 'succeeded') AS paid_count,
                     coalesce(sum(t.amount_usd_cents) FILTER (WHERE t.kind IN ('purchase','renewal','upgrade','trial_conversion') AND t.status = 'succeeded'), 0) AS gross,
                     coalesce(sum(t.amount_usd_cents) FILTER (WHERE t.kind IN ('refund','chargeback')), 0) AS refunds
                FROM transactions t JOIN products pr ON pr.id = t.product_id
                LEFT JOIN profiles p ON p.user_id = t.user_id
               WHERE t.occurred_at >= ${q.from}::date AND t.occurred_at < ${q.to}::date + 1
               GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
            )
          : await rows(
              tx,
              sql`
              SELECT day::text AS day, provider::text AS provider, product_code AS product, country,
                     paid_count, gross_usd_cents AS gross, refunds_usd_cents AS refunds
                FROM mv_revenue_daily
               WHERE day >= ${q.from}::date AND day <= ${q.to}::date
               ORDER BY day, provider, product_code, country`,
            );
        return {
          rows: found.map((r) => ({
            day: r.day as string,
            provider: r.provider as string,
            product: r.product as string,
            country: r.country as string,
            paid_count: num(r.paid_count),
            gross_usd_cents: num(r.gross),
            refunds_usd_cents: num(r.refunds),
          })),
          include_sandbox: q.include_sandbox,
        };
      }),

    offers: () =>
      read(async (tx) => {
        const [flag] = await rows(
          tx,
          sql`SELECT value FROM remote_config WHERE key = 'offers.enabled'`,
        );
        const items = await rows(
          tx,
          sql`
          SELECT id::text AS id, slug, type, status, starts_at, ends_at FROM offer_campaigns
           ORDER BY starts_at DESC, id LIMIT 200`,
        );
        return {
          enabled: flag?.value === true,
          items: items.map((o) => ({
            id: o.id as string,
            slug: o.slug as string,
            type: o.type as string,
            status: o.status as string,
            starts_at: iso(o.starts_at),
            ends_at: iso(o.ends_at),
          })),
        };
      }),
  };
};

export type AdminBillingStore = ReturnType<typeof createAdminBillingStore>;
