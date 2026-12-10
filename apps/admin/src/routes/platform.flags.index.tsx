import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  SegmentedControl,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  canKill,
  filterFlags,
  FLAG_FILTERS,
  sortFlags,
  whoGetsIt,
  type Flag,
  type FlagFilter,
} from '../lib/flags';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { flagsQuery, useFlagRequests } from '../platform/flag-queries';
import {
  FlagPendingNotices,
  FlagStatusBadge,
  FlagTypeBadge,
  KillDialog,
  PendingBadge,
  platformCrumbs,
} from '../platform/flag-ui';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/flags` (MOD-02-ADM-01a), board A31a, and on a phone board A31k.
// Every flag, A to Z, with its state, share, rules and type; the board's filter runs in the page
// (the list comes whole). Requests waiting on a flag show above the table and as a badge in its
// row (GAP-MOD02-48). Editing needs a screen 1024 px wide; turning a kill switch off is allowed
// from a tablet up (Q17). A phone shows a read-only list.
export const Route = createFileRoute('/platform/flags/')({ component: Flags });

const FILTER_LABEL: Record<FlagFilter, MessageKey> = {
  all: 'admin.flags.filter_all',
  on: 'admin.flags.filter_on',
  off: 'admin.flags.filter_off',
  kill: 'admin.flags.filter_kill',
};

function Flags() {
  const phone = useMediaQuery('(max-width: 599px)');
  const wide = useMediaQuery('(min-width: 1024px)');
  const query = useQuery(flagsQuery);
  const flags = useMemo(() => sortFlags(query.data ?? []), [query.data]);

  if (query.isSuccess) {
    return phone ? <PhoneFlags flags={flags} /> : <FlagTable flags={flags} canEdit={wide} />;
  }
  // The page names itself while its list is on the way or failed, so the heading takes focus.
  return (
    <>
      <PageHeader
        title={t('admin.flags.title')}
        description={t('admin.flags.description')}
        crumbs={platformCrumbs({ label: t('admin.flags.title') })}
      />
      {query.isError ? (
        <LoadFailed
          title={t('admin.flags.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <Loading />
      )}
    </>
  );
}

/** Board A31k: on a phone, each flag and its state, nothing to change. */
function PhoneFlags({ flags }: { flags: readonly Flag[] }) {
  return (
    <>
      <PageHeader title={t('admin.flags.title')} description={t('admin.flags.read_only')} />
      <p className="mb-2 text-fg-2" data-testid="flags.phone-count">
        {t('admin.flags.phone_count', { shown: flags.length, total: flags.length })}
      </p>
      <ul className="divide-y divide-border border-y border-border" data-testid="flags.phone">
        {flags.map((flag) => (
          <li key={flag.key} className="flex items-center justify-between gap-2 py-3">
            <span className="font-mono break-all">{flag.key}</span>
            <FlagStatusBadge enabled={flag.enabled} />
          </li>
        ))}
      </ul>
    </>
  );
}

function FlagTable({ flags, canEdit }: { flags: readonly Flag[]; canEdit: boolean }) {
  const { holds } = useHolds();
  const { names, allowed: namesAllowed } = useAdminNames();
  const { requests, onlyMine, pendingFor } = useFlagRequests();
  const [filter, setFilter] = useState<FlagFilter>('all');
  const [killing, setKilling] = useState<Flag>();
  const mayChange = holds('config.flags');
  const rows = filterFlags(flags, filter);
  const on = flags.filter((flag) => flag.enabled).length;

  const columns: DataTableColumn<Flag>[] = [
    {
      id: 'flag',
      header: t('admin.flags.column_flag'),
      priority: true,
      cell: (flag) => (
        <span className="flex flex-col">
          {canEdit && mayChange ? (
            <Link
              to="/platform/flags/$key"
              params={{ key: flag.key }}
              className="font-mono font-bold underline"
              data-testid="flags.open"
            >
              {flag.key}
            </Link>
          ) : (
            <span className="font-mono font-bold">{flag.key}</span>
          )}
          <span className="text-fg-2">{flag.description}</span>
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.flags.column_status'),
      priority: true,
      cell: (flag) => (
        <span className="flex flex-wrap gap-1">
          <FlagStatusBadge enabled={flag.enabled} />
          {pendingFor(flag.key).length > 0 ? <PendingBadge /> : null}
        </span>
      ),
    },
    {
      id: 'rollout',
      header: t('admin.flags.column_rollout'),
      numeric: true,
      cell: (flag) => `${flag.rollout_percent}%`,
    },
    {
      id: 'who',
      header: t('admin.flags.column_who'),
      cell: (flag) => (
        <span className="flex flex-col">
          <span>{whoGetsIt(flag)}</span>
          {flag.overrides_count > 0 ? (
            <span className="text-fg-2">
              {t('admin.flags.overrides_count', { count: flag.overrides_count })}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'type',
      header: t('admin.flags.column_type'),
      cell: (flag) => <FlagTypeBadge isKillSwitch={flag.is_kill_switch} />,
    },
    {
      id: 'changed',
      header: t('admin.flags.column_changed'),
      cell: (flag) => {
        const time = formatDayTime(flag.updated_at);
        // GAP-MOD02-44: a name only when the admin may read admins; otherwise the time alone.
        return (
          <span className="text-fg-2">
            {flag.updated_by && namesAllowed && names.has(flag.updated_by)
              ? t('admin.flags.changed_by', { name: names.get(flag.updated_by) ?? '', time })
              : t('admin.flags.changed_at', { time })}
          </span>
        );
      },
    },
  ];

  const actions = (flag: Flag) => (
    <span className="flex flex-wrap gap-2">
      {canEdit ? (
        <Button asChild variant="secondary" size="compact">
          <Link
            to="/platform/flags/$key"
            params={{ key: flag.key }}
            aria-label={t('admin.flags.edit_label', { key: flag.key })}
            data-testid="flags.edit"
          >
            {t('admin.flags.edit')}
          </Link>
        </Button>
      ) : null}
      {canKill(flag) ? (
        <Button
          variant="destructive"
          size="compact"
          aria-label={t('admin.flags.kill_action_label', { key: flag.key })}
          onClick={() => setKilling(flag)}
          data-testid="flags.kill"
        >
          {t('admin.flags.kill_action')}
        </Button>
      ) : null}
    </span>
  );

  return (
    <>
      <PageHeader
        title={t('admin.flags.title')}
        description={t('admin.flags.description')}
        crumbs={platformCrumbs({ label: t('admin.flags.title') })}
        actions={
          canEdit && mayChange ? (
            <Button asChild>
              <Link to="/platform/flags/new" data-testid="flags.new">
                {t('admin.flags.new')}
              </Link>
            </Button>
          ) : undefined
        }
      />
      <FlagPendingNotices requests={requests} names={names} onlyMine={onlyMine} />
      <KillDialog flag={killing} onClose={() => setKilling(undefined)} />

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <SegmentedControl
          label={t('admin.flags.filter_label')}
          options={FLAG_FILTERS.map((value) => ({ value, label: t(FILTER_LABEL[value]) }))}
          value={filter}
          onChange={setFilter}
          data-testid="flags.filter"
        />
      </div>

      {rows.length === 0 ? (
        <EmptyState title={t('admin.flags.empty')} />
      ) : (
        <DataTable
          caption={t('admin.flags.caption', { shown: rows.length, total: flags.length, on })}
          columns={columns}
          rows={rows}
          getRowId={(flag) => flag.key}
          getRowLabel={(flag) => flag.key}
          rowActions={mayChange ? actions : undefined}
          labels={dataTableLabels<Flag>(rows.length)}
          data-testid="flags.table"
        />
      )}
      <Notice className="mt-4" title={t('admin.flags.note')} />
    </>
  );
}
