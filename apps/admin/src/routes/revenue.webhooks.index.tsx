import {
  Button,
  DataTable,
  EmptyState,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  WEBHOOK_PROVIDERS,
  WEBHOOK_STATUSES,
  webhookSearch,
  webhookTone,
  type AdminWebhook,
  type WebhookSearch,
} from '../lib/billing-ops';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { webhookListQuery } from '../revenue/ops-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/webhooks` (MOD-10-ADM-01, P-0911; TRX-686): the billing providers'
// events, newest first, filtered by provider and status; each with its signature check, attempts,
// last error and whether that error is permanent. Replay is on the event's page. billing.read.

export const Route = createFileRoute('/revenue/webhooks/')({
  validateSearch: webhookSearch,
  component: Webhooks,
});

const PAGE_SIZE = 50;

function Webhooks() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({
    ...webhookListQuery(search, cursor),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const setFilter = (key: keyof WebhookSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    setCursors([]);
    void navigate({ search: webhookSearch(next), replace: true });
  };

  const columns: DataTableColumn<AdminWebhook>[] = [
    {
      id: 'received',
      header: t('admin.billing.column_received'),
      priority: true,
      cell: (row) => formatDayTime(row.received_at),
    },
    {
      id: 'provider',
      header: t('admin.billing.column_provider'),
      cell: (row) => <span className="font-mono">{row.provider}</span>,
    },
    {
      id: 'type',
      header: t('admin.billing.column_event_type'),
      cell: (row) => <span className="font-mono">{row.event_type}</span>,
    },
    {
      id: 'signature',
      header: t('admin.billing.column_signature'),
      cell: (row) =>
        t(
          row.signature_valid ? 'admin.billing.signature_valid' : 'admin.billing.signature_invalid',
        ),
    },
    {
      id: 'status',
      header: t('admin.billing.column_status'),
      cell: (row) => (
        <span data-testid="billing.webhook_status">
          <StatusBadge tone={webhookTone(row.status)}>{row.status}</StatusBadge>
        </span>
      ),
    },
    {
      id: 'attempts',
      header: t('admin.billing.column_attempts'),
      cell: (row) => <span className="font-mono">{row.attempts}</span>,
    },
    {
      id: 'error',
      header: t('admin.billing.column_last_error'),
      cell: (row) =>
        row.last_error ? (
          <span className="font-mono">
            {row.last_error}
            {row.permanent ? ` · ${t('admin.billing.permanent')}` : ''}
          </span>
        ) : (
          '—'
        ),
    },
    {
      id: 'processed',
      header: t('admin.billing.column_processed'),
      cell: (row) => (row.processed_at ? formatDayTime(row.processed_at) : '—'),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.billing.webhooks')}
        description={t('admin.billing.webhooks_description')}
        crumbs={breadcrumbsFor('/revenue/webhooks')}
      />
      <LedgerTabs />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_provider')}
          <Select
            value={search.provider ?? ''}
            frameClassName="w-40"
            data-testid="billing.webhook_provider_filter"
            onChange={(event) => setFilter('provider', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {WEBHOOK_PROVIDERS.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.billing.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-40"
            data-testid="billing.webhook_status_filter"
            onChange={(event) => setFilter('status', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {WEBHOOK_STATUSES.map((value) => (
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
          title={t('admin.billing.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="billing.empty">
          <EmptyState title={t('admin.billing.webhooks_empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.billing.webhooks')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => row.event_id}
          rowActions={(row) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/revenue/webhooks/$webhookId"
                params={{ webhookId: row.id }}
                data-testid="billing.open"
              >
                {t('admin.billing.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AdminWebhook>(PAGE_SIZE)}
          data-testid="billing.webhooks_table"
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
