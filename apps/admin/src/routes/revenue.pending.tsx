import { Button, DataTable, EmptyState, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { pendingActions, type AdminPendingFulfilment, type PendingAction } from '../lib/pending';
import { pendingFulfilmentQuery } from '../revenue/billing-queries';
import { EnvironmentBadge, MemberCell, Money, providerLabel } from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/pending` (P-1311, TRX-1085; the API is P-1301's, TRX-1075): every paid
// row still waiting for its plan or badge, oldest first, with why it waits (`cause`) and what
// settles it (`next_step`). A `renewal_unmatched` row may be the member's real renewal, so
// Investigate (the transaction's detail) comes first and its refund asks for a confirmation on the
// refund form; every other row is settled by a refund (A20, `billing.refund`). Needs billing.read.

export const Route = createFileRoute('/revenue/pending')({ component: Pending });

const PAGE_SIZE = 50;

function Pending() {
  const { holds } = useHolds();
  const canRefund = holds('billing.refund');
  const [cursors, setCursors] = useCursorStack('pending');
  const cursor = cursors.at(-1);
  const query = useQuery({ ...pendingFulfilmentQuery(cursor), placeholderData: keepPreviousData });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const columns: DataTableColumn<AdminPendingFulfilment>[] = [
    {
      id: 'waiting',
      header: t('admin.billing.pending_column_waiting'),
      priority: true,
      cell: (row) =>
        row.transaction.fulfilment_pending_at
          ? formatDayTime(row.transaction.fulfilment_pending_at)
          : '—',
    },
    {
      id: 'member',
      header: t('admin.billing.column_member'),
      cell: (row) => <MemberCell userId={row.transaction.user_id} />,
    },
    {
      id: 'product',
      header: t('admin.billing.column_product'),
      cell: (row) => <span className="font-mono">{row.transaction.product}</span>,
    },
    {
      id: 'amount',
      header: t('admin.billing.column_amount'),
      cell: (row) => <Money cents={row.transaction.amount_usd_cents} testId="billing.amount" />,
    },
    {
      id: 'provider',
      header: t('admin.billing.column_provider'),
      cell: (row) => (
        <span>
          {providerLabel(row.transaction.provider)}
          <EnvironmentBadge environment={row.transaction.environment} />
        </span>
      ),
    },
    {
      id: 'cause',
      header: t('admin.billing.pending_column_cause'),
      cell: (row) => (
        <span data-testid="billing.pending_cause">
          {t(`admin.billing.pending_cause_${row.cause}` as MessageKey)}
        </span>
      ),
    },
    {
      id: 'next',
      header: t('admin.billing.pending_column_next'),
      cell: (row) => (
        <span data-testid="billing.pending_next">
          {t(`admin.billing.pending_next_${row.next_step}` as MessageKey)}
        </span>
      ),
    },
  ];

  const action = (row: AdminPendingFulfilment, kind: PendingAction, primary: boolean) => {
    const variant = primary ? 'secondary' : 'ghost';
    return kind === 'investigate' ? (
      <Button key={kind} asChild variant={variant} size="compact">
        <Link
          to="/revenue/transactions/$transactionId"
          params={{ transactionId: row.transaction.id }}
          data-testid="billing.pending_investigate"
        >
          {t('admin.billing.pending_investigate')}
        </Link>
      </Button>
    ) : (
      <Button key={kind} asChild variant={variant} size="compact">
        <Link
          to="/revenue/refunds/new"
          search={{ transaction_id: row.transaction.id }}
          data-testid="billing.pending_refund"
        >
          {t('admin.billing.pending_refund')}
        </Link>
      </Button>
    );
  };

  return (
    <>
      <PageHeader
        title={t('admin.billing.pending')}
        description={t('admin.billing.pending_description')}
        crumbs={breadcrumbsFor('/revenue/pending')}
      />
      <LedgerTabs />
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
          <EmptyState title={t('admin.billing.pending_empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.billing.pending')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.transaction.id}
          getRowLabel={(row) => row.transaction.provider_transaction_id}
          rowActions={(row) => (
            <span className="inline-flex gap-1" data-testid="billing.pending_actions">
              {pendingActions(row, canRefund).map((kind, index) => action(row, kind, index === 0))}
            </span>
          )}
          labels={dataTableLabels<AdminPendingFulfilment>(PAGE_SIZE)}
          data-testid="billing.pending_table"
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
