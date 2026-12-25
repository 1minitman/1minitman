import { Button, DataTable, EmptyState, Notice, type DataTableColumn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { canExplain, type ReconciliationItem } from '../lib/billing-ops';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { problemOf } from '../lib/problem';
import { providerLabel, StatusCell } from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { OpsDialog } from '../revenue/ops-dialog';
import { reconciliationRunQuery, useOpsActions } from '../revenue/ops-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/reconciliation/:id` (MOD-10-ADM-01, P-0911; TRX-686): one run's
// differences, each with its kind, the provider's id, our transaction (a link) and its status.
// "Mark explained" (billing.reconcile) records a note and the admin's reason on an open one.

export const Route = createFileRoute('/revenue/reconciliation/$runId')({ component: RunPage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function RunPage() {
  const { runId } = Route.useParams();
  const valid = UUID.test(runId);
  const query = useQuery({ ...reconciliationRunQuery(runId), enabled: valid });
  const { holds } = useHolds();
  const canMark = holds('billing.reconcile');
  const [pending, setPending] = useState<ReconciliationItem | null>(null);
  const { run, busy } = useOpsActions();
  const crumbs = breadcrumbsFor('/revenue/reconciliation');
  const title = t('admin.billing.reconciliation_run');

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs} />
        <div data-testid="billing.not_found">
          <Notice tone="error" title={t('admin.billing.not_found')} />
        </div>
      </>
    );
  }
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs} />
        <LoadFailed
          title={t('admin.billing.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  const { run: details, items } = query.data;

  const columns: DataTableColumn<ReconciliationItem>[] = [
    {
      id: 'kind',
      header: t('admin.billing.column_kind'),
      priority: true,
      cell: (item) => <span className="font-mono">{item.kind}</span>,
    },
    {
      id: 'provider_id',
      header: t('admin.billing.provider_reference'),
      cell: (item) => <span className="font-mono">{item.provider_transaction_id}</span>,
    },
    {
      id: 'ours',
      header: t('admin.billing.column_payment'),
      cell: (item) =>
        item.transaction_id ? (
          <Link
            to="/revenue/transactions/$transactionId"
            params={{ transactionId: item.transaction_id }}
            className="underline"
          >
            {t('admin.billing.open')}
          </Link>
        ) : (
          t('admin.billing.not_in_ours')
        ),
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      cell: (item) => <StatusCell status={item.status} />,
    },
    {
      id: 'note',
      header: t('admin.billing.explain_note'),
      cell: (item) =>
        item.note ? (
          <span data-testid="billing.item_note">
            {item.note}
            {item.explained_at ? (
              <span className="block text-caption text-fg-2">
                {formatDayTime(item.explained_at)}
              </span>
            ) : null}
          </span>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <>
      <PageHeader title={title} crumbs={crumbs} />
      <LedgerTabs />
      <p className="mb-4 text-body-sm" data-testid="billing.run_summary">
        {t('admin.billing.run_summary', {
          provider: providerLabel(details.provider),
          from: formatDayTime(details.range_from),
          to: formatDayTime(details.range_to),
          matched: details.matched,
        })}
      </p>
      {items.length === 0 ? (
        <div data-testid="billing.empty">
          <EmptyState title={t('admin.billing.run_no_differences')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.billing.differences')}
          columns={columns}
          rows={items}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.provider_transaction_id}
          rowActions={(item) =>
            canMark && canExplain(item) ? (
              <Button
                variant="secondary"
                size="compact"
                onClick={() => setPending(item)}
                data-testid="billing.explain"
              >
                {t('admin.billing.explain')}
              </Button>
            ) : null
          }
          labels={dataTableLabels<ReconciliationItem>(500)}
          data-testid="billing.differences_table"
        />
      )}
      {pending ? (
        <OpsDialog
          kind="explain"
          explain="admin.billing.explain_explain"
          busy={busy}
          onClose={() => setPending(null)}
          onConfirm={(reason, note) => {
            void run({ kind: 'explain', itemId: pending.id, note }, reason).then((outcome) => {
              if (outcome === 'done' || outcome === 'refused') setPending(null);
            });
          }}
        />
      ) : null}
    </>
  );
}
