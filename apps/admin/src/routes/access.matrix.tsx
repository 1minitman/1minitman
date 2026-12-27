import { Button, ConfirmDialog, Notice, SegmentedControl, cn, useToast } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { MatrixExportButton } from '../access/matrix-export';
import { useCanManage } from '../access/role-actions';
import {
  matrixQuery,
  permissionsQuery,
  useAdminNames,
  useHolds,
  useRoleRequests,
} from '../access/rbac-queries';
import {
  LoadFailed,
  Loading,
  PendingNotice,
  SentNotices,
  accessCrumbs,
  useSent,
} from '../access/rbac-ui';
import { refusalMessage, useRbacWrites, type RbacWrite } from '../access/rbac-writes';
import { t } from '../lib/i18n';
import {
  LIMITS,
  domainName,
  groupByDomain,
  heldRoleKeys,
  neededBy,
  permissionChange,
  setChange,
  shortId,
  sortRoles,
  togglePermission,
  type Approval,
  type MatrixRole,
} from '../lib/rbac';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A05 `/access/matrix` (MOD-01-ADM-03a), board A05e. Every live role against the
// permissions of one domain; a square is filled when the role has the permission, and dashed
// while a request to change it waits for approval. Below 1024 px the matrix becomes one card per
// role (GAP-MOD01-40). With `roles.manage` on a wide screen (MOD-01-ADM-03b), "Edit custom
// roles" turns the squares of live custom roles the admin does not hold into buttons, and sends
// one request per changed role. With `audit.export`, "Export CSV" asks for the matrix as an
// export job (MOD-01-ADM-followup-matrix-export, GAP-MOD01-42).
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
  const { requests, onlyMine } = useRoleRequests();
  const { names } = useAdminNames();
  const wide = useMediaQuery('(min-width: 1024px)');
  const groups = useMemo(() => groupByDomain(catalogue.data?.items ?? []), [catalogue.data]);
  const [chosen, setDomain] = useState<string>();
  const domain = chosen ?? groups[0]?.domain ?? '';
  const { me, holds } = useHolds();
  const canExport = holds('audit.export');
  const canManage = useCanManage() && wide;
  const [editing, setEditing] = useState(false);
  const [edits, setEdits] = useState<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const [asking, setAsking] = useState(false);
  const writes = useRbacWrites();
  const toast = useToast();
  const { sent, add } = useSent();

  const live = sortRoles((matrix.data?.roles ?? []).filter((role) => role.archived_at === null));
  const mine = heldRoleKeys(me?.roles);
  const editable = (role: MatrixRole) => !role.is_system && !mine.has(role.key);
  const changed = live.flatMap((role) => {
    const next = edits.get(role.id);
    if (!next) return [];
    const change = setChange(role.permissions, next);
    const count = change.added.length + change.removed.length;
    return count === 0 ? [] : [{ role, permissions: [...next].sort(), count }];
  });
  const total = changed.reduce((sum, item) => sum + item.count, 0);

  const stop = () => {
    setEditing(false);
    setEdits(new Map());
  };
  const editActions =
    canManage && live.some(editable) ? (
      editing ? (
        <>
          <Button variant="secondary" onClick={stop} data-testid="matrix.stop">
            {t('admin.matrix.stop_editing')}
          </Button>
          <Button
            aria-disabled={total === 0 || undefined}
            onClick={() => {
              if (total > 0) setAsking(true);
            }}
            data-testid="matrix.send"
          >
            {t('admin.matrix.send_changes', { count: total })}
          </Button>
        </>
      ) : (
        <Button onClick={() => setEditing(true)} data-testid="matrix.edit">
          {t('admin.matrix.edit')}
        </Button>
      )
    ) : null;
  const actions =
    canExport || editActions ? (
      <span className="flex flex-wrap gap-2">
        {canExport ? <MatrixExportButton /> : null}
        {editActions}
      </span>
    ) : undefined;

  const header = (
    <PageHeader
      title={t('admin.matrix.title')}
      description={t('admin.matrix.description')}
      crumbs={accessCrumbs({ label: t('admin.matrix.title') })}
      actions={actions}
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

  const roles = live;
  const held = new Map(roles.map((role) => [role.id, new Set(role.permissions)]));
  const current = (role: MatrixRole) => edits.get(role.id) ?? held.get(role.id) ?? new Set();
  const toggle = (role: MatrixRole, key: string) =>
    setEdits((before) =>
      new Map(before).set(role.id, togglePermission(current(role), key, catalogue.data.items)),
    );
  const send = (reason: string) => {
    const list: RbacWrite[] = changed.map((item) => ({
      op: 'permissions',
      roleId: item.role.id,
      body: { permissions: item.permissions, reason },
    }));
    writes.mutate(list, {
      onSuccess: (result) => {
        if (result.cancelled) return;
        setAsking(false);
        add(result.sent);
        // The roles whose requests went out leave the edit; a refused one stays as edited.
        const done = new Set(changed.slice(0, result.sent.length).map((item) => item.role.id));
        setEdits((before) => new Map([...before].filter(([id]) => !done.has(id))));
        if (result.failure !== undefined) {
          toast.show({ tone: 'error', message: refusalMessage(result.failure, 'permissions') });
        } else {
          setEditing(false);
        }
      },
    });
  };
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
      <SentNotices sent={sent} />
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => {
          if (!open && !writes.isPending) setAsking(false);
        }}
        title={t('admin.matrix.send_title')}
        description={t('admin.matrix.send_body', {
          roles: new Intl.ListFormat('en-GB').format(changed.map((item) => item.role.name)),
        })}
        note={t('admin.rbac.approval_note')}
        reason={{
          label: t('admin.sessions.reason'),
          requirement: t('admin.sessions.reason_requirement'),
          minLength: LIMITS.reason.min,
          maxLength: LIMITS.reason.max,
          tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
          tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
        }}
        labels={{ confirm: t('admin.rbac.send_for_approval'), cancel: t('admin.common.cancel') }}
        busy={writes.isPending}
        onConfirm={send}
      />
      {editing ? (
        <Notice live className="mb-4" title={t('admin.matrix.editing_title')}>
          <span data-testid="matrix.editing">
            {total === 0
              ? t('admin.matrix.editing_none')
              : t('admin.matrix.editing_changes', { count: total })}
          </span>
        </Notice>
      ) : null}
      {[...pending.entries()].map(([roleId, change]) => {
        const role = roles.find((item) => item.id === roleId);
        return role ? (
          <div key={change.request.id} className="mb-4">
            <PendingNotice
              request={change.request}
              roleName={role.name}
              names={names}
              onlyMine={onlyMine}
            />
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
                  if (editing && editable(role)) {
                    const now = current(role);
                    const on = now.has(item.key);
                    const was = held.get(role.id)?.has(item.key) ?? false;
                    const locked = on && neededBy(item.key, now, catalogue.data.items).length > 0;
                    const values = { permission: item.description, role: role.name };
                    const label = t(
                      on ? 'admin.matrix.cell_granted' : 'admin.matrix.cell_not_granted',
                      values,
                    );
                    return (
                      <div
                        key={role.id}
                        role="cell"
                        className="flex items-center justify-center border-b border-border bg-sunken"
                      >
                        <button
                          type="button"
                          aria-pressed={on}
                          aria-disabled={locked || undefined}
                          aria-label={
                            on === was ? label : t('admin.matrix.cell_changed', { label })
                          }
                          title={locked ? t('admin.matrix.cell_locked') : undefined}
                          onClick={() => {
                            if (!locked) toggle(role, item.key);
                          }}
                          data-state={on ? 'granted' : 'not'}
                          data-changed={on !== was || undefined}
                          className="flex size-9 items-center justify-center rounded-sm"
                        >
                          <span
                            aria-hidden
                            className={cn(
                              'size-4.5 rounded-sm border-2 border-border-strong',
                              on && 'border-fg bg-fg',
                              on !== was && 'outline-2 outline-offset-2 outline-fg outline-dashed',
                            )}
                          />
                        </button>
                      </div>
                    );
                  }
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
