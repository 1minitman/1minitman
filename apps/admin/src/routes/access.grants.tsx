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
import { GrantDialog, GrantDrawer, useGrantDialog } from '../access/grant-actions';
import { useCanManage } from '../access/role-actions';
import { LoadFailed, Loading, SentNotices, accessCrumbs, useSent } from '../access/rbac-ui';
import { formatDay } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { adminName, grantActions, scopeText, type Grant } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';
import { usePageCursor } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A05 `/access/grants` (MOD-01-ADM-03a), board A05f. Every grant, newest first, by
// admin and status (the filters the API serves). The admin's own grants say so instead of
// offering actions (rule 28). With `roles.manage` (MOD-01-ADM-03b): "Grant a role" (with
// `admins.read`, to choose the admin), and Revoke or Extend on someone else's grant.
// `?grant=<role id>` opens the drawer with that role chosen ("Grant to an admin" on a role).
interface GrantsSearch {
  grant?: string;
}

export const Route = createFileRoute('/access/grants')({
  validateSearch: (search: Record<string, unknown>): GrantsSearch =>
    typeof search.grant === 'string' ? { grant: search.grant } : {},
  component: Grants,
});

function Grants() {
  const { me } = useHolds();
  const { grant: grantRole } = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const canManage = useCanManage();
  const [drawer, setDrawer] = useState(grantRole !== undefined);
  const dialog = useGrantDialog();
  const { sent, add } = useSent();
  const { names, admins, allowed: namesAllowed } = useAdminNames();
  const roles = useQuery(rolesQuery);
  const [status, setStatus] = useState<GrantStatus | 'any'>('any');
  const [adminId, setAdminId] = useState('');
  const [cursor, setCursor] = usePageCursor({ status, adminId });
  const query = useQuery({
    ...grantsQuery({
      ...(status === 'any' ? {} : { status }),
      ...(adminId ? { admin_id: adminId } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const { names: cities } = useCityNames(rows.some((grant) => grant.scope_kind === 'city'));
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
        actions={
          canManage && namesAllowed ? (
            <Button onClick={() => setDrawer(true)} data-testid="grants.new">
              {t('admin.grant.title')}
            </Button>
          ) : undefined
        }
      />
      <SentNotices sent={sent} />
      <GrantDrawer
        open={drawer}
        roleId={grantRole}
        onClose={() => {
          setDrawer(false);
          if (grantRole !== undefined) void navigate({ search: {}, replace: true });
        }}
      />
      <GrantDialog target={dialog.target} onClose={dialog.close} onSent={add} />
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
          rowActions={(grant) => {
            if (grant.admin_id === me?.admin.id) {
              return (
                <span className="text-body-sm text-fg-2" data-testid="grants.own">
                  {t('admin.grants.own')}
                </span>
              );
            }
            if (!canManage) return null;
            const who = adminName(grant.admin_id, names);
            const role = roleName.get(grant.role_id) ?? grant.role_key;
            return (
              <span className="flex gap-1">
                {grantActions(grant, me?.admin.id).map((action) => (
                  <Button
                    key={action}
                    variant="ghost"
                    size="compact"
                    aria-label={t(
                      action === 'extend'
                        ? 'admin.grants.extend_label'
                        : 'admin.grants.revoke_label',
                      { role, admin: who },
                    )}
                    onClick={() => dialog.open({ grant, action, who, role })}
                    data-testid={`grants.${action}`}
                  >
                    {t(action === 'extend' ? 'admin.grants.extend' : 'admin.grants.revoke')}
                  </Button>
                ))}
              </span>
            );
          }}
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
