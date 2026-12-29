import { Button, DataTable, EmptyState, Select, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  BILLING_ENVIRONMENTS,
  BILLING_PROVIDERS,
  chargedText,
  isFiltered,
  TRANSACTION_KINDS,
  TRANSACTION_STATUSES,
  transactionSearch,
  type AdminTransaction,
  type TransactionSearch,
} from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { transactionListQuery } from '../revenue/billing-queries';
import {
  Credit,
  EnvironmentBadge,
  MemberCell,
  Money,
  providerLabel,
  StatusCell,
} from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/transactions` (MOD-10-ADM-01, P-0888; TRX-663): every money row, newest
// first, filtered by status, kind, provider and environment (what `GET /billing/transactions`
// reads). Amounts in US dollars with two decimals; a proration credit as "− $1.67 credit"; the
// local charge as reference only; sandbox rows badged. Nothing is summed here. Needs billing.read.

export const Route = createFileRoute('/revenue/transactions/')({
  validateSearch: transactionSearch,
  component: Transactions,
});

const PAGE_SIZE = 50;

function Transactions() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({
    ...transactionListQuery(search, cursor),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const setFilter = (key: keyof TransactionSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    setCursors([]);
    void navigate({ search: transactionSearch(next), replace: true });
  };

  const columns: DataTableColumn<AdminTransaction>[] = [
    {
      id: 'time',
      header: t('admin.billing.column_time'),
      priority: true,
      cell: (item) => formatDayTime(item.occurred_at),
    },
    {
      id: 'member',
      header: t('admin.billing.column_member'),
      cell: (item) => <MemberCell userId={item.user_id} />,
    },
    {
      id: 'product',
      header: t('admin.billing.column_product'),
      cell: (item) => <span className="font-mono">{item.product}</span>,
    },
    {
      id: 'kind',
      header: t('admin.billing.column_kind'),
      cell: (item) => <span className="font-mono">{item.kind}</span>,
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      cell: (item) => <StatusCell status={item.status} />,
    },
    {
      id: 'amount',
      header: t('admin.billing.column_amount'),
      cell: (item) => (
        <span className="inline-flex flex-col items-end">
          <Money cents={item.amount_usd_cents} testId="billing.amount" />
          {item.proration_credit_usd_cents > 0 ? (
            <Credit cents={item.proration_credit_usd_cents} />
          ) : null}
        </span>
      ),
    },
    {
      id: 'charged',
      header: t('admin.billing.column_charged'),
      cell: (item) => (
        <span className="text-fg-2" data-testid="billing.charged">
          {chargedText(item.charged_amount_minor, item.charged_currency) ?? '—'}
        </span>
      ),
    },
    {
      id: 'provider',
      header: t('admin.billing.column_provider'),
      cell: (item) => (
        <span>
          {providerLabel(item.provider)}
          <EnvironmentBadge environment={item.environment} />
        </span>
      ),
    },
    {
      id: 'method',
      header: t('admin.billing.column_method'),
      cell: (item) => <span className="font-mono">{item.payment_method}</span>,
    },
    {
      id: 'failure',
      header: t('admin.billing.column_failure'),
      cell: (item) => <span className="font-mono">{item.failure_code ?? '—'}</span>,
    },
  ];

  const filter = (
    key: keyof TransactionSearch,
    label: MessageKey,
    values: readonly string[],
    text: (value: string) => string = (value) => value,
  ) => (
    <label className="inline-flex items-center gap-2 text-body-sm font-bold">
      {t(label)}
      <Select
        value={(search[key] as string | undefined) ?? ''}
        frameClassName="w-44"
        data-testid={`billing.${key}_filter`}
        onChange={(event) => setFilter(key, event.target.value)}
      >
        <option value="">{t('admin.cases.any')}</option>
        {values.map((value) => (
          <option key={value} value={value}>
            {text(value)}
          </option>
        ))}
      </Select>
    </label>
  );

  return (
    <>
      <PageHeader
        title={t('admin.billing.transactions')}
        description={t('admin.billing.transactions_description')}
        crumbs={breadcrumbsFor('/revenue/transactions')}
      />
      <LedgerTabs />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        {filter('status', 'admin.billing.column_status', TRANSACTION_STATUSES)}
        {filter('kind', 'admin.billing.column_kind', TRANSACTION_KINDS)}
        {filter('provider', 'admin.billing.column_provider', BILLING_PROVIDERS, providerLabel)}
        {filter('environment', 'admin.billing.environment', BILLING_ENVIRONMENTS, (value) =>
          t(`admin.billing.environment_${value}` as MessageKey),
        )}
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.sort')}
          <Select
            value={search.oldest ? 'oldest' : ''}
            frameClassName="w-40"
            data-testid="billing.sort"
            onChange={(event) => setFilter('oldest', event.target.value === 'oldest' ? 'true' : '')}
          >
            <option value="">{t('admin.billing.sort_newest')}</option>
            <option value="oldest">{t('admin.billing.sort_oldest')}</option>
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.billing.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="billing.empty">
          <EmptyState
            title={t(
              isFiltered(search)
                ? 'admin.billing.empty_filtered'
                : 'admin.billing.empty_transactions',
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.billing.transactions')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.provider_transaction_id}
          rowActions={(item) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/revenue/transactions/$transactionId"
                params={{ transactionId: item.id }}
                data-testid="billing.open"
              >
                {t('admin.billing.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AdminTransaction>(PAGE_SIZE)}
          data-testid="billing.transactions_table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () =>
                    page.next_cursor && setCursors((list) => [...list, page.next_cursor!]),
                },
              }
            : {})}
        />
      )}
    </>
  );
}
