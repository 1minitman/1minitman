import { DataTable, Notice, StatusBadge, type DataTableColumn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { call } from '../lib/problem';
import { collectPages } from '../lib/rbac';
import { valueWithUnit, type RemoteKey } from '../lib/remote-config';
import { useValidSearch } from '../lib/route-search';
import { INACTIVE_AT_LAUNCH, impactKeyOf, tuningSearch, tuningSections } from '../lib/tuning';
import { useRemoteRequests } from '../platform/config-queries';
import { FlagPendingNotices, PendingBadge } from '../platform/flag-ui';
import { KeyPanel } from '../platform/remote-key-panel';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A24 `/engagement/tuning` (MOD-07-ADM-01, P-0892; coordinator, 24 Dec 2026): every
// remote-config key in A24's groups (Discovery, 1-Minute Intro, Presence and profile, Safety
// timers, Gold, Groups and DMs, Billing timers, Verification, Auth, Notifications, then Other),
// each with its value and unit in words, type, whether apps read it, source, last change and
// version. Choosing a key opens A31's editor beside the list (shared, unchanged): a typed value in
// the key's range, a reason, a request for a second admin's approval. Editing needs 1024 px.
// A public key reaches `GET /v1/config` within 60 s (platform-config's rule 3 tests).

export const Route = createFileRoute('/engagement/tuning')({
  validateSearch: tuningSearch,
  component: Tuning,
});

/** Every key, A24 lists them all: the API's largest pages until the last. */
const allKeysQuery = {
  queryKey: ['remote', 'all'],
  queryFn: () =>
    collectPages((cursor) =>
      call(
        api.GET('/admin/v1/config/remote', {
          params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } as never },
        }),
      ),
    ) as Promise<RemoteKey[]>,
  retry: false,
};

function Tuning() {
  const { key } = useValidSearch(Route);
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  const { names } = useAdminNames();
  const { requests, pendingFor, onlyMine } = useRemoteRequests();
  const query = useQuery(allKeysQuery);
  const canEdit = wide && holds('config.remote');
  const editing = canEdit && key !== undefined;
  const chosen = query.data?.find((row) => row.key === key);
  const impact = chosen ? impactKeyOf(chosen.key) : undefined;

  const columns: DataTableColumn<RemoteKey>[] = [
    {
      id: 'key',
      header: t('admin.remote.tuning_column_key'),
      priority: true,
      cell: (row) => {
        const inactive = INACTIVE_AT_LAUNCH.has(row.key);
        const name = canEdit ? (
          <Link
            to="/engagement/tuning"
            search={{ key: row.key }}
            aria-current={row.key === key ? 'true' : undefined}
            className="font-mono font-bold break-all underline"
            data-testid="tuning.open"
          >
            {row.key}
          </Link>
        ) : (
          <span className="font-mono font-bold break-all">{row.key}</span>
        );
        return (
          <span className={inactive ? 'flex flex-col gap-1 text-fg-2' : 'flex flex-col gap-1'}>
            {name}
            <span className="text-caption text-fg-2">{row.description}</span>
            {inactive ? (
              <span data-testid="tuning.inactive">
                <StatusBadge form="outline">
                  {t('admin.remote.tuning_inactive_at_launch')}
                </StatusBadge>
              </span>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'value',
      header: t('admin.remote.tuning_column_value'),
      priority: true,
      cell: (row) => (
        <span className="flex flex-wrap items-center gap-1" data-testid="tuning.value">
          <span className="font-mono break-all">{valueWithUnit(row)}</span>
          {pendingFor(row.key).length > 0 ? <PendingBadge /> : null}
        </span>
      ),
    },
    { id: 'type', header: t('admin.remote.tuning_column_type'), cell: (row) => row.value_type },
    {
      id: 'public',
      header: t('admin.remote.tuning_column_public'),
      cell: (row) => (
        <span data-testid="tuning.public">
          {t(row.is_public ? 'admin.remote.tuning_public_yes' : 'admin.remote.tuning_public_no')}
        </span>
      ),
    },
    {
      id: 'source',
      header: t('admin.remote.tuning_column_source'),
      cell: (row) => row.source_ref ?? '—',
    },
    {
      id: 'changed',
      header: t('admin.remote.tuning_column_changed'),
      cell: (row) => (
        <span data-testid="tuning.changed">
          {row.updated_by
            ? (names.get(row.updated_by) ?? row.updated_by.slice(0, 8))
            : t('admin.remote.tuning_changed_by_seed')}
          <span className="block text-caption text-fg-2">{formatDayTime(row.updated_at)}</span>
        </span>
      ),
    },
    {
      id: 'version',
      header: t('admin.remote.tuning_column_version'),
      cell: (row) => <span data-testid="tuning.version">{row.version}</span>,
    },
  ];

  const header = (
    <PageHeader
      title={t('admin.remote.tuning_title')}
      description={t('admin.remote.tuning_description')}
      crumbs={breadcrumbsFor('/engagement/tuning')}
    />
  );
  if (query.isError) {
    return (
      <>
        {header}
        <LoadFailed
          title={t('admin.remote.tuning_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  if (query.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  const sections = tuningSections(query.data);
  return (
    <>
      {header}
      <FlagPendingNotices requests={requests} names={names} onlyMine={onlyMine} />
      <div className={editing ? 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-6' : ''}>
        <div className="flex flex-col gap-8">
          {sections.map((section) => (
            <section
              key={section.id}
              aria-labelledby={`tuning-${section.id}`}
              data-testid={`tuning.group_${section.id}`}
            >
              <h2 id={`tuning-${section.id}`} className="mb-2 text-heading-sm font-bold">
                {t(`admin.remote.tuning_group_${section.id}` as MessageKey)}
              </h2>
              <DataTable
                caption={t(`admin.remote.tuning_group_${section.id}` as MessageKey)}
                columns={columns}
                rows={section.rows}
                getRowId={(row) => row.key}
                getRowLabel={(row) => row.key}
                labels={dataTableLabels<RemoteKey>(section.rows.length)}
              />
              {section.id === 'auth' ? (
                // A24's Auth row also names the OTP send and sign-in lockout limits, which are
                // rate-limit policies (`otp.send`, `otp.send.email`, `login.account`), not keys.
                <p className="mt-2 text-body-sm text-fg-2" data-testid="tuning.auth_limits">
                  {t('admin.remote.tuning_auth_limits')}{' '}
                  {holds('security.rate_limits') ? (
                    <Link to="/platform/rate-limits" className="underline">
                      {t('admin.remote.tuning_auth_limits_link')}
                    </Link>
                  ) : null}
                </p>
              ) : null}
            </section>
          ))}
        </div>
        {editing ? (
          <div className="flex flex-col gap-4">
            {impact && chosen ? (
              <div data-testid="tuning.impact">
                <Notice live title={t(impact, { count: String(chosen.value) })} />
              </div>
            ) : null}
            <KeyPanel key={key} remoteKey={key} cancelTo="/engagement/tuning" />
          </div>
        ) : null}
      </div>
      {!wide ? <Notice className="mt-4" title={t('admin.remote.tuning_larger_screen')} /> : null}
    </>
  );
}
