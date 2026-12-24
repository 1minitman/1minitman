import { DataTable, EmptyState, Select, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  DISPUTE_STATUSES,
  disputeSearch,
  type AdminDispute,
  type DisputeSearch,
} from '../lib/refunds';
import { useValidSearch } from '../lib/route-search';
import { DueCell } from '../revenue/dispute-due';
import { MemberCell, Money, StatusCell } from '../revenue/ledger-cells';
import { disputeListQuery } from '../revenue/refund-queries';
import { RefundTabs } from '../revenue/refund-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A20 `/revenue/disputes` (MOD-10-ADM-02, P-0890; TRX-665), for `billing.read`:
// Flutterwave's chargebacks (the stores handle their own), copied every hour, soonest due first,
// by status. The evidence deadline counts down in words; past it the row says overdue.

export const Route = createFileRoute('/revenue/disputes/')({
  validateSearch: disputeSearch,
  component: Disputes,
});

function Disputes() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const query = useQuery({ ...disputeListQuery(search), placeholderData: keepPreviousData });
  const title = t('admin.billing.disputes');
  const set = (key: keyof DisputeSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    void navigate({ search: disputeSearch(next), replace: true });
  };
  const columns: DataTableColumn<AdminDispute>[] = [
    {
      id: 'opened',
      header: t('admin.billing.dispute_opened'),
      priority: true,
      cell: (item) => (
        <Link
          to="/revenue/disputes/$disputeId"
          params={{ disputeId: item.id }}
          className="underline"
          data-testid="disputes.open"
        >
          {formatDayTime(item.created_at)}
        </Link>
      ),
    },
    {
      id: 'member',
      header: t('admin.billing.column_member'),
      cell: (item) => <MemberCell userId={item.user_id} />,
    },
    {
      id: 'amount',
      header: t('admin.billing.column_amount'),
      priority: true,
      cell: (item) => <Money cents={item.amount_usd_cents} />,
    },
    {
      id: 'reason',
      header: t('admin.billing.dispute_reason'),
      cell: (item) => <span className="font-mono">{item.reason}</span>,
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      priority: true,
      cell: (item) => (
        <span data-testid="disputes.status">
          <StatusCell status={item.status} />
        </span>
      ),
    },
    {
      id: 'due',
      header: t('admin.billing.dispute_evidence_due'),
      cell: (item) => <DueCell item={item} />,
    },
    {
      id: 'submitted',
      header: t('admin.billing.dispute_submitted'),
      cell: (item) =>
        item.evidence_submitted_at ? formatDayTime(item.evidence_submitted_at) : '—',
    },
  ];

  return (
    <>
      <PageHeader title={title} crumbs={breadcrumbsFor('/revenue/refunds')} />
      <RefundTabs />
      <p className="mb-4 text-body-sm text-fg-2">{t('admin.billing.disputes_intro')}</p>
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-48"
            data-testid="disputes.status_filter"
            onChange={(event) => set('status', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {DISPUTE_STATUSES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.billing.disputes_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.data.items.length === 0 ? (
        <div data-testid="disputes.empty">
          <EmptyState title={t('admin.billing.no_disputes')} />
        </div>
      ) : (
        <div data-testid="disputes.table">
          <DataTable
            caption={title}
            columns={columns}
            rows={query.data.items}
            getRowId={(item) => item.id}
            getRowLabel={(item) => item.provider_dispute_id}
            labels={dataTableLabels<AdminDispute>(100)}
          />
        </div>
      )}
    </>
  );
}
