import {
  DataTable,
  EmptyState,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import {
  GRANTS_PAGE_SIZE,
  grantsQuery,
  rolesQuery,
  useAdminNames,
  useCityNames,
  useHolds,
  type GrantStatus,
} from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { formatDay } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { adminName, scopeText, type Grant } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A05 `/access/grants` (MOD-01-ADM-03a), board A05f. Every grant, newest first, by
// admin and status (the filters the API serves). The admin's own grants say so instead of
// offering actions (rule 28). Granting, revoking and extending come with MOD-01-ADM-03b.
export const Route = createFileRoute('/access/grants')({ component: Grants });

function Grants() {
  const { me } = useHolds();
  const { names, admins, allowed: namesAllowed } = useAdminNames();
  const roles = useQuery(rolesQuery);
  const [status, setStatus] = useState<GrantStatus | 'any'>('any');
  const [adminId, setAdminId] = useState('');
  const [cursor, setCursor] = useState<string>();
  const query = useQuery({
    ...grantsQuery({
      ...(status === 'any' ? {} : { status }),
      ...(adminId ? { admin_id: adminId } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const cities = useCityNames(rows.some((grant) => grant.scope_kind === 'city'));
  const roleName = new Map((roles.data?.items ?? []).map((role) => [role.id, role.name]));

  const columns: DataTableColumn<Grant>[] = [
    {
      id: 'admin',
      header: t('admin.grants.column_admin'),
      priority: true,
      cell: (grant) => <span className="font-bold">{adminName(grant.admin_id, names)}</span>,
    },
    {
      id: 'role',
      header: t('admin.grants.column_role'),
      priority: true,
      cell: (grant) => (
        <Link to="/access/roles/$roleId" params={{ roleId: grant.role_id }} className="underline">
          {roleName.get(grant.role_id) ?? grant.role_key}
        </Link>
      ),
    },
    {
      id: 'limit',
      header: t('admin.grants.column_limit'),
      cell: (grant) => scopeText(grant, { cities }),
    },
    {
      id: 'granted-by',
      header: t('admin.grants.column_granted_by'),
      cell: (grant) => (
        <span className="text-fg-2">
          {grant.granted_by === null
            ? t('admin.rbac.granted_by_system')
            : adminName(grant.granted_by, names)}
        </span>
      ),
    },
    {
      id: 'ends',
      header: t('admin.grants.column_ends'),
      cell: (grant) => (
        <span className="whitespace-nowrap">
          {grant.expires_at ? formatDay(grant.expires_at) : t('admin.rbac.none')}
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.grants.column_status'),
      priority: true,
      cell: (grant) =>
        grant.status === 'live' ? (
          <StatusBadge tone="success">{t('admin.grants.badge_live')}</StatusBadge>
        ) : (
          <StatusBadge form="soft">{t('admin.grants.badge_ended')}</StatusBadge>
        ),
    },
  ];

  const page = query.data;
  return (
    <>
      <PageHeader
        title={t('admin.grants.title')}
        description={t('admin.grants.description')}
        crumbs={accessCrumbs({ label: t('admin.grants.title') })}
      />
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2">
        {namesAllowed ? (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.grants.admin_filter')}
            <Select
              value={adminId}
              frameClassName="w-60"
              data-testid="grants.admin"
              onChange={(event) => {
                setCursor(undefined);
                setAdminId(event.target.value);
              }}
            >
              <option value="">{t('admin.grants.admin_any')}</option>
              {admins.map((admin) => (
                <option key={admin.id} value={admin.id}>
                  {admin.display_name}
                </option>
              ))}
            </Select>
          </label>
        ) : null}
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.grants.status_filter')}
          <Select
            value={status}
            frameClassName="w-44"
            data-testid="grants.status"
            onChange={(event) => {
              setCursor(undefined);
              setStatus(event.target.value as GrantStatus | 'any');
            }}
          >
            <option value="any">{t('admin.grants.status_any')}</option>
            <option value="live">{t('admin.grants.status_live')}</option>
            <option value="expired">{t('admin.grants.status_expired')}</option>
            <option value="revoked">{t('admin.grants.status_revoked')}</option>
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.grants.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState title={t('admin.grants.empty')} />
      ) : (
        <DataTable
          caption={t('admin.grants.caption')}
          columns={columns}
          rows={rows}
          getRowId={(grant) => grant.id}
          getRowLabel={(grant) =>
            `${adminName(grant.admin_id, names)} · ${roleName.get(grant.role_id) ?? grant.role_key}`
          }
          rowActions={(grant) =>
            grant.admin_id === me?.admin.id ? (
              <span className="text-body-sm text-fg-2" data-testid="grants.own">
                {t('admin.grants.own')}
              </span>
            ) : null
          }
          labels={dataTableLabels<Grant>(GRANTS_PAGE_SIZE)}
          data-testid="grants.table"
          {...(page && (page.next_cursor || page.prev_cursor)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: page.prev_cursor !== null,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursor(page.prev_cursor ?? undefined),
                  onNext: () => setCursor(page.next_cursor ?? undefined),
                },
              }
            : {})}
        />
      )}
    </>
  );
}
