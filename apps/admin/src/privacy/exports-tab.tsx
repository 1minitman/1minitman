import { DATA_EXPORT_STATUSES, type DataExportStatus } from '@1minitman/contracts';
import {
  DataTable,
  EmptyState,
  Field,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDay, formatDayTime } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import type { PrivacySearch } from '../lib/legal-holds';
import { exportBadge, exportsQueryOf, formatBytes, type AdminExport } from '../lib/privacy-reads';
import { shortId } from '../lib/rbac';
import { EXPORTS_PAGE_SIZE, exportsQuery } from './privacy-read-queries';

// A36 Exports (P-1450, TRX-1225; [ADM A36]): every member data export, newest request first, with
// its state, size, link expiry, first download, error and linked privacy request. Read only; the
// "Retry build" action is a later task. Never the storage key (the API does not send it).

const When = ({ iso, withTime = false }: { iso: string | null; withTime?: boolean }) =>
  iso ? (
    <>{withTime ? formatDayTime(iso) : formatDay(iso)}</>
  ) : (
    <span className="text-fg-2">—</span>
  );

const columns: DataTableColumn<AdminExport>[] = [
  {
    id: 'member',
    header: t('admin.privacy.column_member'),
    priority: true,
    cell: (row) => (
      <Link
        to="/members/$memberId"
        params={{ memberId: row.user_id }}
        className="font-mono font-bold underline"
        data-testid="exports.member"
      >
        {shortId(row.user_id)}
      </Link>
    ),
  },
  {
    id: 'status',
    header: t('admin.privacy.column_status'),
    priority: true,
    cell: (row) => {
      const badge = exportBadge(row.status);
      return (
        <span data-testid="exports.status">
          <StatusBadge tone={badge.tone} form={badge.form}>
            {badge.label}
          </StatusBadge>
        </span>
      );
    },
  },
  {
    id: 'requested',
    header: t('admin.privacy.column_requested'),
    cell: (row) => <When iso={row.requested_at} />,
  },
  {
    id: 'ready',
    header: t('admin.privacy.exports_column_ready'),
    cell: (row) => <When iso={row.ready_at} />,
  },
  {
    id: 'size',
    header: t('admin.privacy.exports_column_size'),
    cell: (row) =>
      row.bytes === null ? (
        <span className="text-fg-2">—</span>
      ) : (
        <span className="tabular-nums" data-testid="exports.size">
          {formatBytes(row.bytes)}
        </span>
      ),
  },
  {
    id: 'link_expires',
    header: t('admin.privacy.exports_column_link_expires'),
    cell: (row) => <When iso={row.link_expires_at} withTime />,
  },
  {
    id: 'downloaded',
    header: t('admin.privacy.exports_column_downloaded'),
    cell: (row) => <When iso={row.downloaded_at} withTime />,
  },
  {
    id: 'error',
    header: t('admin.privacy.exports_column_error'),
    cell: (row) =>
      row.error ? (
        <span className="break-words" data-testid="exports.error">
          {row.error}
        </span>
      ) : (
        <span className="text-fg-2">—</span>
      ),
  },
  {
    id: 'request',
    header: t('admin.privacy.exports_column_request'),
    cell: (row) =>
      row.privacy_request_ref ? (
        <span className="font-mono" data-testid="exports.request">
          {row.privacy_request_ref}
        </span>
      ) : (
        <span className="text-fg-2">—</span>
      ),
  },
];

export function ExportsTab({
  search,
  onFilter,
}: {
  search: PrivacySearch;
  onFilter: (status: DataExportStatus | undefined) => void;
}) {
  const [cursors, setCursors] = useCursorStack({ status: search.export_status });
  const cursor = cursors.at(-1);
  const query = useQuery(exportsQuery(exportsQueryOf(search, cursor)));
  const page = query.data;
  const rows = page?.items ?? [];

  return (
    <section className="flex flex-col gap-4" aria-labelledby="exports-heading">
      <h2 id="exports-heading" className="text-heading-sm font-bold">
        {t('admin.privacy.tab_exports')}
      </h2>
      <div className="flex flex-wrap items-end gap-3">
        <Field id="exports-status" label={t('admin.privacy.filter_status')}>
          {(control) => (
            <Select
              {...control}
              value={search.export_status ?? ''}
              onChange={(event) =>
                onFilter((event.target.value || undefined) as DataExportStatus | undefined)
              }
              data-testid="exports.filter_status"
            >
              <option value="">{t('admin.privacy.filter_any')}</option>
              {DATA_EXPORT_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {exportBadge(status).label}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.privacy.exports_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="exports.empty">
          <EmptyState title={t('admin.privacy.exports_empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.privacy.exports_caption')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => shortId(row.user_id)}
          labels={dataTableLabels<AdminExport>(EXPORTS_PAGE_SIZE)}
          data-testid="exports.table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () => {
                    const next = page.next_cursor;
                    if (next) setCursors((list) => [...list, next]);
                  },
                },
              }
            : {})}
        />
      )}
    </section>
  );
}
