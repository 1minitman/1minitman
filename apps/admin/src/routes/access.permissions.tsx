import {
  DataTable,
  EmptyState,
  SegmentedControl,
  Select,
  StatusBadge,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { matrixQuery, permissionsQuery } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  domainName,
  groupByDomain,
  limitText,
  rolesByPermission,
  type MatrixRole,
  type Permission,
} from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A05 `/access/permissions` (MOD-01-ADM-03a), board A05d. The catalogue, one domain
// at a time: each permission's flags, the scopes a grant of it may have, and the live roles that
// hold it (from the matrix). Search by description or key; filter by approval and sensitivity.
export const Route = createFileRoute('/access/permissions')({ component: Permissions });

type Flag = 'any' | 'yes' | 'no';
const matches = (flag: Flag, value: boolean) => flag === 'any' || value === (flag === 'yes');

function Permissions() {
  const catalogue = useQuery(permissionsQuery);
  const matrix = useQuery(matrixQuery);
  const groups = useMemo(() => groupByDomain(catalogue.data?.items ?? []), [catalogue.data]);
  const holders = useMemo(
    () => (matrix.data ? rolesByPermission(matrix.data) : new Map<string, MatrixRole[]>()),
    [matrix.data],
  );
  const [chosen, setDomain] = useState<string>();
  const [search, setSearch] = useState('');
  const [approval, setApproval] = useState<Flag>('any');
  const [sensitive, setSensitive] = useState<Flag>('any');
  const domain = chosen ?? groups[0]?.domain ?? '';

  const needle = search.trim().toLowerCase();
  const rows = (groups.find((group) => group.domain === domain)?.items ?? []).filter(
    (item) =>
      (needle === '' ||
        item.description.toLowerCase().includes(needle) ||
        item.key.includes(needle)) &&
      matches(approval, item.requires_approval) &&
      matches(sensitive, item.is_sensitive),
  );

  const yesNo = (value: boolean) => (value ? t('admin.permissions.yes') : t('admin.rbac.none'));
  const columns: DataTableColumn<Permission>[] = [
    {
      id: 'permission',
      header: t('admin.permissions.column_permission'),
      priority: true,
      cell: (item) => (
        <span className="font-bold" title={item.key}>
          {item.description}
        </span>
      ),
    },
    {
      id: 'sensitive',
      header: t('admin.permissions.column_sensitive'),
      priority: true,
      cell: (item) => yesNo(item.is_sensitive),
    },
    {
      id: 'reason',
      header: t('admin.permissions.column_reason'),
      cell: (item) => yesNo(item.requires_reason),
    },
    {
      id: 'approval',
      header: t('admin.permissions.column_approval'),
      priority: true,
      cell: (item) => yesNo(item.requires_approval),
    },
    {
      id: 'reauth',
      header: t('admin.permissions.column_reauth'),
      cell: (item) => yesNo(item.requires_reauth),
    },
    {
      id: 'limit',
      header: t('admin.permissions.column_limit'),
      cell: (item) => limitText(item.allowed_scopes),
    },
    {
      id: 'roles',
      header: t('admin.permissions.column_roles'),
      cell: (item) => {
        const roles = holders.get(item.key) ?? [];
        if (roles.length === 0) return t('admin.rbac.none');
        return roles.map((role, index) => (
          <Fragment key={role.id}>
            {index > 0 ? ', ' : null}
            <Link to="/access/roles/$roleId" params={{ roleId: role.id }} className="underline">
              {role.name}
            </Link>
          </Fragment>
        ));
      },
    },
  ];

  const filterSelect = (
    label: string,
    value: Flag,
    onChange: (value: Flag) => void,
    testId: string,
  ) => (
    <label className="inline-flex items-center gap-2 text-body-sm font-bold">
      {label}
      <Select
        value={value}
        frameClassName="w-32"
        data-testid={testId}
        onChange={(event) => onChange(event.target.value as Flag)}
      >
        <option value="any">{t('admin.permissions.any')}</option>
        <option value="yes">{t('admin.permissions.yes')}</option>
        <option value="no">{t('admin.permissions.no')}</option>
      </Select>
    </label>
  );

  return (
    <>
      <PageHeader
        title={t('admin.permissions.title')}
        description={t('admin.permissions.description')}
        crumbs={accessCrumbs({ label: t('admin.permissions.title') })}
        actions={<StatusBadge form="soft">{t('admin.rbac.read_only')}</StatusBadge>}
      />
      {catalogue.isPending ? (
        <Loading />
      ) : catalogue.isError ? (
        <LoadFailed
          title={t('admin.permissions.load_failed')}
          error={catalogue.error}
          onRetry={() => void catalogue.refetch()}
        />
      ) : (
        <>
          <SegmentedControl
            label={t('admin.permissions.area_label')}
            options={groups.map((group) => ({
              value: group.domain,
              label: domainName(group.domain),
            }))}
            value={domain}
            onChange={setDomain}
            className="mb-3 flex-wrap"
            data-testid="permissions.area"
          />
          <div
            role="search"
            aria-label={t('admin.permissions.filter_label')}
            className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2"
          >
            <TextInput
              type="search"
              aria-label={t('admin.permissions.search')}
              placeholder={t('admin.permissions.search')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              leading={<Search aria-hidden focusable={false} className="size-4" />}
              frameClassName="w-72"
              data-testid="permissions.search"
            />
            {filterSelect(
              t('admin.permissions.approval_filter'),
              approval,
              setApproval,
              'permissions.approval',
            )}
            {filterSelect(
              t('admin.permissions.sensitive_filter'),
              sensitive,
              setSensitive,
              'permissions.sensitive',
            )}
            <span className="ml-auto text-body-sm text-fg-2">
              {t('admin.permissions.total', { count: catalogue.data.items.length })}
            </span>
          </div>
          {rows.length === 0 ? (
            <EmptyState title={t('admin.permissions.no_match')} />
          ) : (
            <DataTable
              caption={t('admin.permissions.caption', {
                area: domainName(domain),
                count: rows.length,
                sensitive: rows.filter((item) => item.is_sensitive).length,
              })}
              columns={columns}
              rows={rows}
              getRowId={(item) => item.key}
              getRowLabel={(item) => item.description}
              labels={dataTableLabels<Permission>(rows.length)}
              data-testid="permissions.table"
            />
          )}
        </>
      )}
    </>
  );
}
