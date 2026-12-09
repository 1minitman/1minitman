import { SegmentedControl, cn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import {
  matrixQuery,
  permissionsQuery,
  useAdminNames,
  useRoleRequests,
} from '../access/rbac-queries';
import { LoadFailed, Loading, PendingNotice, accessCrumbs } from '../access/rbac-ui';
import { t } from '../lib/i18n';
import {
  domainName,
  groupByDomain,
  permissionChange,
  shortId,
  sortRoles,
  type Approval,
  type MatrixRole,
} from '../lib/rbac';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A05 `/access/matrix` (MOD-01-ADM-03a), board A05e. Every live role against the
// permissions of one domain; a square is filled when the role has the permission, and dashed
// while a request to change it waits for approval. Below 1024 px the matrix becomes one card per
// role (GAP-MOD01-40). Editing custom roles comes with MOD-01-ADM-03b; CSV export has no server
// operation yet (GAP-MOD01-42).
export const Route = createFileRoute('/access/matrix')({ component: Matrix });

/** For each role, the permissions its waiting requests add and remove, and the request. */
const pendingByRole = (requests: readonly Approval[]) => {
  const pending = new Map<
    string,
    { added: Set<string>; removed: Set<string>; request: Approval }
  >();
  for (const request of requests) {
    if (
      request.status !== 'pending' ||
      request.action !== 'role.permissions.set' ||
      request.target_id === null
    ) {
      continue;
    }
    const { added, removed } = permissionChange(request);
    pending.set(request.target_id, { added: new Set(added), removed: new Set(removed), request });
  }
  return pending;
};

function Matrix() {
  const matrix = useQuery(matrixQuery);
  const catalogue = useQuery(permissionsQuery);
  const requests = useRoleRequests();
  const { names } = useAdminNames();
  const wide = useMediaQuery('(min-width: 1024px)');
  const groups = useMemo(() => groupByDomain(catalogue.data?.items ?? []), [catalogue.data]);
  const [chosen, setDomain] = useState<string>();
  const domain = chosen ?? groups[0]?.domain ?? '';

  const header = (
    <PageHeader
      title={t('admin.matrix.title')}
      description={t('admin.matrix.description')}
      crumbs={accessCrumbs({ label: t('admin.matrix.title') })}
    />
  );
  if (matrix.isPending || catalogue.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  if (matrix.isError || catalogue.isError) {
    return (
      <>
        {header}
        <LoadFailed
          title={t('admin.matrix.load_failed')}
          error={matrix.error ?? catalogue.error}
          onRetry={() => {
            void matrix.refetch();
            void catalogue.refetch();
          }}
        />
      </>
    );
  }

  const roles = sortRoles(matrix.data.roles.filter((role) => role.archived_at === null));
  const held = new Map(roles.map((role) => [role.id, new Set(role.permissions)]));
  const pending = pendingByRole(requests);
  const rows = groups.find((group) => group.domain === domain)?.items ?? [];
  const area = domainName(domain);

  const cellLabel = (description: string, key: string, role: MatrixRole) => {
    const has = held.get(role.id)?.has(key) ?? false;
    const change = pending.get(role.id);
    const values = { permission: description, role: role.name };
    if (change?.added.has(key)) {
      return {
        state: 'adding' as const,
        label: t('admin.matrix.cell_adding', { ...values, id: shortId(change.request.id) }),
      };
    }
    if (change?.removed.has(key)) {
      return {
        state: 'removing' as const,
        label: t('admin.matrix.cell_removing', { ...values, id: shortId(change.request.id) }),
      };
    }
    return has
      ? { state: 'granted' as const, label: t('admin.matrix.cell_granted', values) }
      : { state: 'not' as const, label: t('admin.matrix.cell_not_granted', values) };
  };

  return (
    <>
      {header}
      {[...pending.entries()].map(([roleId, change]) => {
        const role = roles.find((item) => item.id === roleId);
        return role ? (
          <div key={change.request.id} className="mb-4">
            <PendingNotice request={change.request} roleName={role.name} names={names} />
          </div>
        ) : null;
      })}
      <SegmentedControl
        label={t('admin.permissions.area_label')}
        options={groups.map((group) => ({ value: group.domain, label: domainName(group.domain) }))}
        value={domain}
        onChange={setDomain}
        className="mb-3 flex-wrap"
        data-testid="matrix.area"
      />
      <p id="matrix-legend" className="mb-3 text-body-sm text-fg-2">
        {t('admin.matrix.legend')}
      </p>
      {wide ? (
        <div className="overflow-auto rounded-sm border border-border bg-bg">
          <div
            role="table"
            aria-label={t('admin.matrix.table_label', { area })}
            aria-describedby="matrix-legend"
            className="grid text-body-sm"
            style={{ gridTemplateColumns: `minmax(220px,1fr) repeat(${roles.length}, 64px)` }}
            data-testid="matrix.table"
          >
            <div role="row" className="contents">
              <div
                role="columnheader"
                className="sticky top-0 left-0 z-20 flex min-h-13 items-end border-b border-border-strong bg-bg px-3 pb-2.5 text-caption font-bold text-fg-2"
              >
                {t('admin.matrix.column_permission')}
              </div>
              {roles.map((role) => (
                <div
                  key={role.id}
                  role="columnheader"
                  title={role.name}
                  className="sticky top-0 z-10 flex min-h-13 items-end justify-center border-b border-border-strong bg-bg px-1 pb-2.5 text-center text-caption leading-tight font-bold text-fg-2"
                >
                  <Link
                    to="/access/roles/$roleId"
                    params={{ roleId: role.id }}
                    className="underline"
                  >
                    {role.name}
                  </Link>
                </div>
              ))}
            </div>
            {rows.map((item) => (
              <div key={item.key} role="row" className="contents">
                <div
                  role="rowheader"
                  title={item.key}
                  className="sticky left-0 z-10 flex min-h-11 items-center border-b border-border bg-bg py-2 pr-3 pl-3 font-bold"
                >
                  {item.description}
                </div>
                {roles.map((role) => {
                  const cell = cellLabel(item.description, item.key, role);
                  return (
                    <div
                      key={role.id}
                      role="cell"
                      className="flex items-center justify-center border-b border-border"
                    >
                      <span
                        role="img"
                        aria-label={cell.label}
                        data-state={cell.state}
                        className={cn(
                          'size-4.5 rounded-sm border-2 border-border-strong',
                          (cell.state === 'granted' || cell.state === 'removing') &&
                            'border-fg bg-fg',
                          (cell.state === 'adding' || cell.state === 'removing') && 'border-dashed',
                          cell.state === 'removing' && 'bg-transparent',
                        )}
                      />
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <>
          <p className="mb-3 text-body-sm text-fg-2">{t('admin.rbac.full_matrix_larger')}</p>
          <ul
            aria-label={t('admin.matrix.cards_label', { area })}
            className="flex flex-col gap-3"
            data-testid="matrix.cards"
          >
            {roles.map((role) => {
              const has = rows.filter((item) => held.get(role.id)?.has(item.key));
              return (
                <li key={role.id} className="rounded-sm border border-border p-4">
                  <h2 className="flex items-center gap-2 font-bold">
                    <Link
                      to="/access/roles/$roleId"
                      params={{ roleId: role.id }}
                      className="underline"
                    >
                      {role.name}
                    </Link>
                    <span className="rounded-sm bg-sunken px-1.5 text-caption font-bold">
                      {has.length}
                    </span>
                  </h2>
                  {has.length === 0 ? (
                    <p className="mt-1 text-body-sm text-fg-2">{t('admin.matrix.role_none')}</p>
                  ) : (
                    <ul className="mt-2 list-disc pl-5 text-body-sm">
                      {has.map((item) => (
                        <li key={item.key} title={item.key}>
                          {item.description}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}
