import { DataTable, EmptyState, Select, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { shortId } from '../lib/billing';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { REFUND_STATUSES, refundSearch, type AdminRefund, type RefundSearch } from '../lib/refunds';
import { useValidSearch } from '../lib/route-search';
import { Money, StatusCell } from '../revenue/ledger-cells';
import { initiatedText, refundReasonLabel } from '../revenue/refund-cells';
import { refundListQuery } from '../revenue/refund-queries';
import { RefundTabs } from '../revenue/refund-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A20 `/revenue/refunds` (MOD-10-ADM-02, P-0890; TRX-665), for `billing.read`: the
// refunds `GET /billing/refunds` returns, newest first, at most 100, by status or payment. What
// A20 also lists (member, product and provider columns; reason, provider, initiated-by, date and
// amount filters) the read does not carry, so the page shows what it gives (GAP-MOD10-117).

export const Route = createFileRoute('/revenue/refunds/')({
  validateSearch: refundSearch,
  component: Refunds,
});

function Refunds() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const query = useQuery({ ...refundListQuery(search), placeholderData: keepPreviousData });
  const title = t('admin.nav.revenue_refunds');
  const set = (key: keyof RefundSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    void navigate({ search: refundSearch(next), replace: true });
  };
  const columns: DataTableColumn<AdminRefund>[] = [
    {
      id: 'created',
      header: t('admin.billing.column_created'),
      priority: true,
      cell: (item) => (
        <Link
          to="/revenue/refunds/$refundId"
          params={{ refundId: item.id }}
          className="underline"
          data-testid="refunds.open"
        >
          {formatDayTime(item.created_at)}
        </Link>
      ),
    },
    {
      id: 'ref',
      header: t('admin.billing.refund_ref'),
      cell: (item) => <span className="font-mono">{item.public_ref}</span>,
    },
    {
      id: 'payment',
      header: t('admin.billing.refund_payment'),
      cell: (item) => (
        <Link
          to="/revenue/transactions/$transactionId"
          params={{ transactionId: item.transaction_id }}
          className="font-mono underline"
        >
          {shortId(item.transaction_id)}
        </Link>
      ),
    },
    {
      id: 'amount',
      header: t('admin.billing.column_amount'),
      priority: true,
      cell: (item) => <Money cents={item.amount_usd_cents} />,
    },
    {
      id: 'reason',
      header: t('admin.billing.refund_reason'),
      cell: (item) => refundReasonLabel(item.reason),
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      priority: true,
      cell: (item) => (
        <span data-testid="refunds.status">
          <StatusCell status={item.status} />
        </span>
      ),
    },
    {
      id: 'by',
      header: t('admin.billing.refund_initiated_by'),
      cell: (item) => initiatedText(item),
    },
    {
      id: 'approval',
      header: t('admin.billing.refund_approval'),
      cell: (item) =>
        item.approval_id ? (
          <Link
            to="/access/approvals/$approvalId"
            params={{ approvalId: item.approval_id }}
            className="font-mono underline"
          >
            {shortId(item.approval_id)}
          </Link>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <>
      <PageHeader title={title} crumbs={breadcrumbsFor('/revenue/refunds')} />
      <RefundTabs />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-48"
            data-testid="refunds.status_filter"
            onChange={(event) => set('status', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {REFUND_STATUSES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </label>
        {search.transaction_id ? (
          <p className="text-body-sm" data-testid="refunds.payment_filter">
            {t('admin.billing.refunds_for_payment', { id: shortId(search.transaction_id) })}{' '}
            <button type="button" className="underline" onClick={() => set('transaction_id', '')}>
              {t('admin.billing.refunds_clear_payment')}
            </button>
          </p>
        ) : null}
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.billing.refunds_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.data.items.length === 0 ? (
        <div data-testid="refunds.empty">
          <EmptyState title={t('admin.billing.no_refunds')} />
        </div>
      ) : (
        <div data-testid="refunds.table">
          <DataTable
            caption={title}
            columns={columns}
            rows={query.data.items}
            getRowId={(item) => item.id}
            getRowLabel={(item) => item.public_ref}
            labels={dataTableLabels<AdminRefund>(100)}
          />
        </div>
      )}
    </>
  );
}
