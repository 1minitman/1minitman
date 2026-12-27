import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  grantsQuery,
  permissionsQuery,
  roleHistoryQuery,
  roleQuery,
  useAdminNames,
  useCityNames,
  useRoleRequests,
} from '../access/rbac-queries';
import {
  LifecycleDialog,
  RoleActionButtons,
  useCanManage,
  useLifecycleDialog,
} from '../access/role-actions';
import {
  LoadFailed,
  Loading,
  PermissionFlags,
  RoleRequestBanners,
  SentNotices,
  useSent,
} from '../access/rbac-ui';
import { formatDay, formatDayTime } from '../auth/format';
import { reasonPreview } from '../lib/approvals';
import { auditTime } from '../lib/audit';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  adminName,
  domainName,
  groupByDomain,
  scopeText,
  type Grant,
  type Permission,
} from '../lib/rbac';
import { historyLine, namesCity } from '../lib/role-history';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A05 `/access/roles/:id` (MOD-01-ADM-03a), boards A05b and, below 600 px, A05g.
// The role's permissions grouped by domain with their flags, and its holders: live grants, then
// ended ones; and its history (P-0321), the audit rows of `GET /roles/{role_id}/history`
// (TRX-183) under `roles.read`, which the shell already requires to open the page. With
// `roles.manage` (MOD-01-ADM-03b): copy, edit, retire or restore, and "Grant to an admin".
export const Route = createFileRoute('/access/roles/$roleId')({ component: RoleDetail });

type Tab = 'permissions' | 'holders' | 'history';
const TABS: readonly Tab[] = ['permissions', 'holders', 'history'];
const TAB_LABEL: Record<Tab, MessageKey> = {
  permissions: 'admin.role.tab_permissions',
  holders: 'admin.role.tab_holders',
  history: 'admin.role.tab_history',
};

function RoleDetail() {
  const { roleId } = Route.useParams();
  const phone = useMediaQuery('(max-width: 599px)');
  const role = useQuery(roleQuery(roleId));
  const catalogue = useQuery(permissionsQuery);
  const { requests, onlyMine } = useRoleRequests();
  const { names } = useAdminNames();
  const canManage = useCanManage();
  const lifecycle = useLifecycleDialog();
  const { sent, add } = useSent();

  if (role.isPending || catalogue.isPending) return <Loading />;
  if (role.isError || catalogue.isError) {
    return (
      <LoadFailed
        title={t('admin.role.load_failed')}
        error={role.error ?? catalogue.error}
        onRetry={() => {
          void role.refetch();
          void catalogue.refetch();
        }}
      />
    );
  }

  const byKey = new Map(catalogue.data.items.map((item) => [item.key, item]));
  const held = role.data.permissions.map(
    (item): Permission =>
      byKey.get(item.key) ?? {
        key: item.key,
        domain: '',
        description: item.key,
        is_sensitive: false,
        requires_reason: false,
        requires_approval: false,
        requires_reauth: false,
        allowed_scopes: item.allowed_scopes,
        depends_on: [],
      },
  );
  const groups = groupByDomain(held);
  const count = held.length;
  const holders = role.data.holders;

  if (phone) {
    return (
      <section className="flex flex-col gap-3" data-testid="role.phone">
        <Link
          to="/access/roles"
          className="inline-flex min-h-11 items-center gap-1 font-bold underline"
          data-testid="role.back"
        >
          <ChevronLeft aria-hidden focusable={false} className="size-4" />
          {t('admin.role.back')}
        </Link>
        {/* P-1080 (TRX-856): focusable like PageHeader's h1, so the shell's move to the new
            page's heading lands here and not on <main>. */}
        <h1 tabIndex={-1} className="flex flex-wrap items-center gap-2 text-title outline-none">
          {role.data.name}
          <StatusBadge form="soft">{t('admin.rbac.read_only')}</StatusBadge>
        </h1>
        <p className="text-body-sm text-fg-2">
          {t('admin.role.summary_mobile', { count, holders })}
        </p>
        {groups.map((group) => (
          <div key={group.domain} className="rounded-sm border border-border p-4">
            <h2 className="flex items-center gap-2 font-bold">
              {domainName(group.domain)}
              <span className="rounded-sm bg-sunken px-1.5 text-caption font-bold">
                {group.items.length}
              </span>
            </h2>
            <ul className="mt-2 list-disc pl-5 text-body-sm">
              {group.items.map((item) => (
                <li key={item.key} title={item.key}>
                  {item.description}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
    );
  }

  return (
    <>
      <PageHeader
        title={role.data.name}
        description={
          <span className="flex flex-col gap-2">
            <span>
              <StatusBadge form="soft">
                {t(role.data.is_system ? 'admin.role.system_badge' : 'admin.role.custom_badge')}
              </StatusBadge>
            </span>
            <span>
              {t('admin.role.summary', {
                description: role.data.description,
                count,
                holders,
              })}
            </span>
          </span>
        }
        actions={
          canManage ? (
            <RoleActionButtons role={role.data} onLifecycle={lifecycle.open} testIdPrefix="role" />
          ) : undefined
        }
      />
      <SentNotices sent={sent} />
      <LifecycleDialog target={lifecycle.target} onClose={lifecycle.close} onSent={add} />
      <RoleRequestBanners
        requests={requests}
        roleId={roleId}
        roleName={role.data.name}
        names={names}
        onlyMine={onlyMine}
      />
      {role.data.is_system ? (
        <Notice className="mb-4" title={t('admin.role.system_note')} />
      ) : role.data.archived_at !== null ? (
        <Notice className="mb-4" title={t('admin.role.retired_note')} />
      ) : null}
      <RoleTabs
        permissions={
          groups.length === 0 ? (
            <EmptyState title={t('admin.role.no_permissions')} />
          ) : (
            <div className="grid gap-x-10 lg:grid-cols-2" data-testid="role.permissions">
              {groups.map((group) => (
                <section key={group.domain} aria-label={domainName(group.domain)}>
                  <h2 className="flex items-center gap-2 pt-4 pb-1.5 text-body font-bold">
                    {domainName(group.domain)}
                    <span className="rounded-sm bg-sunken px-1.5 text-caption font-bold">
                      {group.items.length}
                    </span>
                  </h2>
                  <ul>
                    {group.items.map((item) => (
                      <li
                        key={item.key}
                        className="flex items-center justify-between gap-3 border-b border-border py-2.5"
                      >
                        <span className="font-bold" title={item.key}>
                          {item.description}
                        </span>
                        <PermissionFlags permission={item} />
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )
        }
        holders={
          <Holders
            roleId={roleId}
            names={names}
            canGrant={canManage && role.data.archived_at === null}
          />
        }
        history={<History roleId={roleId} names={names} />}
      />
    </>
  );
}

/** The Permissions, Holders and History tabs, with arrow keys between them (WAI-ARIA tabs). */
function RoleTabs({
  permissions,
  holders,
  history,
}: {
  permissions: ReactNode;
  holders: ReactNode;
  history: ReactNode;
}) {
  const [tab, setTab] = useState<Tab>('permissions');
  const id = useId();
  const panels: Record<Tab, ReactNode> = { permissions, holders, history };
  const refs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  const move = (event: KeyboardEvent) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length] ?? 'permissions';
    setTab(next);
    refs.current[next]?.focus();
  };
  return (
    <>
      <div
        role="tablist"
        aria-label={t('admin.role.tabs_label')}
        className="mt-6 flex gap-1 border-b border-border"
      >
        {TABS.map((value) => (
          <button
            key={value}
            ref={(element) => {
              refs.current[value] = element;
            }}
            type="button"
            role="tab"
            id={`${id}-${value}`}
            aria-selected={tab === value}
            aria-controls={`${id}-${value}-panel`}
            tabIndex={tab === value ? 0 : -1}
            onClick={() => setTab(value)}
            onKeyDown={move}
            data-testid={`role.tab-${value}`}
            className={`-mb-px h-11 border-b-[3px] px-3.5 text-body-sm font-bold ${
              tab === value ? 'border-fg text-fg' : 'border-transparent text-fg-2'
            }`}
          >
            {t(TAB_LABEL[value])}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${id}-${tab}-panel`}
        aria-labelledby={`${id}-${tab}`}
        className="pt-2"
      >
        {panels[tab]}
      </div>
    </>
  );
}

/**
 * The role's audit rows, newest first (board A-A05b): when, what, and who. The board draws no
 * pager, so more rows come as the console's "Show more" (as on Notifications). The "who" line
 * names the actor, and the approver when the row's request was approved (TRX-195).
 */
function History({ roleId, names }: { roleId: string; names: ReadonlyMap<string, string> }) {
  const pages = useInfiniteQuery(roleHistoryQuery(roleId));
  const entries = pages.data?.pages.flatMap((page) => page.items) ?? [];
  const { names: cities } = useCityNames(namesCity(entries));

  if (pages.isPending) return <Loading />;
  if (pages.isError && entries.length === 0) {
    return (
      <LoadFailed
        title={t('admin.role.history_load_failed')}
        error={pages.error}
        onRetry={() => void pages.refetch()}
      />
    );
  }
  if (entries.length === 0) {
    return (
      <div data-testid="role.history-empty">
        <EmptyState title={t('admin.role.history_none')} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4 pt-2" data-testid="role.history">
      <ol className="flex list-none flex-col gap-3.5" data-testid="role.history-list">
        {entries.map((entry) => {
          const line = historyLine(entry, { cities }, names);
          return (
            <li key={`${entry.created_at}/${entry.id}`} className="flex gap-4">
              <time
                dateTime={entry.created_at}
                title={auditTime(entry.created_at).utc}
                className="w-36 shrink-0 font-mono text-caption text-fg-2"
              >
                {formatDayTime(entry.created_at)}
              </time>
              <div className="min-w-0">
                <p className="font-bold">{line.what}</p>
                <p className="text-body-sm text-fg-2">{line.who}</p>
                {entry.reason ? (
                  <p className="text-body-sm text-fg-2" title={entry.reason}>
                    {t('admin.role.history_reason', { reason: reasonPreview(entry.reason) })}
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {pages.isFetchNextPageError ? (
        <LoadFailed
          title={t('admin.role.history_load_failed')}
          error={pages.error}
          onRetry={() => void pages.fetchNextPage()}
        />
      ) : null}
      {pages.hasNextPage && !pages.isFetchNextPageError ? (
        <div>
          <Button
            variant="secondary"
            size="compact"
            data-testid="role.history-more"
            disabled={pages.isFetchingNextPage}
            onClick={() => void pages.fetchNextPage()}
          >
            {t('admin.role.history_more')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Who holds the role now, then the grants that ended (expired or removed). */
function Holders({
  roleId,
  names,
  canGrant,
}: {
  roleId: string;
  names: ReadonlyMap<string, string>;
  canGrant: boolean;
}) {
  const live = useQuery(grantsQuery({ role_id: roleId, status: 'live' }));
  const expired = useQuery(grantsQuery({ role_id: roleId, status: 'expired' }));
  const revoked = useQuery(grantsQuery({ role_id: roleId, status: 'revoked' }));
  const all = [live, expired, revoked];
  const scoped = all.some((query) =>
    query.data?.items.some((grant) => grant.scope_kind === 'city'),
  );
  const { names: cities } = useCityNames(scoped);

  const failed = all.find((query) => query.isError);
  if (all.some((query) => query.isPending)) return <Loading />;
  if (failed) {
    return (
      <LoadFailed
        title={t('admin.role.load_failed')}
        error={failed.error}
        onRetry={() => all.forEach((query) => void query.refetch())}
      />
    );
  }

  const columns = (ended: boolean): DataTableColumn<Grant>[] => [
    {
      id: 'admin',
      header: t('admin.role.column_admin'),
      priority: true,
      cell: (grant) => <span className="font-bold">{adminName(grant.admin_id, names)}</span>,
    },
    {
      id: 'scope',
      header: t('admin.role.column_scope'),
      priority: true,
      cell: (grant) => scopeText(grant, { cities }),
    },
    {
      id: 'granted-by',
      header: t('admin.role.column_granted_by'),
      cell: (grant) =>
        grant.granted_by === null
          ? t('admin.rbac.granted_by_system')
          : adminName(grant.granted_by, names),
    },
    {
      id: 'since',
      header: t('admin.role.column_since'),
      cell: (grant) => formatDay(grant.granted_at),
    },
    ended
      ? {
          id: 'ended',
          header: t('admin.role.column_ended'),
          priority: true,
          cell: (grant) => formatDay(grant.revoked_at ?? grant.expires_at ?? grant.granted_at),
        }
      : {
          id: 'ends',
          header: t('admin.role.column_ends'),
          priority: true,
          cell: (grant) => (grant.expires_at ? formatDay(grant.expires_at) : t('admin.rbac.none')),
        },
  ];
  const holding = live.data?.items ?? [];
  const ended = [...(expired.data?.items ?? []), ...(revoked.data?.items ?? [])];
  const labels = dataTableLabels<Grant>(50);
  const label = (grant: Grant) => adminName(grant.admin_id, names);

  return (
    <div className="flex flex-col gap-6" data-testid="role.holders">
      {canGrant ? (
        <div className="flex justify-end">
          <Button asChild variant="secondary">
            <Link to="/access/grants" search={{ grant: roleId }} data-testid="role.grant">
              {t('admin.role.grant')}
            </Link>
          </Button>
        </div>
      ) : null}
      {holding.length === 0 ? (
        <EmptyState title={t('admin.role.holders_none')} />
      ) : (
        <DataTable
          caption={t('admin.role.holders_caption', { count: holding.length })}
          columns={columns(false)}
          rows={holding}
          getRowId={(grant) => grant.id}
          getRowLabel={label}
          labels={labels}
          data-testid="role.holders-live"
        />
      )}
      {ended.length > 0 ? (
        <section>
          <h3 className="mb-2 text-body font-bold">{t('admin.role.ended_title')}</h3>
          <DataTable
            caption={t('admin.role.ended_caption')}
            columns={columns(true)}
            rows={ended}
            getRowId={(grant) => grant.id}
            getRowLabel={label}
            labels={labels}
            data-testid="role.holders-ended"
          />
        </section>
      ) : null}
    </div>
  );
}
