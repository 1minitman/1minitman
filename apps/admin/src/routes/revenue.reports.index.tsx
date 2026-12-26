import {
  Button,
  Chart,
  cn,
  DataTable,
  Notice,
  Select,
  StatTile,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import type { AdminPayoutSchema } from '@1minitman/contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDay as formatInstantDay, formatDayTime } from '../auth/format';
import { BILLING_PROVIDERS, usd } from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import { chartLabels, dataTableLabels } from '../lib/labels';
import {
  breakdown,
  change,
  countriesOf,
  filterRows,
  INTERVALS,
  planOf,
  PLANS,
  previousRange,
  REPORT_TABS,
  reportSearch,
  searchParams,
  series,
  totals,
  type ReportSearch,
  type ReportTab,
  type RevenueRow,
  type Totals,
} from '../lib/revenue-report';
import { useValidSearch } from '../lib/route-search';
import { providerLabel } from '../revenue/ledger-cells';
import { payoutsQuery, revenueQuery } from '../revenue/report-queries';
import type { z } from 'zod';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A23 `/revenue/reports` (MOD-10-ADM-04, P-0889; TRX-664; coordinator rulings of
// 24 Dec 2026), for `analytics.read`: gross, refunds and chargebacks, net before fees and paid
// count over a range, each against the same length just before and linked to A19's
// transactions; by plan, provider and country; Black Badge fees; refunds; and the imported
// payouts (`billing.read`). Every chart can show as a table and says what it shows in a
// sentence. Filters live in the URL; sandbox rows are left out unless asked for. What the API
// cannot answer yet (MRR and its movements, churn, ARPPU, LTV, cohorts, the disputes summary:
// GAP-MOD10-114) has no tab.

export const Route = createFileRoute('/revenue/reports/')({
  // The URL keeps only what differs from the defaults; the page expands it (`reportSearch`).
  validateSearch: (raw: Record<string, unknown>) => searchParams(reportSearch(raw, new Date())),
  component: RevenueReports,
});

const TAB_LABEL: Record<ReportTab, MessageKey> = {
  summary: 'admin.billing.report_tab_summary',
  plans: 'admin.billing.report_tab_plans',
  black_badge: 'admin.billing.report_tab_black_badge',
  refunds: 'admin.billing.report_tab_refunds',
  payouts: 'admin.billing.report_tab_payouts',
};
/** A calendar day ("2026-12-01") as "1 Dec 2026", the same in every time zone. */
const formatDay = (day: string) => formatInstantDay(`${day}T12:00:00Z`);

const planLabel = (plan: string) =>
  (PLANS as readonly string[]).includes(plan)
    ? t(`admin.billing.plan_${plan}` as MessageKey)
    : plan;

function RevenueReports() {
  const navigate = Route.useNavigate();
  const search = reportSearch(useValidSearch(Route), new Date());
  const { holds } = useHolds();
  const canPayouts = holds('billing.read');
  const canExport = holds('analytics.export') || holds('billing.export');
  const tabs = REPORT_TABS.filter((tab) => tab !== 'payouts' || canPayouts);
  const tab = tabs.includes(search.tab) ? search.tab : 'summary';
  const query = useQuery({
    ...revenueQuery(search.from, search.to, search.sandbox),
    placeholderData: keepPreviousData,
  });
  const before = previousRange(search.from, search.to);
  const previous = useQuery({
    ...revenueQuery(before.from, before.to, search.sandbox),
    enabled: tab === 'summary',
  });
  const set = (change: Partial<ReportSearch>) =>
    void navigate({
      search: searchParams({ ...search, ...change }) as never,
      replace: true,
    });
  const title = t('admin.nav.revenue_reports');
  const crumbs = breadcrumbsFor('/revenue/reports');

  return (
    <>
      <PageHeader
        title={title}
        crumbs={crumbs}
        actions={
          canExport ? (
            <Link
              to="/revenue/reports/exports"
              className="inline-flex min-h-11 items-center font-semibold underline"
              data-testid="reports.exports_link"
            >
              {t('admin.billing.report_exports')}
            </Link>
          ) : undefined
        }
      />
      <Filters search={search} rows={query.data?.rows ?? []} set={set} />
      {search.sandbox ? (
        <div className="mb-4" data-testid="reports.sandbox_notice">
          <Notice live tone="warning" title={t('admin.billing.report_sandbox_on')} />
        </div>
      ) : null}
      <nav
        aria-label={t('admin.billing.report_tabs_label')}
        className="mb-6 border-b border-border"
        data-testid="reports.tabs"
      >
        <ul className="-mb-px flex flex-wrap gap-1">
          {tabs.map((item) => (
            <li key={item}>
              <Link
                to="/revenue/reports"
                search={searchParams({ ...search, tab: item }) as never}
                aria-current={item === tab ? 'page' : undefined}
                className={cn(
                  'inline-flex min-h-11 items-center border-b-2 px-3 text-body-sm font-semibold',
                  item === tab
                    ? 'border-fg font-extrabold text-fg'
                    : 'border-transparent text-fg-2 hover:text-fg',
                )}
              >
                {t(TAB_LABEL[item])}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {tab === 'payouts' ? (
        <Payouts />
      ) : query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.billing.report_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <Report
          tab={tab}
          search={search}
          rows={filterRows(query.data.rows, search)}
          previous={previous.data ? filterRows(previous.data.rows, search) : undefined}
          readAt={query.dataUpdatedAt}
        />
      )}
    </>
  );
}

function Filters({
  search,
  rows,
  set,
}: {
  search: ReportSearch;
  rows: readonly RevenueRow[];
  set: (change: Partial<ReportSearch>) => void;
}) {
  const today = new Date().toISOString().slice(0, 10);
  const countries = countriesOf(rows);
  if (search.country && !countries.includes(search.country)) countries.push(search.country);
  return (
    <div className="mb-4 flex flex-wrap items-end gap-4" data-testid="reports.filters">
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.billing.report_from')}
        <TextInput
          type="date"
          value={search.from}
          max={search.to}
          onChange={(event) => event.target.value && set({ from: event.target.value })}
          data-testid="reports.from"
        />
      </label>
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.billing.report_to')}
        <TextInput
          type="date"
          value={search.to}
          min={search.from}
          max={today}
          onChange={(event) => event.target.value && set({ to: event.target.value })}
          data-testid="reports.to"
        />
      </label>
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.billing.report_interval')}
        <Select
          value={search.interval}
          frameClassName="w-32"
          data-testid="reports.interval"
          onChange={(event) => set({ interval: event.target.value as ReportSearch['interval'] })}
        >
          {INTERVALS.map((value) => (
            <option key={value} value={value}>
              {t(`admin.billing.report_interval_${value}` as MessageKey)}
            </option>
          ))}
        </Select>
      </label>
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.billing.column_provider')}
        <Select
          value={search.provider ?? ''}
          frameClassName="w-44"
          data-testid="reports.provider"
          onChange={(event) =>
            set({ provider: (event.target.value || undefined) as ReportSearch['provider'] })
          }
        >
          <option value="">{t('admin.cases.any')}</option>
          {BILLING_PROVIDERS.map((value) => (
            <option key={value} value={value}>
              {providerLabel(value)}
            </option>
          ))}
        </Select>
      </label>
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.billing.column_plan')}
        <Select
          value={search.plan ?? ''}
          frameClassName="w-40"
          data-testid="reports.plan"
          onChange={(event) =>
            set({ plan: (event.target.value || undefined) as ReportSearch['plan'] })
          }
        >
          <option value="">{t('admin.cases.any')}</option>
          {PLANS.map((value) => (
            <option key={value} value={value}>
              {planLabel(value)}
            </option>
          ))}
        </Select>
      </label>
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.billing.report_country')}
        <Select
          value={search.country ?? ''}
          frameClassName="w-32"
          data-testid="reports.country"
          onChange={(event) => set({ country: event.target.value || undefined })}
        >
          <option value="">{t('admin.cases.any')}</option>
          {countries.map((value) => (
            <option key={value} value={value}>
              {value === 'ZZ' ? t('admin.billing.report_country_unknown') : value}
            </option>
          ))}
        </Select>
      </label>
      <label className="inline-flex min-h-11 items-center gap-2 text-body-sm font-bold">
        <input
          type="checkbox"
          checked={search.sandbox}
          onChange={(event) => set({ sandbox: event.target.checked })}
          data-testid="reports.sandbox"
          className="size-5"
        />
        {t('admin.billing.report_include_sandbox')}
      </label>
      <Button
        variant="ghost"
        size="compact"
        onClick={() =>
          set({
            ...reportSearch({}, new Date()),
            tab: search.tab,
          })
        }
        data-testid="reports.reset"
      >
        {t('admin.billing.report_reset')}
      </Button>
    </div>
  );
}

/** "+12% vs the previous 30 days", or nothing when there was nothing before. */
const comparison = (now: number, before: number | undefined, days: number) => {
  if (before === undefined) return undefined;
  const percent = change(now, before);
  if (percent === null) return undefined;
  return {
    direction: percent > 0 ? ('up' as const) : percent < 0 ? ('down' as const) : ('flat' as const),
    value: `${percent > 0 ? '+' : percent < 0 ? '−' : ''}${Math.abs(percent)}%`,
    period: t('admin.billing.report_vs_previous', { days }),
  };
};

function Tile({
  label,
  value,
  testId,
  compare,
  readAt,
  link,
}: {
  label: string;
  value: string;
  testId: string;
  compare: ReturnType<typeof comparison>;
  readAt: number;
  link: { search: Record<string, string> };
}) {
  return (
    <div data-testid={testId}>
      <StatTile
        label={label}
        value={value}
        {...(compare ? { comparison: compare } : {})}
        asOf={t('admin.billing.report_read_at', {
          at: formatDayTime(new Date(readAt).toISOString()),
        })}
        linkLabel={t('admin.billing.report_view_records')}
        renderLink={({ className, children }) => (
          <Link to="/revenue/transactions" search={link.search as never} className={className}>
            {children}
          </Link>
        )}
      />
    </div>
  );
}

const days = (search: ReportSearch) =>
  Math.round((Date.parse(search.to) - Date.parse(search.from)) / 86_400_000) + 1;

/** What a time series shows, in a sentence (A23: every chart has a text summary). */
const seriesSummary = (
  name: string,
  data: { categories: string[]; values: number[] },
  search: ReportSearch,
) => {
  const total = data.values.reduce((sum, value) => sum + value, 0);
  let top = 0;
  data.values.forEach((value, i) => {
    if (value > (data.values[top] ?? 0)) top = i;
  });
  return total === 0
    ? t('admin.billing.report_summary_none', {
        name,
        from: formatDay(search.from),
        to: formatDay(search.to),
      })
    : t('admin.billing.report_summary_series', {
        name,
        total: usd(total),
        from: formatDay(search.from),
        to: formatDay(search.to),
        top: formatDay(data.categories[top] ?? search.from),
        topValue: usd(data.values[top] ?? 0),
      });
};

function SeriesChart({
  name,
  rows,
  search,
  value,
  testId,
}: {
  name: string;
  rows: readonly RevenueRow[];
  search: ReportSearch;
  value: (row: RevenueRow) => number;
  testId: string;
}) {
  const data = series(rows, search, value);
  return (
    <figure className="mb-6" data-testid={testId}>
      <Chart
        kind={search.interval === 'day' ? 'line' : 'bar'}
        title={name}
        categories={data.categories.map((day) => formatDay(day))}
        series={[{ name, values: data.values }]}
        formatValue={usd}
        labels={chartLabels(t(`admin.billing.report_interval_${search.interval}` as MessageKey))}
      />
      <figcaption className="mt-2 text-body-sm text-fg-2" data-testid={`${testId}-summary`}>
        {seriesSummary(name, data, search)}
      </figcaption>
    </figure>
  );
}

function BreakdownChart({
  name,
  category,
  groups,
  testId,
}: {
  name: string;
  category: string;
  groups: (Totals & { name: string; label: string })[];
  testId: string;
}) {
  const top = groups[0];
  return (
    <figure className="mb-6" data-testid={testId}>
      <Chart
        kind="bar"
        title={name}
        categories={groups.map((group) => group.label)}
        series={[
          { name: t('admin.billing.report_gross'), values: groups.map((group) => group.gross) },
          { name: t('admin.billing.report_net'), values: groups.map((group) => group.net) },
        ]}
        formatValue={usd}
        labels={chartLabels(category)}
      />
      <figcaption className="mt-2 text-body-sm text-fg-2" data-testid={`${testId}-summary`}>
        {top
          ? t('admin.billing.report_summary_breakdown', {
              name,
              top: top.label,
              gross: usd(top.gross),
              count: groups.length,
            })
          : t('admin.billing.report_summary_empty', { name })}
      </figcaption>
    </figure>
  );
}

function Report({
  tab,
  search,
  rows,
  previous,
  readAt,
}: {
  tab: ReportTab;
  search: ReportSearch;
  rows: RevenueRow[];
  previous: RevenueRow[] | undefined;
  readAt: number;
}) {
  const now = totals(rows);
  const was = previous ? totals(previous) : undefined;
  const n = days(search);
  // A19's transactions behind a tile: the same provider, and production unless sandbox is in.
  const provider: Record<string, string> = search.provider ? { provider: search.provider } : {};
  const sandbox: Record<string, string> = search.sandbox ? {} : { environment: 'production' };
  const badge = rows.filter((row) => planOf(row.product) === 'black_badge');
  const badgeWas = previous?.filter((row) => planOf(row.product) === 'black_badge');
  const byPlan = breakdown(rows, (row) => planOf(row.product)).map((group) => ({
    ...group,
    label: planLabel(group.name),
  }));
  const byProvider = breakdown(rows, (row) => row.provider).map((group) => ({
    ...group,
    label: providerLabel(group.name),
  }));
  const byCountry = breakdown(rows, (row) => row.country).map((group) => ({
    ...group,
    label: group.name === 'ZZ' ? t('admin.billing.report_country_unknown') : group.name,
  }));

  if (tab === 'summary') {
    return (
      <>
        <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="reports.tiles">
          <Tile
            label={t('admin.billing.report_gross')}
            value={usd(now.gross)}
            testId="reports.tile_gross"
            compare={comparison(now.gross, was?.gross, n)}
            readAt={readAt}
            link={{ search: { status: 'succeeded', ...provider, ...sandbox } }}
          />
          <Tile
            label={t('admin.billing.report_refunds')}
            value={usd(now.refunds)}
            testId="reports.tile_refunds"
            compare={comparison(now.refunds, was?.refunds, n)}
            readAt={readAt}
            link={{ search: { kind: 'refund', ...provider, ...sandbox } }}
          />
          <Tile
            label={t('admin.billing.report_net')}
            value={usd(now.net)}
            testId="reports.tile_net"
            compare={comparison(now.net, was?.net, n)}
            readAt={readAt}
            link={{ search: { status: 'succeeded', ...provider, ...sandbox } }}
          />
          <Tile
            label={t('admin.billing.report_paid')}
            value={now.paid.toLocaleString('en-US')}
            testId="reports.tile_paid"
            compare={comparison(now.paid, was?.paid, n)}
            readAt={readAt}
            link={{ search: { status: 'succeeded', ...provider, ...sandbox } }}
          />
          <Tile
            label={t('admin.billing.report_black_badge')}
            value={usd(totals(badge).gross)}
            testId="reports.tile_black_badge"
            compare={comparison(
              totals(badge).gross,
              badgeWas ? totals(badgeWas).gross : undefined,
              n,
            )}
            readAt={readAt}
            link={{ search: { status: 'succeeded', ...provider, ...sandbox } }}
          />
        </div>
        <p className="mb-6 text-body-sm text-fg-2" data-testid="reports.net_note">
          {t('admin.billing.report_net_note')}
        </p>
        <SeriesChart
          name={t('admin.billing.report_gross')}
          rows={rows}
          search={search}
          value={(row) => row.gross_usd_cents}
          testId="reports.gross_chart"
        />
        <BreakdownChart
          name={t('admin.billing.report_by_provider')}
          category={t('admin.billing.column_provider')}
          groups={byProvider}
          testId="reports.provider_chart"
        />
        <BreakdownChart
          name={t('admin.billing.report_by_country')}
          category={t('admin.billing.report_country')}
          groups={byCountry}
          testId="reports.country_chart"
        />
      </>
    );
  }
  if (tab === 'plans') {
    return (
      <BreakdownChart
        name={t('admin.billing.report_by_plan')}
        category={t('admin.billing.column_plan')}
        groups={byPlan}
        testId="reports.plan_chart"
      />
    );
  }
  if (tab === 'black_badge') {
    const sum = totals(badge);
    return (
      <>
        <p className="mb-4 text-body" data-testid="reports.black_badge_total">
          {t('admin.billing.report_black_badge_total', {
            count: sum.paid,
            gross: usd(sum.gross),
            refunds: usd(sum.refunds),
          })}
        </p>
        <SeriesChart
          name={t('admin.billing.report_black_badge')}
          rows={badge}
          search={search}
          value={(row) => row.gross_usd_cents}
          testId="reports.black_badge_chart"
        />
      </>
    );
  }
  return (
    <>
      <SeriesChart
        name={t('admin.billing.report_refunds')}
        rows={rows}
        search={search}
        value={(row) => row.refunds_usd_cents}
        testId="reports.refunds_chart"
      />
      <figure className="mb-6" data-testid="reports.refunds_by_provider">
        <Chart
          kind="bar"
          title={t('admin.billing.report_refunds_by_provider')}
          categories={byProvider.map((group) => group.label)}
          series={[
            {
              name: t('admin.billing.report_refunds'),
              values: byProvider.map((group) => group.refunds),
            },
          ]}
          formatValue={usd}
          labels={chartLabels(t('admin.billing.column_provider'))}
        />
      </figure>
    </>
  );
}

type Payout = z.infer<typeof AdminPayoutSchema>;

function Payouts() {
  const query = useQuery(payoutsQuery());
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.billing.report_load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (query.data.items.length === 0) {
    return (
      <div data-testid="reports.payouts_not_connected">
        <Notice tone="info" title={t('admin.billing.report_payouts_not_connected')}>
          {t('admin.billing.report_payouts_not_connected_body')}
        </Notice>
      </div>
    );
  }
  const columns: DataTableColumn<Payout>[] = [
    {
      id: 'provider',
      header: t('admin.billing.column_provider'),
      priority: true,
      cell: (item) => providerLabel(item.provider),
    },
    {
      id: 'period',
      header: t('admin.billing.report_payout_period'),
      cell: (item) => `${formatDay(item.period_from)} – ${formatDay(item.period_to)}`,
    },
    {
      id: 'amount',
      header: t('admin.billing.report_payout_amount'),
      priority: true,
      cell: (item) => usd(item.amount_usd_cents),
    },
    {
      id: 'fees',
      header: t('admin.billing.report_payout_fees'),
      cell: (item) => (item.fees_usd_cents === null ? '—' : usd(item.fees_usd_cents)),
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      cell: (item) => <span className="font-mono">{item.status}</span>,
    },
    {
      id: 'arrival',
      header: t('admin.billing.report_payout_arrival'),
      cell: (item) => (item.arrival_date ? formatDay(item.arrival_date) : '—'),
    },
  ];
  return (
    <div data-testid="reports.payouts">
      <DataTable
        caption={t('admin.billing.report_tab_payouts')}
        columns={columns}
        rows={query.data.items}
        getRowId={(item) => item.id}
        getRowLabel={(item) => item.provider_payout_id}
        labels={dataTableLabels<Payout>(50)}
      />
    </div>
  );
}
