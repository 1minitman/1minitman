import { DataTable, EmptyState, Notice, type DataTableColumn } from '@1minitman/ui-web';
import type { AdminOffersSchema } from '@1minitman/contracts';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import type { z } from 'zod';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { offersQuery } from '../revenue/report-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A22 `/revenue/offers`, its flag-off state only (MOD-10-ADM-04, P-0889; OD-01, 18 Nov
// 2026: no launch offer). Offers stay behind `offers.enabled = false`: the page lists what
// `GET /offers` holds, read-only, under the spec's banner, and offers no control: the module
// itself (campaigns, code pools, claims, Go live) is built after launch with no task yet
// (GAP-EXE00-04). With the flag on, the page says the module is not built rather than act.

export const Route = createFileRoute('/revenue/offers')({ component: Offers });

type Offer = z.infer<typeof AdminOffersSchema>['items'][number];

function Offers() {
  const query = useQuery(offersQuery());
  const title = t('admin.nav.revenue_offers');
  const header = <PageHeader title={title} crumbs={breadcrumbsFor('/revenue/offers')} />;
  // The heading shows from the first paint, so navigation can move focus to it (A01).
  if (query.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        {header}
        <LoadFailed
          title={t('admin.billing.offers_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  const columns: DataTableColumn<Offer>[] = [
    {
      id: 'slug',
      header: t('admin.billing.offers_column_slug'),
      priority: true,
      cell: (item) => <span className="font-mono">{item.slug}</span>,
    },
    {
      id: 'type',
      header: t('admin.billing.offers_column_type'),
      cell: (item) => <span className="font-mono">{item.type}</span>,
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      priority: true,
      cell: (item) => <span className="font-mono">{item.status}</span>,
    },
    {
      id: 'window',
      header: t('admin.billing.offers_column_window'),
      cell: (item) => `${formatDayTime(item.starts_at)} – ${formatDayTime(item.ends_at)}`,
    },
  ];
  return (
    <>
      {header}
      <div className="mb-6" data-testid="offers.banner">
        {query.data.enabled ? (
          <Notice tone="warning" title={t('admin.billing.offers_on_not_built')} />
        ) : (
          <Notice tone="info" title={t('admin.billing.offers_off')} />
        )}
      </div>
      {query.data.items.length === 0 ? (
        <div data-testid="offers.empty">
          <EmptyState title={t('admin.billing.offers_empty')} />
        </div>
      ) : (
        <div data-testid="offers.table">
          <DataTable
            caption={title}
            columns={columns}
            rows={query.data.items}
            getRowId={(item) => item.id}
            getRowLabel={(item) => item.slug}
            labels={dataTableLabels<Offer>(200)}
          />
        </div>
      )}
    </>
  );
}
