import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  SegmentedControl,
  Select,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useAdminNames, useRoleRequests, rolesQuery } from '../access/rbac-queries';
import {
  LifecycleDialog,
  RoleActionButtons,
  useCanManage,
  useLifecycleDialog,
} from '../access/role-actions';
import {
  LoadFailed,
  Loading,
  RoleStatusBadge,
  RoleTypeBadge,
  PendingNotice,
  SentNotices,
  useSent,
} from '../access/rbac-ui';
import { formatDay } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  filterRoles,
  holdersText,
  sortRoles,
  type Role,
  type RoleStatus,
  type RoleType,
} from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A05 `/access/roles` (MOD-01-ADM-03a), board A05a. Every role, system first, with
// its permission and holder counts; search by name or key, filter by type and status in the page
// (the list is small and comes whole). Requests waiting on a role show above the table. With
// `roles.manage` (MOD-01-ADM-03b): "New role", and per row copy, edit, retire or restore.
export const Route = createFileRoute('/access/roles/')({ component: Roles });

const TYPES: readonly RoleType[] = ['all', 'system', 'custom'];

function Roles() {
  const query = useQuery(rolesQuery);
  const { requests, onlyMine } = useRoleRequests();
  const { names } = useAdminNames();
  const [search, setSearch] = useState('');
  const [type, setType] = useState<RoleType>('all');
  const [status, setStatus] = useState<RoleStatus>('any');
  const canManage = useCanManage();
  const lifecycle = useLifecycleDialog();
  const { sent, add } = useSent();

  const roles = useMemo(() => sortRoles(query.data?.items ?? []), [query.data]);
  const rows = useMemo(
    () => filterRoles(roles, { search, type, status }),
    [roles, search, type, status],
  );
  const roleById = new Map(roles.map((role) => [role.id, role]));
  const waiting = requests.filter(
    (request) =>
      request.status === 'pending' &&
      request.target_type === 'admin_role' &&
      request.target_id !== null &&
      roleById.has(request.target_id),
  );

  const columns: DataTableColumn<Role>[] = [
    {
      id: 'role',
      header: t('admin.roles.column_role'),
      priority: true,
      cell: (role) => (
        <Link
          to="/access/roles/$roleId"
          params={{ roleId: role.id }}
          title={role.key}
          className="font-bold underline"
          data-testid="roles.open"
        >
          {role.name}
        </Link>
      ),
    },
    {
      id: 'type',
      header: t('admin.roles.column_type'),
      priority: true,
      cell: (role) => <RoleTypeBadge isSystem={role.is_system} />,
    },
    {
      id: 'permissions',
      header: t('admin.roles.column_permissions'),
      numeric: true,
      cell: (role) => role.permission_count,
    },
    {
      id: 'holders',
      header: t('admin.roles.column_holders'),
      numeric: true,
      priority: true,
      cell: holdersText,
    },
    {
      id: 'updated',
      header: t('admin.roles.column_updated'),
      cell: (role) => <span className="text-fg-2">{formatDay(role.updated_at)}</span>,
    },
    {
      id: 'status',
      header: t('admin.roles.column_status'),
      priority: true,
      cell: (role) => <RoleStatusBadge retired={role.archived_at !== null} />,
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.roles.title')}
        description={t('admin.roles.description')}
        actions={
          <span className="flex flex-wrap gap-2">
            {canManage ? (
              <Button asChild>
                <Link to="/access/roles/new" data-testid="roles.new">
                  {t('admin.roles.new')}
                </Link>
              </Button>
            ) : null}
            <Button asChild variant="secondary">
              <Link to="/access/permissions" data-testid="roles.permissions">
                {t('admin.roles.permissions_link')}
              </Link>
            </Button>
            <Button asChild variant="secondary">
              <Link to="/access/grants" data-testid="roles.grants">
                {t('admin.roles.grants_link')}
              </Link>
            </Button>
            <Button asChild variant="secondary">
              <Link to="/access/matrix" data-testid="roles.matrix">
                {t('admin.roles.matrix_link')}
              </Link>
            </Button>
          </span>
        }
      />

      <SentNotices sent={sent} />
      <LifecycleDialog target={lifecycle.target} onClose={lifecycle.close} onSent={add} />
      {waiting.length > 0 ? (
        <div className="mb-4 flex flex-col gap-2">
          {waiting.map((request) => (
            <PendingNotice
              key={request.id}
              request={request}
              roleName={roleById.get(request.target_id ?? '')?.name ?? ''}
              names={names}
              onlyMine={onlyMine}
            />
          ))}
        </div>
      ) : null}

      <div
        role="search"
        aria-label={t('admin.roles.filter_label')}
        className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2"
      >
        <TextInput
          type="search"
          aria-label={t('admin.roles.search_label')}
          placeholder={t('admin.roles.search_placeholder')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          leading={<Search aria-hidden focusable={false} className="size-4" />}
          frameClassName="w-72"
          data-testid="roles.search"
        />
        <SegmentedControl
          label={t('admin.roles.type_label')}
          options={TYPES.map((value) => ({
            value,
            label: t(
              value === 'all'
                ? 'admin.roles.type_all'
                : value === 'system'
                  ? 'admin.rbac.system'
                  : 'admin.rbac.custom',
            ),
          }))}
          value={type}
          onChange={setType}
          data-testid="roles.type"
        />
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.roles.status_label')}
          <Select
            value={status}
            frameClassName="w-44"
            data-testid="roles.status"
            onChange={(event) => setStatus(event.target.value as RoleStatus)}
          >
            <option value="any">{t('admin.roles.status_any')}</option>
            <option value="active">{t('admin.rbac.active')}</option>
            <option value="retired">{t('admin.rbac.retired')}</option>
          </Select>
        </label>
      </div>

      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.roles.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState title={t('admin.roles.no_match')} />
      ) : (
        <DataTable
          caption={t('admin.roles.caption', { count: rows.length })}
          columns={columns}
          rows={rows}
          getRowId={(role) => role.id}
          getRowLabel={(role) => role.name}
          rowActions={
            canManage
              ? (role) => (
                  <RoleActionButtons
                    role={role}
                    onLifecycle={lifecycle.open}
                    testIdPrefix="roles"
                  />
                )
              : undefined
          }
          labels={dataTableLabels<Role>(rows.length)}
          data-testid="roles.table"
        />
      )}
      {query.isSuccess && roles.every((role) => role.is_system) ? (
        <Notice className="mt-4" title={t('admin.roles.no_custom')} />
      ) : null}
    </>
  );
}
