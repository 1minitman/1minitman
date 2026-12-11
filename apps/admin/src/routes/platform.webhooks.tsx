import { DataTable, EmptyState, Notice, type DataTableColumn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatClock } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  ageText,
  backlog,
  byReceived,
  providerName,
  providerWhat,
  signatureText,
  tiles,
  waitingText,
  type ProviderRow,
} from '../lib/webhooks';
import { platformCrumbs } from '../platform/flag-ui';
import { webhookHealthQuery } from '../platform/ops-queries';
import { PageHeader } from '../shell/page-header';

// Admin spec A31 `/platform/webhooks` (MOD-02-ADM-02b), board A31i: what each provider sent us in
// the last 24 hours, read-only. The board's counts of waiting messages and bad signatures are not
// in the API: the page shows the oldest waiting age and the last bad signature's time
// (GAP-MOD02-86, -87). Replay lives in Billing (A19, MOD-10), linked once it is built
// (GAP-MOD02-89).

export const Route = createFileRoute('/platform/webhooks')({ component: Webhooks });

function Webhooks() {
  const query = useQuery(webhookHealthQuery);
  const now = query.dataUpdatedAt;

  return (
    <>
      <PageHeader
        title={t('admin.webhooks.title')}
        description={t('admin.webhooks.description')}
        crumbs={platformCrumbs({ label: t('admin.webhooks.title') })}
      />
      {query.isError ? (
        <LoadFailed
          title={t('admin.webhooks.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <>
          {backlog(query.data.providers).map((row) => (
            <div key={row.provider} className="mb-4" data-testid="webhooks.backlog">
              <Notice
                tone="warning"
                title={t('admin.webhooks.backlog_title', { provider: providerName(row.provider) })}
              >
                {t('admin.webhooks.backlog_body', {
                  age: ageText(row.oldest_unprocessed_at ?? '', now),
                })}
              </Notice>
            </div>
          ))}
          <dl
            className="mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
            data-testid="webhooks.tiles"
          >
            {tiles(query.data.providers, now).map((tile) => (
              <div key={tile.id} className="flex flex-col gap-1 rounded border border-border p-4">
                <dt className="text-fg-2">{tile.label}</dt>
                <dd className="text-h3 font-bold tabular-nums">{tile.value}</dd>
                <dd className="text-body-sm text-fg-2">{tile.note}</dd>
              </div>
            ))}
          </dl>
          <ProviderTable rows={query.data.providers} now={now} />
        </>
      )}
    </>
  );
}

function ProviderTable({ rows, now }: { rows: readonly ProviderRow[]; now: number }) {
  const count = (value: number) => value.toLocaleString('en-US');
  const columns: DataTableColumn<ProviderRow>[] = [
    {
      id: 'provider',
      header: t('admin.webhooks.column_from'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-col">
          <span className="font-bold">{providerName(row.provider)}</span>
          <span className="text-fg-2">{providerWhat(row.provider)}</span>
        </span>
      ),
    },
    {
      id: 'received',
      header: t('admin.webhooks.column_received'),
      priority: true,
      cell: (row) => <span className="tabular-nums">{count(row.received)}</span>,
    },
    {
      id: 'processed',
      header: t('admin.webhooks.column_processed'),
      cell: (row) => <span className="tabular-nums">{count(row.processed)}</span>,
    },
    {
      id: 'failed',
      header: t('admin.webhooks.column_failed'),
      priority: true,
      cell: (row) => <span className="tabular-nums">{count(row.failed)}</span>,
    },
    {
      id: 'waiting',
      header: t('admin.webhooks.column_waiting'),
      cell: (row) => waitingText(row, now),
    },
    {
      id: 'signature',
      header: t('admin.webhooks.column_signature'),
      cell: (row) => signatureText(row),
    },
  ];
  if (rows.length === 0) return <EmptyState title={t('admin.webhooks.empty')} />;
  const sorted = byReceived(rows);
  return (
    <DataTable
      caption={t('admin.webhooks.caption', {
        count: rows.length,
        time: formatClock(new Date(now).toISOString()),
      })}
      columns={columns}
      rows={sorted}
      getRowId={(row) => row.provider}
      getRowLabel={(row) => providerName(row.provider)}
      labels={dataTableLabels<ProviderRow>(rows.length)}
      data-testid="webhooks.table"
    />
  );
}
