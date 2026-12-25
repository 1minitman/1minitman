import { Button, DataTable, EmptyState, Notice, type DataTableColumn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { driftChanges, type DriftRow } from '../lib/billing-ops';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { MemberCell } from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { OpsDialog } from '../revenue/ops-dialog';
import { driftQuery, useOpsActions } from '../revenue/ops-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/drift` (MOD-10-ADM-01, P-0911; TRX-686): members whose cached role or
// plan differs from what their grants compute (`v_role_drift`); normally none. "Re-sync from
// provider" (billing.webhooks_replay, a reason) recomputes the role now and asks the store again;
// the member then leaves the list. Needs billing.read.

export const Route = createFileRoute('/revenue/drift')({ component: Drift });

const plan = (value: string | null) =>
  value ? t(`admin.billing.plan_${value}` as MessageKey) : '—';

function Drift() {
  const query = useQuery(driftQuery());
  const { holds } = useHolds();
  const canResync = holds('billing.webhooks_replay');
  const [pending, setPending] = useState<DriftRow | null>(null);
  const { run, busy } = useOpsActions();
  const rows = query.data?.items ?? [];

  const columns: DataTableColumn<DriftRow>[] = [
    {
      id: 'member',
      header: t('admin.billing.column_member'),
      priority: true,
      cell: (row) => <MemberCell userId={row.user_id} />,
    },
    {
      id: 'role',
      header: t('admin.billing.column_role'),
      cell: (row) => (
        <span data-testid="billing.drift_role">
          {row.cached_role ?? '—'} → {row.computed_role ?? '—'}
          {driftChanges(row).role ? ` ${t('admin.billing.differs')}` : ''}
        </span>
      ),
    },
    {
      id: 'plan',
      header: t('admin.billing.column_plan'),
      cell: (row) => (
        <span data-testid="billing.drift_plan">
          {plan(row.cached_plan)} → {plan(row.computed_plan)}
          {driftChanges(row).plan ? ` ${t('admin.billing.differs')}` : ''}
        </span>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.billing.drift')}
        description={t('admin.billing.drift_description')}
        crumbs={breadcrumbsFor('/revenue/drift')}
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
          <EmptyState title={t('admin.billing.drift_empty')} />
        </div>
      ) : (
        <>
          {query.data.truncated ? (
            <div className="mb-3" data-testid="billing.drift_truncated">
              <Notice tone="warning" title={t('admin.billing.drift_truncated')} />
            </div>
          ) : null}
          <DataTable
            caption={t('admin.billing.drift')}
            columns={columns}
            rows={rows}
            getRowId={(row) => row.user_id}
            getRowLabel={(row) => row.user_id}
            rowActions={(row) =>
              canResync ? (
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={() => setPending(row)}
                  data-testid="billing.resync"
                >
                  {t('admin.billing.resync')}
                </Button>
              ) : null
            }
            labels={dataTableLabels<DriftRow>(500)}
            data-testid="billing.drift_table"
          />
        </>
      )}
      {pending ? (
        <OpsDialog
          kind="resync"
          explain="admin.billing.explain_resync"
          busy={busy}
          onClose={() => setPending(null)}
          onConfirm={(reason) => {
            void run({ kind: 'resync', userId: pending.user_id }, reason).then((outcome) => {
              if (outcome === 'done' || outcome === 'refused') setPending(null);
            });
          }}
        />
      ) : null}
    </>
  );
}
