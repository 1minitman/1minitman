import { DELETION_STATUSES, type DeletionStatus } from '@1minitman/contracts';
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
import { formatDay } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { deletionView } from '../lib/deletion-state';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import type { PrivacySearch } from '../lib/legal-holds';
import {
  deletionStatusLabel,
  deletionsQueryOf,
  endedAt,
  type AdminDeletion,
} from '../lib/privacy-deletions';
import { shortId } from '../lib/rbac';
import { DELETIONS_PAGE_SIZE, deletionsQuery } from './deletion-queries';

// A36 Deletions (P-1418, TRX-1193; [ADM A36]): scheduled, reminded, cancelled, executed and
// failed deletions, each with its store warning, web billing cancellation and hold state. Read
// only; "Erase now" is P-1445. The state is P-1417's: an executed row with storage objects still
// pending reads "Rows erased, files still to delete: N", never "Deleted".

const SOURCE_LABEL: Record<AdminDeletion['source'], MessageKey> = {
  member: 'admin.deletions.source_member',
  admin_duplicate: 'admin.deletions.source_admin_duplicate',
  admin_erase: 'admin.deletions.source_admin_erase',
  privacy_request: 'admin.deletions.source_privacy_request',
};

const Day = ({ iso }: { iso: string | null }) =>
  iso ? <>{formatDay(iso)}</> : <span className="text-fg-2">—</span>;

const columns: DataTableColumn<AdminDeletion>[] = [
  {
    id: 'member',
    header: t('admin.deletions.column_member'),
    priority: true,
    cell: (row) => (
      <Link
        to="/members/$memberId"
        params={{ memberId: row.user_id }}
        className="font-mono font-bold underline"
        data-testid="deletions.member"
      >
        {shortId(row.user_id)}
      </Link>
    ),
  },
  {
    id: 'state',
    header: t('admin.deletions.column_state'),
    priority: true,
    cell: (row) => {
      const view = deletionView(row);
      return (
        <span data-testid="deletions.state" data-state={view.state ?? ''}>
          <StatusBadge tone={view.tone} form={view.form}>
            {view.label}
          </StatusBadge>
        </span>
      );
    },
  },
  {
    id: 'requested',
    header: t('admin.deletions.column_requested'),
    cell: (row) => <Day iso={row.requested_at} />,
  },
  {
    id: 'scheduled',
    header: t('admin.deletions.column_scheduled'),
    cell: (row) => <Day iso={row.scheduled_for} />,
  },
  {
    id: 'reminder',
    header: t('admin.deletions.column_reminder'),
    cell: (row) => <Day iso={row.reminder_sent_at} />,
  },
  {
    id: 'ended',
    header: t('admin.deletions.column_ended'),
    cell: (row) => <Day iso={endedAt(row)} />,
  },
  {
    id: 'source',
    header: t('admin.deletions.column_source'),
    cell: (row) => t(SOURCE_LABEL[row.source]),
  },
  {
    id: 'store_warning',
    header: t('admin.deletions.column_store_warning'),
    cell: (row) =>
      row.store_cancel_warned ? (
        t('admin.deletions.yes')
      ) : (
        <span className="text-fg-2">{t('admin.deletions.none')}</span>
      ),
  },
  {
    id: 'web_billing',
    header: t('admin.deletions.column_web_billing'),
    cell: (row) => <Day iso={row.web_billing_cancelled_at} />,
  },
  {
    id: 'hold',
    header: t('admin.deletions.column_hold'),
    cell: (row) =>
      row.has_legal_hold ? (
        <span className="flex flex-wrap items-center gap-1" data-testid="deletions.hold">
          <StatusBadge tone="warning">{t('admin.deletions.on_hold')}</StatusBadge>
          {row.legal_hold_ref ? (
            <span className="font-mono" data-testid="deletions.hold_ref">
              {row.legal_hold_ref}
            </span>
          ) : null}
        </span>
      ) : (
        <span className="text-fg-2">{t('admin.deletions.none')}</span>
      ),
  },
];

export function DeletionsTab({
  search,
  onFilter,
}: {
  search: PrivacySearch;
  onFilter: (status: DeletionStatus | undefined) => void;
}) {
  const [cursors, setCursors] = useCursorStack({ status: search.deletion_status });
  const cursor = cursors.at(-1);
  const query = useQuery(deletionsQuery(deletionsQueryOf(search, cursor)));
  const page = query.data;
  const rows = page?.items ?? [];

  return (
    <section className="flex flex-col gap-4" aria-labelledby="deletions-heading">
      <h2 id="deletions-heading" className="text-heading-sm font-bold">
        {t('admin.deletions.tab')}
      </h2>
      <div className="flex flex-wrap items-end gap-3" data-testid="deletions.filters">
        <Field id="deletions-status" label={t('admin.deletions.filter_status')}>
          {(control) => (
            <Select
              {...control}
              value={search.deletion_status ?? ''}
              onChange={(event) =>
                onFilter((event.target.value || undefined) as DeletionStatus | undefined)
              }
              data-testid="deletions.filter_status"
            >
              <option value="">{t('admin.deletions.filter_any')}</option>
              {DELETION_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {deletionStatusLabel(status)}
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
          title={t('admin.deletions.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="deletions.empty">
          <EmptyState title={t('admin.deletions.empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.deletions.caption')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => shortId(row.user_id)}
          labels={dataTableLabels<AdminDeletion>(DELETIONS_PAGE_SIZE)}
          data-testid="deletions.table"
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
