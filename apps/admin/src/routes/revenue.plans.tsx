import { DataTable, EmptyState, StatusBadge, type DataTableColumn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { planName, type AdminPlan } from '../lib/plans';
import { PlanTabs } from '../revenue/plan-tabs';
import { plansQuery } from '../revenue/subscription-actions';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A21 `/revenue/plans` (MOD-10-ADM-03, P-1209): the plan rows, read-only (MOD-10 plan
// §3.1 "A21 plans"; their copy has no editor yet, GAP-MOD10-02). Needs billing.read.

export const Route = createFileRoute('/revenue/plans')({ component: Plans });

function Plans() {
  const query = useQuery(plansQuery());
  const rows = query.data?.items ?? [];

  const columns: DataTableColumn<AdminPlan>[] = [
    {
      id: 'name',
      header: t('admin.plans.column_name'),
      priority: true,
      cell: (row) => <span data-testid="plans.name">{planName(row)}</span>,
    },
    {
      id: 'code',
      header: t('admin.plans.column_code'),
      cell: (row) => <span className="font-mono">{row.code}</span>,
    },
    {
      id: 'rank',
      header: t('admin.plans.column_rank'),
      cell: (row) => <span className="tabular-nums">{row.rank}</span>,
    },
    {
      id: 'role',
      header: t('admin.plans.column_role'),
      cell: (row) => <span className="font-mono">{row.grants_role ?? '—'}</span>,
    },
    {
      id: 'active',
      header: t('admin.plans.column_active'),
      cell: (row) => (
        <StatusBadge form={row.is_active ? 'solid' : 'soft'}>
          {t(row.is_active ? 'admin.plans.active' : 'admin.plans.inactive')}
        </StatusBadge>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.plans.plans_title')}
        description={t('admin.plans.plans_description')}
        crumbs={breadcrumbsFor('/revenue/plans')}
      />
      <PlanTabs />
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.plans.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState title={t('admin.plans.empty_plans')} />
      ) : (
        <DataTable
          caption={t('admin.plans.plans_caption')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.code}
          getRowLabel={(row) => planName(row)}
          labels={dataTableLabels<AdminPlan>(rows.length)}
          data-testid="plans.table"
        />
      )}
    </>
  );
}
