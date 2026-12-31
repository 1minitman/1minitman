import { Button, DataTable, EmptyState, Select, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  BILLING_ENVIRONMENTS,
  BILLING_PROVIDERS,
  isFiltered,
  SUBSCRIPTION_STATUSES,
  subscriptionSearch,
  REVIEW_FLAG_FILTERS,
  TRIAL_FLAG_FILTERS,
  type AdminSubscription,
  type SubscriptionSearch,
} from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { subscriptionListQuery } from '../revenue/billing-queries';
import {
  EnvironmentBadge,
  MemberCell,
  providerLabel,
  StatusCell,
  ReviewFlagBadge,
  TrialFlagBadge,
} from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/subscriptions` (MOD-10-ADM-01, P-0888; TRX-663): every subscription,
// newest first, across App Store, Google Play and Flutterwave; filtered by status, provider and
// environment (what `GET /billing/subscriptions` reads); a sandbox row badged. Each opens its
// detail. Needs billing.read.

export const Route = createFileRoute('/revenue/subscriptions/')({
  validateSearch: subscriptionSearch,
  component: Subscriptions,
});

const PAGE_SIZE = 50;

function Subscriptions() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({
    ...subscriptionListQuery(search, cursor),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const setFilter = (key: keyof SubscriptionSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    setCursors([]);
    void navigate({ search: subscriptionSearch(next), replace: true });
  };

  const columns: DataTableColumn<AdminSubscription>[] = [
    {
      id: 'member',
      header: t('admin.billing.column_member'),
      priority: true,
      cell: (item) => <MemberCell userId={item.user_id} />,
    },
    {
      id: 'plan',
      header: t('admin.billing.column_plan'),
      cell: (item) => (
        <span data-testid="billing.plan">{t(`admin.billing.plan_${item.plan}` as MessageKey)}</span>
      ),
    },
    {
      id: 'provider',
      header: t('admin.billing.column_provider'),
      cell: (item) => (
        <span data-testid="billing.provider">
          {providerLabel(item.provider)}
          <EnvironmentBadge environment={item.environment} />
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      cell: (item) => <StatusCell status={item.status} />,
    },
    {
      id: 'trial_flag',
      header: t('admin.billing.column_trial_flag'),
      cell: (item) => (item.trial_flag ? <TrialFlagBadge flag={item.trial_flag} /> : '—'),
    },
    {
      id: 'review_flag',
      header: t('admin.billing.column_review_flag'),
      cell: (item) => (item.review_flag ? <ReviewFlagBadge flag={item.review_flag} /> : '—'),
    },
    {
      id: 'period_end',
      header: t('admin.billing.column_period_end'),
      cell: (item) => formatDayTime(item.current_period_end),
    },
    {
      id: 'ending',
      header: t('admin.billing.column_cancel_at_end'),
      cell: (item) => (
        <span data-testid="billing.ending">
          {t(item.cancel_at_period_end ? 'admin.billing.yes' : 'admin.billing.no')}
        </span>
      ),
    },
    {
      id: 'grace',
      header: t('admin.billing.column_grace_ends'),
      cell: (item) => (item.grace_ends_at ? formatDayTime(item.grace_ends_at) : '—'),
    },
    {
      id: 'scheduled',
      header: t('admin.billing.column_scheduled'),
      cell: (item) =>
        item.scheduled_plan && item.scheduled_change_at
          ? t('admin.billing.scheduled_change', {
              plan: t(`admin.billing.plan_${item.scheduled_plan}` as MessageKey),
              at: formatDayTime(item.scheduled_change_at),
            })
          : '—',
    },
    {
      id: 'started',
      header: t('admin.billing.column_started'),
      cell: (item) => formatDayTime(item.created_at),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.billing.subscriptions')}
        description={t('admin.billing.subscriptions_description')}
        crumbs={breadcrumbsFor('/revenue/subscriptions')}
      />
      <LedgerTabs />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-40"
            data-testid="billing.status_filter"
            onChange={(event) => setFilter('status', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {SUBSCRIPTION_STATUSES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_provider')}
          <Select
            value={search.provider ?? ''}
            frameClassName="w-44"
            data-testid="billing.provider_filter"
            onChange={(event) => setFilter('provider', event.target.value)}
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
          {t('admin.billing.environment')}
          <Select
            value={search.environment ?? ''}
            frameClassName="w-40"
            data-testid="billing.environment_filter"
            onChange={(event) => setFilter('environment', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {BILLING_ENVIRONMENTS.map((value) => (
              <option key={value} value={value}>
                {t(`admin.billing.environment_${value}` as MessageKey)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_trial_flag')}
          <Select
            value={search.trial_flag ?? ''}
            frameClassName="w-56"
            data-testid="billing.trial_flag_filter"
            onChange={(event) => setFilter('trial_flag', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {TRIAL_FLAG_FILTERS.map((value) => (
              <option key={value} value={value}>
                {t(`admin.billing.trial_flag_${value}` as MessageKey)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_review_flag')}
          <Select
            value={search.review_flag ?? ''}
            frameClassName="w-56"
            data-testid="billing.review_flag_filter"
            onChange={(event) => setFilter('review_flag', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {REVIEW_FLAG_FILTERS.map((value) => (
              <option key={value} value={value}>
                {t(`admin.billing.review_flag_${value}` as MessageKey)}
              </option>
            ))}
          </Select>
        </label>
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
                : 'admin.billing.empty_subscriptions',
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.billing.subscriptions')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.id}
          rowActions={(item) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/revenue/subscriptions/$subscriptionId"
                params={{ subscriptionId: item.id }}
                data-testid="billing.open"
              >
                {t('admin.billing.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AdminSubscription>(PAGE_SIZE)}
          data-testid="billing.subscriptions_table"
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
