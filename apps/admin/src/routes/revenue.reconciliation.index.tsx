import { Button, DataTable, EmptyState, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import type { AdminReconciliationRun } from '../lib/billing-ops';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { providerLabel, StatusCell } from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { reconciliationListQuery } from '../revenue/ops-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/reconciliation` (MOD-10-ADM-01, P-0911; TRX-686): the daily runs of
// `billing.reconcile` per provider, newest first: matched, missing in ours, missing at the
// provider, amount and status mismatches. Each opens its differences. A run on demand has no API
// route (the job runs daily). Needs billing.read.

export const Route = createFileRoute('/revenue/reconciliation/')({ component: Reconciliation });

const PAGE_SIZE = 50;

function Reconciliation() {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const query = useQuery({ ...reconciliationListQuery(cursor), placeholderData: keepPreviousData });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const count = (value: number, testId: string) => (
    <span className="font-mono tabular-nums" data-testid={testId}>
      {value}
    </span>
  );
  const columns: DataTableColumn<AdminReconciliationRun>[] = [
    {
      id: 'started',
      header: t('admin.billing.column_started'),
      priority: true,
      cell: (row) => formatDayTime(row.started_at),
    },
    {
      id: 'provider',
      header: t('admin.billing.column_provider'),
      cell: (row) => providerLabel(row.provider),
    },
    {
      id: 'range',
      header: t('admin.billing.column_range'),
      cell: (row) => `${formatDayTime(row.range_from)} → ${formatDayTime(row.range_to)}`,
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      cell: (row) => <StatusCell status={row.status} />,
    },
    {
      id: 'matched',
      header: t('admin.billing.column_matched'),
      cell: (row) => count(row.matched, 'billing.matched'),
    },
    {
      id: 'missing_ours',
      header: t('admin.billing.column_missing_ours'),
      cell: (row) => count(row.missing_ours, 'billing.missing_ours'),
    },
    {
      id: 'missing_provider',
      header: t('admin.billing.column_missing_provider'),
      cell: (row) => count(row.missing_provider, 'billing.missing_provider'),
    },
    {
      id: 'amount',
      header: t('admin.billing.column_amount_mismatch'),
      cell: (row) => count(row.amount_mismatch, 'billing.amount_mismatch'),
    },
    {
      id: 'status_mismatch',
      header: t('admin.billing.column_status_mismatch'),
      cell: (row) => count(row.status_mismatch, 'billing.status_mismatch'),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.billing.reconciliation')}
        description={t('admin.billing.reconciliation_description')}
        crumbs={breadcrumbsFor('/revenue/reconciliation')}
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
          <EmptyState title={t('admin.billing.reconciliation_empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.billing.reconciliation')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => row.id}
          rowActions={(row) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/revenue/reconciliation/$runId"
                params={{ runId: row.id }}
                data-testid="billing.open"
              >
                {t('admin.billing.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AdminReconciliationRun>(PAGE_SIZE)}
          data-testid="billing.reconciliation_table"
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
