import type { AdminRevenueSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { BILLING_PROVIDERS, type BillingProvider } from './billing';

// Admin spec A23 "Revenue reports" (MOD-10-ADM-04, P-0889; TRX-664; coordinator rulings of 24 Dec
// 2026): what the console can say from `GET /reports/revenue`, which serves `mv_revenue_daily`'s
// daily rows (day, provider, product, member country, paid count, gross and refunds in US cents;
// production only unless sandbox is asked for). Gross is succeeded purchases, renewals, upgrades
// and trial conversions; "refunds" is refunds and chargebacks together (the view sums both), and
// both are non-negative (`usd_cents`), so net is gross less them, "before fees" (store and
// provider fees are not in the rows). MRR and its movements, churn, ARPPU, LTV, cohorts and the
// disputes summary have no API read (GAP-MOD10-114, P-0932), so nothing here derives them. The
// filters and grouping are the page's own, over at most 366 days of rows. Pure: the pages and
// their tests share it.

export type RevenueRow = z.infer<typeof AdminRevenueSchema>['rows'][number];

export const REPORT_TABS = ['summary', 'plans', 'black_badge', 'refunds', 'payouts'] as const;
export type ReportTab = (typeof REPORT_TABS)[number];
export const INTERVALS = ['day', 'week', 'month'] as const;
export type Interval = (typeof INTERVALS)[number];
/**
 * The products by plan, as `products.code` names them (baseline 0001: black_badge one-off,
 * premium_monthly, gold_monthly). A code not listed here shows as itself.
 */
export const PRODUCT_PLAN: Record<string, 'premium' | 'gold' | 'black_badge'> = {
  premium_monthly: 'premium',
  gold_monthly: 'gold',
  black_badge: 'black_badge',
};
export const PLANS = ['premium', 'gold', 'black_badge'] as const;
export type Plan = (typeof PLANS)[number];
/** The API reads at most 366 days at once. */
export const MAX_DAYS = 366;
export const DEFAULT_DAYS = 30;

export interface ReportSearch {
  from: string;
  to: string;
  interval: Interval;
  provider?: BillingProvider;
  plan?: Plan;
  country?: string;
  sandbox: boolean;
  tab: ReportTab;
}

const DAY_MS = 86_400_000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const COUNTRY = /^[A-Z]{2}$/;

const toDay = (date: Date) => date.toISOString().slice(0, 10);
const parseDay = (value: unknown): Date | undefined => {
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || toDay(date) !== value ? undefined : date;
};
const addDays = (day: string, days: number) =>
  toDay(new Date(new Date(`${day}T00:00:00Z`).getTime() + days * DAY_MS));
/** Days from `from` to `to`, both counted. */
export const spanDays = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  typeof value === 'string' && (values as readonly string[]).includes(value)
    ? (value as T)
    : undefined;

/**
 * The search a URL may carry; anything else falls back. A range that is backwards or longer than
 * the API reads is replaced by the last 30 days to `today`.
 */
export const reportSearch = (raw: Record<string, unknown>, today: Date): ReportSearch => {
  const end = toDay(today);
  const from = parseDay(raw.from);
  const to = parseDay(raw.to);
  const valid =
    from && to && from <= to && to <= today && spanDays(toDay(from), toDay(to)) <= MAX_DAYS;
  const country = typeof raw.country === 'string' ? raw.country.toUpperCase() : undefined;
  return {
    from: valid ? toDay(from) : addDays(end, -(DEFAULT_DAYS - 1)),
    to: valid ? toDay(to) : end,
    interval: oneOf(INTERVALS, raw.interval) ?? 'day',
    provider: oneOf(BILLING_PROVIDERS, raw.provider),
    plan: oneOf(PLANS, raw.plan),
    country: country && COUNTRY.test(country) ? country : undefined,
    sandbox: raw.sandbox === true || raw.sandbox === 'true',
    tab: oneOf(REPORT_TABS, raw.tab) ?? 'summary',
  };
};

/** The same number of days just before the range, for the tiles' comparison. */
export const previousRange = (from: string, to: string) => {
  const days = spanDays(from, to);
  return { from: addDays(from, -days), to: addDays(from, -1) };
};

export const planOf = (product: string): string => PRODUCT_PLAN[product] ?? product;

/** The rows the page's provider, plan and country filters keep. */
export const filterRows = (
  rows: readonly RevenueRow[],
  search: Pick<ReportSearch, 'provider' | 'plan' | 'country'>,
) =>
  rows.filter(
    (row) =>
      (!search.provider || row.provider === search.provider) &&
      (!search.plan || planOf(row.product) === search.plan) &&
      (!search.country || row.country === search.country),
  );

export interface Totals {
  gross: number;
  refunds: number;
  /** Gross less refunds and chargebacks, before fees. */
  net: number;
  paid: number;
}

export const totals = (rows: readonly RevenueRow[]): Totals => {
  let gross = 0;
  let refunds = 0;
  let paid = 0;
  for (const row of rows) {
    gross += row.gross_usd_cents;
    refunds += row.refunds_usd_cents;
    paid += row.paid_count;
  }
  return { gross, refunds, net: gross - refunds, paid };
};

/** A change from the previous period, in whole percent; null when there was nothing before. */
export const change = (now: number, before: number): number | null =>
  before === 0 ? null : Math.round(((now - before) / before) * 100);

/** The start day of the bucket a day falls in: itself, its ISO week's Monday, or its month's 1st. */
export const bucketOf = (day: string, interval: Interval) => {
  if (interval === 'day') return day;
  if (interval === 'month') return `${day.slice(0, 7)}-01`;
  const weekday = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(day, -weekday);
};

/** Every bucket of the range in order, so a quiet one shows as 0, not as a gap. */
export const buckets = (from: string, to: string, interval: Interval) => {
  const out: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const bucket = bucketOf(day, interval);
    if (out.at(-1) !== bucket) out.push(bucket);
  }
  return out;
};

/** One value per bucket of the range, summed from the rows. */
export const series = (
  rows: readonly RevenueRow[],
  range: Pick<ReportSearch, 'from' | 'to' | 'interval'>,
  value: (row: RevenueRow) => number,
) => {
  const order = buckets(range.from, range.to, range.interval);
  const sums = new Map(order.map((bucket) => [bucket, 0]));
  for (const row of rows) {
    const bucket = bucketOf(row.day, range.interval);
    if (sums.has(bucket)) sums.set(bucket, (sums.get(bucket) ?? 0) + value(row));
  }
  return { categories: order, values: order.map((bucket) => sums.get(bucket) ?? 0) };
};

/** Totals by a key (plan, provider, country), largest gross first. */
export const breakdown = (rows: readonly RevenueRow[], key: (row: RevenueRow) => string) => {
  const groups = new Map<string, RevenueRow[]>();
  for (const row of rows) {
    const name = key(row);
    groups.set(name, [...(groups.get(name) ?? []), row]);
  }
  return [...groups.entries()]
    .map(([name, items]) => ({ name, ...totals(items) }))
    .sort((a, b) => b.gross - a.gross || a.name.localeCompare(b.name));
};

/** The countries the rows carry, for the filter (ZZ = unknown). */
export const countriesOf = (rows: readonly RevenueRow[]) =>
  [...new Set(rows.map((row) => row.country))].sort();

/**
 * The search for a URL: defaults left out, the range too when it is the default one (the last 30
 * days to `today`), so the page's own address stays `/revenue/reports`.
 */
export const searchParams = (search: ReportSearch, today: Date = new Date()) => {
  const fallback = reportSearch({}, today);
  const defaultRange = search.from === fallback.from && search.to === fallback.to;
  return {
    ...(defaultRange ? {} : { from: search.from, to: search.to }),
    ...(search.interval === 'day' ? {} : { interval: search.interval }),
    ...(search.provider ? { provider: search.provider } : {}),
    ...(search.plan ? { plan: search.plan } : {}),
    ...(search.country ? { country: search.country } : {}),
    ...(search.sandbox ? { sandbox: true } : {}),
    ...(search.tab === 'summary' ? {} : { tab: search.tab }),
  };
};
