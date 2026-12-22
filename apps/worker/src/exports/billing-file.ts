import { sql, type SQL } from 'drizzle-orm';
import { csvField, guardCell } from './audit-file';

// Billing and revenue exports (P-0529, MOD-10-API-10d, TRX-311): A19's transactions,
// subscriptions and invoices, and A23's daily revenue, as CSV. Members appear by user id only:
// no email, phone, name or nickname (Member 360 identifies a member under its own audit). No
// webhook payloads, card tokens, identity hashes or invoice PDFs.

export const BILLING_MODULE = 'A19';
export const REVENUE_MODULE = 'A23';
export const REVENUE_KIND = 'revenue_daily';
export const BILLING_TABLES = ['transactions', 'subscriptions', 'invoices'] as const;
export type BillingTable = (typeof BILLING_TABLES)[number];

/** A UTC instant as text, the form of the audit export. */
const at = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface TableSpec {
  /** The file's columns, in order; each is a text column of `select`. */
  columns: readonly string[];
  /** `SELECT … FROM …` with every column as text, plus `k_at` and `k_id` for the keyset. */
  select: SQL;
  /** The instant the range and the order use, and the row id. */
  instant: SQL;
  id: SQL;
}

const SPECS: Record<BillingTable, TableSpec> = {
  transactions: {
    columns: [
      'id',
      'user_id',
      'subscription_id',
      'product',
      'provider',
      'provider_transaction_id',
      'environment',
      'kind',
      'status',
      'amount_usd_cents',
      'proration_credit_usd_cents',
      'charged_amount_minor',
      'charged_currency',
      'payment_method',
      'three_ds_required',
      'failure_code',
      'occurred_at',
    ],
    select: sql`
      SELECT t.id::text AS id, t.user_id::text AS user_id, t.subscription_id::text AS subscription_id,
             pr.code AS product, t.provider::text AS provider, t.provider_transaction_id,
             t.environment::text AS environment, t.kind::text AS kind, t.status::text AS status,
             t.amount_usd_cents::text AS amount_usd_cents,
             t.proration_credit_usd_cents::text AS proration_credit_usd_cents,
             t.charged_amount_minor::text AS charged_amount_minor, t.charged_currency::text AS charged_currency,
             t.payment_method::text AS payment_method, t.three_ds_required::text AS three_ds_required,
             t.failure_code, ${at(sql`t.occurred_at`)} AS occurred_at,
             ${at(sql`t.occurred_at`)} AS k_at, t.id::text AS k_id
        FROM transactions t JOIN products pr ON pr.id = t.product_id`,
    instant: sql`t.occurred_at`,
    id: sql`t.id`,
  },
  subscriptions: {
    columns: [
      'id',
      'user_id',
      'plan',
      'provider',
      'environment',
      'status',
      'provider_subscription_id',
      'current_period_end',
      'cancel_at_period_end',
      'grace_ends_at',
      'trial_end',
      'scheduled_plan',
      'scheduled_change_at',
      'created_at',
    ],
    select: sql`
      SELECT s.id::text AS id, s.user_id::text AS user_id, s.plan_code::text AS plan,
             s.provider::text AS provider, s.environment::text AS environment, s.status::text AS status,
             s.provider_subscription_id, ${at(sql`s.current_period_end`)} AS current_period_end,
             s.cancel_at_period_end::text AS cancel_at_period_end,
             ${at(sql`s.grace_ends_at`)} AS grace_ends_at, ${at(sql`s.trial_end`)} AS trial_end,
             s.scheduled_plan_code::text AS scheduled_plan,
             ${at(sql`s.scheduled_change_at`)} AS scheduled_change_at,
             ${at(sql`s.created_at`)} AS created_at,
             ${at(sql`s.created_at`)} AS k_at, s.id::text AS k_id
        FROM subscriptions s`,
    instant: sql`s.created_at`,
    id: sql`s.id`,
  },
  invoices: {
    columns: [
      'id',
      'number',
      'user_id',
      'transaction_id',
      'subtotal_usd_cents',
      'credit_usd_cents',
      'total_usd_cents',
      'billed_via',
      'provider_invoice_id',
      'issued_at',
    ],
    select: sql`
      SELECT i.id::text AS id, i.number, i.user_id::text AS user_id,
             i.transaction_id::text AS transaction_id,
             i.subtotal_usd_cents::text AS subtotal_usd_cents,
             i.credit_usd_cents::text AS credit_usd_cents, i.total_usd_cents::text AS total_usd_cents,
             i.billed_via::text AS billed_via, i.provider_invoice_id,
             ${at(sql`i.issued_at`)} AS issued_at,
             ${at(sql`i.issued_at`)} AS k_at, i.id::text AS k_id
        FROM invoices i`,
    instant: sql`i.issued_at`,
    id: sql`i.id`,
  },
};

export const billingColumns = (table: BillingTable) => SPECS[table].columns;

export const REVENUE_COLUMNS = [
  'day',
  'provider',
  'product',
  'country',
  'paid_count',
  'gross_usd_cents',
  'refunds_usd_cents',
] as const;

/** A whole number is written as it is; any other cell is guarded against formulas. */
const INTEGER = /^-?\d+$/;
export const cellOf = (value: string | null | undefined): string =>
  value === null || value === undefined
    ? ''
    : csvField(INTEGER.test(value) ? value : guardCell(value));

export const csvRow = (columns: readonly string[], row: Record<string, unknown>): string =>
  `${columns.map((column) => cellOf(row[column] as string | null)).join(',')}\r\n`;

export const csvHead = (columns: readonly string[]): string => `${columns.join(',')}\r\n`;

/** `from` to `to`, both whole UTC days, inclusive. */
export interface DayRange {
  from: string;
  to: string;
}

/**
 * One batch of a billing table in the range, after the keyset `(after_at, after_id)`, oldest
 * first. Every row, sandbox included, as A19's lists show them.
 */
export const billingBatch = (
  table: BillingTable,
  range: DayRange,
  after: { at: string; id: string } | null,
  limit: number,
): SQL => {
  const spec = SPECS[table];
  const keyset = after
    ? sql`AND (${spec.instant}, ${spec.id}) > (${after.at}::timestamptz, ${after.id}::uuid)`
    : sql``;
  return sql`${spec.select}
     WHERE ${spec.instant} >= ${range.from}::date AND ${spec.instant} < ${range.to}::date + 1
       ${keyset}
     ORDER BY ${spec.instant}, ${spec.id}
     LIMIT ${limit}`;
};

/**
 * A23's rows for the range: daily totals by provider, product and member country (ZZ when
 * unknown), the same as `/reports/revenue`. Aggregates only, never a member row.
 */
export const revenueQuery = (range: DayRange, includeSandbox: boolean): SQL =>
  includeSandbox
    ? sql`
      SELECT date_trunc('day', t.occurred_at)::date::text AS day, t.provider::text AS provider,
             pr.code AS product, coalesce(p.country::text, 'ZZ') AS country,
             count(*) FILTER (WHERE t.kind IN ('purchase','renewal','upgrade','trial_conversion') AND t.status = 'succeeded')::text AS paid_count,
             coalesce(sum(t.amount_usd_cents) FILTER (WHERE t.kind IN ('purchase','renewal','upgrade','trial_conversion') AND t.status = 'succeeded'), 0)::text AS gross_usd_cents,
             coalesce(sum(t.amount_usd_cents) FILTER (WHERE t.kind IN ('refund','chargeback')), 0)::text AS refunds_usd_cents
        FROM transactions t JOIN products pr ON pr.id = t.product_id
        LEFT JOIN profiles p ON p.user_id = t.user_id
       WHERE t.occurred_at >= ${range.from}::date AND t.occurred_at < ${range.to}::date + 1
       GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`
    : sql`
      SELECT day::text AS day, provider::text AS provider, product_code AS product, country::text AS country,
             paid_count::text AS paid_count, gross_usd_cents::text AS gross_usd_cents,
             refunds_usd_cents::text AS refunds_usd_cents
        FROM mv_revenue_daily
       WHERE day >= ${range.from}::date AND day <= ${range.to}::date
       ORDER BY day, provider, product_code, country`;

/** `billing/{export_id}.csv` and `revenue/{export_id}.csv`: a retry replaces the same object. */
export const billingExportKey = (exportId: string) => `billing/${exportId}.csv`;
export const revenueExportKey = (exportId: string) => `revenue/${exportId}.csv`;
