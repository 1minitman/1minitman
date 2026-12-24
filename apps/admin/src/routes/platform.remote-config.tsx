import { DataTable, EmptyState, Notice, type DataTableColumn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { valueWithUnit, type RemoteKey } from '../lib/remote-config';
import { useValidSearch } from '../lib/route-search';
import { remoteKeysQuery, useRemoteRequests } from '../platform/config-queries';
import { FlagPendingNotices, PendingBadge, platformCrumbs } from '../platform/flag-ui';
import { KeyPanel } from '../platform/remote-key-panel';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/remote-config` (MOD-02-ADM-01b), board A31c: every key the apps and
// the server read, with its raw value, and beside it the editor for the key chosen (`?key=`).
// A change is the value only (GAP-MOD02-21), checked against the key's type and range before it
// is sent, and is a request a second admin approves under the key's own permission (rule 6).
// Requests waiting show as notices and a row badge (GAP-MOD02-48 rule); the history comes from
// the audit log for `audit.read` holders only (GAP-MOD02-54). Editing needs 1024 px (Q17).

interface RemoteSearch {
  key?: string;
}

export const Route = createFileRoute('/platform/remote-config')({
  validateSearch: (raw: Record<string, unknown>): RemoteSearch =>
    typeof raw.key === 'string' && raw.key.length > 0 && raw.key.length <= 100
      ? { key: raw.key }
      : {},
  component: RemoteConfig,
});

function RemoteConfig() {
  const { key } = useValidSearch(Route);
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  const [cursor, setCursor] = useState<string>();
  const query = useQuery(remoteKeysQuery(cursor));
  const header = (
    <PageHeader
      title={t('admin.remote.title')}
      description={t('admin.remote.description')}
      crumbs={platformCrumbs({ label: t('admin.remote.title') })}
    />
  );
  const editing = wide && holds('config.remote') && key !== undefined;

  return (
    <>
      {header}
      <RemotePending />
      {query.isError ? (
        <LoadFailed
          title={t('admin.remote.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <div className={editing ? 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-6' : ''}>
          <KeyTable
            rows={query.data.items}
            chosen={key}
            canEdit={wide && holds('config.remote')}
            pager={
              query.data.next_cursor || query.data.prev_cursor
                ? {
                    summary: '',
                    hasPrevious: query.data.prev_cursor !== null,
                    hasNext: query.data.next_cursor !== null,
                    onPrevious: () => setCursor(query.data.prev_cursor ?? undefined),
                    onNext: () => setCursor(query.data.next_cursor ?? undefined),
                  }
                : undefined
            }
          />
          {editing ? (
            <KeyPanel key={key} remoteKey={key} cancelTo="/platform/remote-config" />
          ) : null}
        </div>
      )}
      {!wide ? <Notice className="mt-4" title={t('admin.remote.larger_screen')} /> : null}
    </>
  );
}

/** Every remote-config request still waiting, above the list. */
function RemotePending() {
  const { requests, onlyMine } = useRemoteRequests();
  const { names } = useAdminNames();
  return <FlagPendingNotices requests={requests} names={names} onlyMine={onlyMine} />;
}

function KeyTable({
  rows,
  chosen,
  canEdit,
  pager,
}: {
  rows: RemoteKey[];
  chosen: string | undefined;
  canEdit: boolean;
  pager: Parameters<typeof DataTable<RemoteKey>>[0]['pager'];
}) {
  const { pendingFor } = useRemoteRequests();
  const columns: DataTableColumn<RemoteKey>[] = [
    {
      id: 'key',
      header: t('admin.remote.column_key'),
      priority: true,
      cell: (row) =>
        canEdit ? (
          <Link
            to="/platform/remote-config"
            search={{ key: row.key }}
            aria-current={row.key === chosen ? 'true' : undefined}
            className="font-mono font-bold break-all underline"
            data-testid="remote.open"
          >
            {row.key}
          </Link>
        ) : (
          <span className="font-mono font-bold break-all">{row.key}</span>
        ),
    },
    {
      id: 'value',
      header: t('admin.remote.column_value'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-wrap items-center gap-1">
          <span className="font-mono break-all">{valueWithUnit(row)}</span>
          {pendingFor(row.key).length > 0 ? <PendingBadge /> : null}
        </span>
      ),
    },
    {
      id: 'public',
      header: t('admin.remote.column_public'),
      cell: (row) => t(row.is_public ? 'admin.remote.public_yes' : 'admin.remote.public_no'),
    },
  ];
  if (rows.length === 0) return <EmptyState title={t('admin.remote.empty')} />;
  return (
    <DataTable
      caption={t('admin.remote.caption', { shown: rows.length })}
      columns={columns}
      rows={rows}
      getRowId={(row) => row.key}
      getRowLabel={(row) => row.key}
      labels={dataTableLabels<RemoteKey>(rows.length)}
      data-testid="remote.table"
      {...(pager ? { pager } : {})}
    />
  );
}
