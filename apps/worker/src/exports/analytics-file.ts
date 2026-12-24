import { createHash } from 'node:crypto';
import {
  ANALYTICS_REPORT_QUERY_SCHEMAS,
  ANALYTICS_REPORT_TABS,
  type AnalyticsReportTab,
} from '@1minitman/contracts';
import {
  funnel,
  markets,
  matchingHealth,
  retention,
  safetyKpis,
  type AnalyticsScope,
  type Database,
  type Tx,
} from '@1minitman/db';
import { csvHead, csvRow, REVENUE_COLUMNS, revenueQuery } from './billing-file';

// The A34 analytics export (MOD-18-API-05b, P-0965; TRX-740; MOD-18 rules 11–13; coordinator, 24
// Dec 2026): one tab's figures as CSV, read with the scopes the requesting admin held when they
// asked (kept in the export's filters). Each metric is a row; a member count under 10 is written
// `<10` and its value never (rule 12), a rate over suppressed members likewise; a figure the tab
// leaves out (a total withheld because it would reveal one, a conversion it cannot compute) is an
// empty cell. Revenue embeds A23's daily
// rows. Every text cell gets the formula guard (TRX-118, `csvRow`).

export const ANALYTICS_MODULE = 'A34';
export const ANALYTICS_KIND = 'analytics';
export const ANALYTICS_EXPORT_COLUMNS = [
  'tab',
  'segment',
  'metric',
  'value',
  'numerator',
  'denominator',
] as const;
export const analyticsExportKey = (exportId: string) => `analytics/${exportId}.csv`;

export interface AnalyticsPlan {
  tab: AnalyticsReportTab;
  query: Record<string, unknown>;
  scopes: AnalyticsScope[];
}

const SCOPE_KINDS = new Set(['global', 'country', 'city', 'queue', 'own']);

/** The claim's filters as a plan, or null when they are not one (the build refuses it). */
export const analyticsPlanOf = (filters: Record<string, unknown>): AnalyticsPlan | null => {
  const { tab, query, scopes } = filters;
  if (typeof tab !== 'string' || !(ANALYTICS_REPORT_TABS as readonly string[]).includes(tab)) {
    return null;
  }
  if (
    typeof query !== 'object' ||
    query === null ||
    !Array.isArray(scopes) ||
    scopes.length === 0
  ) {
    return null;
  }
  const parsed = ANALYTICS_REPORT_QUERY_SCHEMAS[tab as AnalyticsReportTab].safeParse(query);
  if (!parsed.success) return null;
  const valid = scopes.every(
    (s: unknown) =>
      typeof s === 'object' &&
      s !== null &&
      SCOPE_KINDS.has((s as AnalyticsScope).kind) &&
      ((s as AnalyticsScope).value === null || typeof (s as AnalyticsScope).value === 'string'),
  );
  if (!valid) return null;
  return {
    tab: tab as AnalyticsReportTab,
    query: query as Record<string, unknown>,
    scopes: (scopes as AnalyticsScope[]).map((s) => ({ kind: s.kind, value: s.value })),
  };
};

type Row = Record<(typeof ANALYTICS_EXPORT_COLUMNS)[number], string>;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const LABELS = ['segment', 'cohort', 'country', 'step', 'day'] as const;

/**
 * Walks a tab's result into rows. A member cell (`value`, `suppressed`) and a rate cell
 * (`numerator`, `denominator`, `rate`, `suppressed`) are one row each; a suppressed one writes
 * `<10` and no figure; `null` (a withheld total, a rate that cannot be computed) an empty cell.
 * An array's
 * items are labelled by their segment, cohort, country, step or period.
 */
export const flattenResult = (tab: string, result: unknown): Row[] => {
  const rows: Row[] = [];
  const add = (segment: string, metric: string, value: string, n = '', d = '') =>
    rows.push({ tab, segment, metric, value, numerator: n, denominator: d });
  const walk = (node: unknown, segment: string, metric: string) => {
    // No figure: a total the tab withholds (rule 12) or a rate it cannot compute.
    if (node === null || node === undefined) return add(segment, metric, '');
    if (!isObject(node)) return add(segment, metric, String(node));
    if ('suppressed' in node && 'rate' in node) {
      return node.suppressed === true
        ? add(segment, metric, '<10')
        : add(
            segment,
            metric,
            node.rate === null ? '' : String(node.rate),
            String(node.numerator ?? ''),
            String(node.denominator ?? ''),
          );
    }
    if ('suppressed' in node && 'value' in node && Object.keys(node).length === 2) {
      return add(segment, metric, node.suppressed === true ? '<10' : String(node.value ?? ''));
    }
    if (Array.isArray(node)) {
      (node as unknown[]).forEach((item, i) => {
        const label = isObject(item)
          ? (LABELS.map((k) => item[k]).find((v) => typeof v === 'string') ??
            ('n' in item ? `period ${String(item.n)}` : String(i)))
          : String(i);
        const inner = isObject(item)
          ? Object.fromEntries(
              Object.entries(item).filter(
                ([k]) => !(LABELS as readonly string[]).includes(k) && k !== 'n',
              ),
            )
          : item;
        walk(inner, segment ? `${segment} / ${label}` : label, metric);
      });
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      walk(value, segment, metric ? `${metric}.${key}` : key);
    }
  };
  walk(result, '', '');
  return rows;
};

const range = (q: Record<string, unknown>) => ({ from: String(q.from), to: String(q.to) });

/** The tab's read, as A34's routes make it (`postgres-analytics.ts`), with the kept scopes. */
const readTab = async (tx: Tx, plan: AnalyticsPlan): Promise<unknown> => {
  const q = ANALYTICS_REPORT_QUERY_SCHEMAS[plan.tab].parse(plan.query) as Record<string, unknown>;
  const country = typeof q.country === 'string' ? { country: q.country } : {};
  switch (plan.tab) {
    case 'funnel':
      return funnel(tx, {
        range: range(q),
        withinDays: q.within_days as 7 | 30 | 90,
        scopes: plan.scopes,
        filter: {
          ...country,
          ...(q.platform ? { platform: q.platform as never } : {}),
          ...(q.signup_path ? { signupPath: q.signup_path as never } : {}),
          ...(q.locale ? { locale: q.locale as never } : {}),
        },
        ...(q.breakdown ? { breakdown: q.breakdown as never } : {}),
      });
    case 'retention':
      return retention(tx, {
        range: range(q),
        cohort: q.cohort as 'week' | 'month',
        basis: q.metric as 'signup' | 'verified',
        periods: q.periods as number,
        scopes: plan.scopes,
        ...country,
      });
    case 'matching_health':
      return matchingHealth(tx, { range: range(q), scopes: plan.scopes, ...country });
    case 'safety':
      return safetyKpis(tx, { range: range(q), scopes: plan.scopes, ...country });
    case 'markets':
      return markets(tx, { range: range(q), scopes: plan.scopes });
    case 'revenue':
      return null; // A23's rows, written as they are (below)
  }
};

/** Writes the file, hashing as it goes. Returns the row count, size and SHA-256. */
export const writeAnalyticsFile = async (database: Database, path: string, plan: AnalyticsPlan) => {
  const hash = createHash('sha256');
  const sink = Bun.file(path).writer();
  let bytes = 0;
  const write = (text: string) => {
    const chunk = Buffer.from(text, 'utf8');
    hash.update(chunk);
    bytes += chunk.byteLength;
    void sink.write(chunk);
  };
  let rowCount: number;
  try {
    if (plan.tab === 'revenue') {
      // A34's Revenue tab embeds A23's daily totals (aggregates only, no member rows).
      const q = ANALYTICS_REPORT_QUERY_SCHEMAS.revenue.parse(plan.query);
      write(csvHead(REVENUE_COLUMNS));
      const rows = await database.db.execute<Record<string, string>>(
        revenueQuery({ from: q.from, to: q.to }, q.include_sandbox),
      );
      for (const row of rows) write(csvRow(REVENUE_COLUMNS, row));
      rowCount = rows.length;
    } else {
      write(csvHead(ANALYTICS_EXPORT_COLUMNS));
      const result = await database.db.transaction((tx) => readTab(tx, plan), {
        accessMode: 'read only',
      });
      const rows = flattenResult(plan.tab, result);
      for (const row of rows) write(csvRow(ANALYTICS_EXPORT_COLUMNS, row));
      rowCount = rows.length;
    }
  } finally {
    await sink.end();
  }
  return { rowCount, bytes, sha256: hash.digest('hex') };
};
