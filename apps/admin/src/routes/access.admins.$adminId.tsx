import {
  Button,
  DataTable,
  EmptyState,
  KeyValueList,
  Notice,
  SegmentedControl,
  StatusBadge,
  type DataTableColumn,
  type KeyValueItem,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { AdminActions } from '../access/admin-actions';
import { ADMIN_SESSIONS_PAGE_SIZE, adminQuery, adminSessionsQuery } from '../access/admin-queries';
import { AUDIT_PAGE_SIZE, auditListQuery } from '../access/audit-queries';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, SentNotices, accessCrumbs, useSent } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  deviceText,
  methodText,
  placeText,
  sessionLabel,
  sessionStatusText,
} from '../auth/session-text';
import { needsStepUp, useStepUp } from '../auth/step-up';
import {
  ADMIN_TABS,
  activityRange,
  adminTabSearch,
  chipScope,
  factorKind,
  factorState,
  inviteState,
  lockText,
  mfaText,
  statusBadge,
  whenText,
  type AdminDetail,
  type AdminTab,
  type RoleChip,
} from '../lib/admins';
import { actionLabel, reasonPreview, targetLabel } from '../lib/approvals';
import { auditQuery, auditTime, rangeRefusal, type AuditEntry } from '../lib/audit';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { ApiError, problemOf } from '../lib/problem';
import { shortId } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';
import { usePageCursor } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A08 `/access/admins/:id` (MOD-01-ADM-06a), read only. Five tabs: the profile, the
// live roles, the sessions (A03's list for this admin, `admins.manage`), the last 30 days of the
// audit log (A07's list for this admin, `audit.read`) and the second factors and sign-in lock.
// Recovery codes show as a count only; no secret is served. The header holds the A08 writes
// (MOD-01-ADM-06b, `access/admin-actions.tsx`); none shows on your own account (rule 42).

export const Route = createFileRoute('/access/admins/$adminId')({
  validateSearch: adminTabSearch,
  component: AdminPage,
});

const TAB_LABEL: Record<AdminTab, MessageKey> = {
  profile: 'admin.admins.tab_profile',
  roles: 'admin.admins.tab_roles',
  sessions: 'admin.admins.tab_sessions',
  activity: 'admin.admins.tab_activity',
  security: 'admin.admins.tab_security',
};

function AdminPage() {
  const { adminId } = Route.useParams();
  const query = useQuery(adminQuery(adminId));
  const crumbs = accessCrumbs({ label: t('admin.admins.title'), to: '/access/admins' });

  if (query.isPending) {
    return (
      <>
        <PageHeader title={t('admin.admins.one_title')} crumbs={crumbs} />
        <Loading />
      </>
    );
  }
  if (query.isError) {
    const status = problemOf(query.error).status;
    return (
      <>
        <PageHeader title={t('admin.admins.one_title')} crumbs={crumbs} />
        {status === 404 || status === 422 ? (
          <div data-testid="admin.not-found">
            <Notice
              tone="info"
              title={t('admin.admins.not_found')}
              action={
                <Button asChild variant="ghost" size="compact">
                  <Link to="/access/admins" data-testid="admin.back">
                    {t('admin.admins.back')}
                  </Link>
                </Button>
              }
            />
          </div>
        ) : (
          <LoadFailed
            title={t('admin.admins.load_one_failed')}
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        )}
      </>
    );
  }
  return <AdminRecord admin={query.data} crumbs={crumbs} readAt={query.dataUpdatedAt} />;
}

function AdminRecord({
  admin,
  crumbs,
  readAt,
}: {
  admin: AdminDetail;
  crumbs: ReturnType<typeof accessCrumbs>;
  readAt: number;
}) {
  const navigate = Route.useNavigate();
  const tab = useValidSearch(Route).tab ?? 'profile';
  const badge = statusBadge(admin.status);
  const { sent, add } = useSent();
  return (
    <>
      <PageHeader
        title={admin.display_name}
        description={admin.full_name}
        crumbs={[...crumbs, { label: admin.display_name }]}
        actions={<AdminActions admin={admin} onSent={(request) => add([request])} />}
      />
      <SentNotices sent={sent} />
      <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="admin.badges">
        <StatusBadge tone={badge.tone} form={badge.form}>
          {badge.label}
        </StatusBadge>
        {admin.mfa.gap ? (
          <StatusBadge tone="error" form="soft">
            {mfaText(admin.mfa)}
          </StatusBadge>
        ) : null}
        {admin.lock.locked ? (
          <StatusBadge tone="warning" form="solid">
            {t('admin.admins.locked_badge')}
          </StatusBadge>
        ) : null}
      </div>
      {admin.mfa.gap ? (
        <div className="mb-4" data-testid="admin.mfa-banner">
          <Notice tone="error" title={t('admin.admins.one_mfa_gap_title')}>
            {t('admin.admins.one_mfa_gap_body')}
          </Notice>
        </div>
      ) : null}
      <div className="mb-4 overflow-x-auto">
        <SegmentedControl
          label={t('admin.admins.tabs_label')}
          options={ADMIN_TABS.map((value) => ({ value, label: t(TAB_LABEL[value]) }))}
          value={tab}
          data-testid="admin.tabs"
          onChange={(value) =>
            void navigate({ search: value === 'profile' ? {} : { tab: value }, replace: true })
          }
        />
      </div>
      <section aria-label={t(TAB_LABEL[tab])} data-testid={`admin.tab.${tab}`}>
        {tab === 'profile' ? <Profile admin={admin} readAt={readAt} /> : null}
        {tab === 'roles' ? <Roles roles={admin.roles} /> : null}
        {tab === 'sessions' ? <Sessions adminId={admin.id} /> : null}
        {tab === 'activity' ? <Activity adminId={admin.id} /> : null}
        {tab === 'security' ? <Security admin={admin} /> : null}
      </section>
    </>
  );
}

function Profile({ admin, readAt }: { admin: AdminDetail; readAt: number }) {
  const invite = inviteState(admin, readAt);
  const items: KeyValueItem[] = [
    { id: 'display', label: t('admin.admins.fact_display_name'), value: admin.display_name },
    { id: 'full', label: t('admin.admins.fact_full_name'), value: admin.full_name },
    { id: 'email', label: t('admin.admins.fact_email'), value: admin.email },
    { id: 'status', label: t('admin.admins.fact_status'), value: statusBadge(admin.status).label },
    { id: 'created', label: t('admin.admins.fact_created'), value: whenText(admin.created_at) },
    {
      id: 'invited-by',
      label: t('admin.admins.fact_invited_by'),
      value: admin.invited_by ? (
        <Link
          to="/access/admins/$adminId"
          params={{ adminId: admin.invited_by.id }}
          search={{}}
          className="underline"
        >
          {admin.invited_by.display_name}
        </Link>
      ) : (
        '—'
      ),
    },
    ...(invite
      ? [
          {
            id: 'invite',
            label: t('admin.admins.fact_invite'),
            value: (
              <span data-testid="admin.invite">
                {invite === 'expired'
                  ? t('admin.admins.invite_expired')
                  : t('admin.admins.invite_pending', { time: whenText(admin.invite_expires_at) })}
              </span>
            ),
          },
        ]
      : []),
    ...(admin.deactivated_at
      ? [
          {
            id: 'deactivated',
            label: t('admin.admins.fact_deactivated'),
            value: whenText(admin.deactivated_at),
          },
        ]
      : []),
    {
      id: 'last-login',
      label: t('admin.admins.fact_last_login'),
      value: whenText(admin.last_login_at),
    },
    {
      id: 'last-activity',
      label: t('admin.admins.fact_last_activity'),
      value: whenText(admin.last_activity_at),
    },
    {
      id: 'id',
      label: t('admin.admins.fact_id'),
      value: admin.id,
      code: true,
      copy: { value: admin.id, label: t('admin.admins.copy_id') },
    },
  ];
  return <KeyValueList items={items} />;
}

function Roles({ roles }: { roles: RoleChip[] }) {
  const columns: DataTableColumn<RoleChip>[] = [
    {
      id: 'role',
      header: t('admin.admins.column_role'),
      priority: true,
      cell: (role) => (
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-bold">{role.name}</span>
          {role.is_break_glass ? (
            <StatusBadge tone="warning" form="solid">
              {t('admin.admins.break_glass')}
            </StatusBadge>
          ) : null}
        </span>
      ),
    },
    { id: 'scope', header: t('admin.admins.column_scope'), cell: (role) => chipScope(role) },
    {
      id: 'expires',
      header: t('admin.admins.column_expires'),
      priority: true,
      cell: (role) =>
        role.expires_at ? formatDayTime(role.expires_at) : t('admin.admins.no_expiry'),
    },
  ];
  return (
    <>
      {roles.length === 0 ? (
        <EmptyState title={t('admin.admins.roles_empty')} />
      ) : (
        <DataTable
          caption={t('admin.admins.roles_caption')}
          columns={columns}
          rows={roles}
          getRowId={(role) => `${role.key}:${role.scope_kind}:${role.scope_value ?? ''}`}
          getRowLabel={(role) => role.name}
          labels={dataTableLabels<RoleChip>(roles.length)}
          data-testid="admin.roles"
        />
      )}
      <p className="mt-3">
        <Link
          to="/access/grants"
          className="text-body-sm underline"
          data-testid="admin.grants-link"
        >
          {t('admin.admins.grants_link')}
        </Link>
      </p>
    </>
  );
}

/** Says which permission a tab needs when the signed-in admin does not hold it. */
const NeedsPermission = ({ permission }: { permission: string }) => (
  <div data-testid="admin.tab-denied">
    <Notice tone="info" title={t('admin.admins.tab_needs_title')}>
      {t('admin.admins.tab_needs_body', { permission })}
    </Notice>
  </div>
);

function Sessions({ adminId }: { adminId: string }) {
  const { me, holds } = useHolds();
  const allowed = holds('admins.manage');
  const stepUp = useStepUp();
  const [cursor, setCursor] = usePageCursor(adminId);
  const query = useQuery({
    ...adminSessionsQuery(adminId, cursor),
    enabled: allowed,
    placeholderData: keepPreviousData,
  });
  if (!me) return <Loading />;
  if (!allowed) return <NeedsPermission permission="admins.manage" />;
  if (query.isError && needsStepUp(query.error)) {
    return (
      <Notice
        tone="warning"
        title={t('admin.sessions.gate_title')}
        action={
          <Button
            data-testid="admin.sessions-confirm"
            onClick={() =>
              void stepUp
                .confirm(t('admin.step_up.action_see_sessions'))
                .then(() => query.refetch())
                .catch(() => undefined)
            }
          >
            {t('admin.step_up.title')}
          </Button>
        }
      >
        {t('admin.sessions.gate_body')}
      </Notice>
    );
  }
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.sessions.load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  type Session = (typeof query.data.items)[number];
  const rows = query.data.items;
  const page = query.data;
  const columns: DataTableColumn<Session>[] = [
    {
      id: 'device',
      header: t('admin.sessions.column_device'),
      priority: true,
      cell: (session) => (
        <>
          <span className="font-bold">{deviceText(session)}</span>
          <span className="block text-body-sm text-fg-2">{methodText(session)}</span>
        </>
      ),
    },
    {
      id: 'last_active',
      header: t('admin.sessions.column_last_active'),
      cell: (session) => (
        <span className="whitespace-nowrap tabular-nums">
          {formatDayTime(session.last_seen_at)}
        </span>
      ),
    },
    {
      id: 'started',
      header: t('admin.sessions.column_started'),
      cell: (session) => (
        <span className="whitespace-nowrap text-fg-2 tabular-nums">
          {formatDayTime(session.created_at)}
        </span>
      ),
    },
    {
      id: 'network',
      header: t('admin.sessions.column_network'),
      cell: (session) => (
        <>
          <span className="font-code text-body-sm">
            {session.ip ?? t('admin.sessions.network_unknown')}
          </span>
          {placeText(session) ? (
            <span className="block text-body-sm text-fg-2">{placeText(session)}</span>
          ) : null}
        </>
      ),
    },
    {
      id: 'status',
      header: t('admin.sessions.column_status'),
      priority: true,
      cell: (session) => (
        <StatusBadge
          tone={session.status === 'live' ? 'success' : 'neutral'}
          form={session.status === 'idle' ? 'dashed' : 'soft'}
        >
          {sessionStatusText(session)}
        </StatusBadge>
      ),
    },
  ];
  return rows.length === 0 ? (
    <EmptyState title={t('admin.admins.sessions_empty')} />
  ) : (
    <DataTable
      caption={t('admin.admins.sessions_caption')}
      columns={columns}
      rows={rows}
      getRowId={(session) => session.id}
      getRowLabel={sessionLabel}
      labels={dataTableLabels<Session>(ADMIN_SESSIONS_PAGE_SIZE)}
      data-testid="admin.sessions"
      {...(page.next_cursor || page.prev_cursor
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
  );
}

function Activity({ adminId }: { adminId: string }) {
  const { me, holds } = useHolds();
  const allowed = holds('audit.read');
  // The window is counted from when the tab opened, so its pages stay one search.
  const [at] = useState(() => new Date());
  const [cursor, setCursor] = usePageCursor(adminId);
  const params = auditQuery(activityRange(at), { admin_id: adminId }, false);
  const query = useQuery({
    ...auditListQuery({ ...params, ...(cursor ? { cursor } : {}) }),
    enabled: allowed,
    placeholderData: keepPreviousData,
  });
  if (!me) return <Loading />;
  if (!allowed) return <NeedsPermission permission="audit.read" />;
  const refusal = query.error instanceof ApiError ? rangeRefusal(query.error.problem) : undefined;
  if (refusal) {
    return (
      <Notice live tone="warning" title={refusal}>
        {t('admin.audit.range_refused_body')}
      </Notice>
    );
  }
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <LoadFailed
        title={t('admin.audit.load_failed')}
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const rows = query.data.items;
  const page = query.data;
  const columns: DataTableColumn<AuditEntry>[] = [
    {
      id: 'time',
      header: t('admin.admins.column_time'),
      priority: true,
      cell: (entry) => {
        const time = auditTime(entry.created_at);
        return (
          <time
            dateTime={entry.created_at}
            title={time.utc}
            className="whitespace-nowrap tabular-nums"
          >
            {time.local}
          </time>
        );
      },
    },
    {
      id: 'action',
      header: t('admin.audit.column_action'),
      priority: true,
      cell: (entry) => (
        <span>
          <span className="font-bold">{actionLabel(entry.action)}</span>
          {actionLabel(entry.action) === entry.action ? null : (
            <span className="block font-mono text-caption text-fg-2">{entry.action}</span>
          )}
        </span>
      ),
    },
    {
      id: 'target',
      header: t('admin.audit.column_target'),
      cell: (entry) => (
        <span>
          {targetLabel(entry.target_type)}
          {entry.target_id ? (
            <span className="block font-mono text-caption text-fg-2">
              {shortId(entry.target_id)}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'reason',
      header: t('admin.audit.column_reason'),
      cell: (entry) => (
        <span className="text-fg-2">{entry.reason ? reasonPreview(entry.reason) : '—'}</span>
      ),
    },
  ];
  return (
    <>
      <p className="mb-3 text-body-sm text-fg-2">{t('admin.admins.activity_window')}</p>
      {rows.length === 0 ? (
        <EmptyState title={t('admin.admins.activity_empty')} />
      ) : (
        <DataTable
          caption={t('admin.admins.activity_caption')}
          columns={columns}
          rows={rows}
          getRowId={(entry) => `${entry.created_at}/${entry.id}`}
          getRowLabel={(entry) =>
            `${actionLabel(entry.action)} · ${auditTime(entry.created_at).local}`
          }
          rowActions={(entry) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/access/audit/$createdAt/$id"
                params={{ createdAt: entry.created_at, id: entry.id }}
                aria-label={t('admin.audit.view_label', { action: actionLabel(entry.action) })}
                data-testid="admin.activity-view"
              >
                {t('admin.audit.view')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AuditEntry>(AUDIT_PAGE_SIZE)}
          data-testid="admin.activity"
          {...(page.next_cursor || page.prev_cursor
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
      <p className="mt-3">
        <Link
          to="/access/audit"
          search={{ admin_id: adminId, range: '30d' }}
          className="text-body-sm underline"
          data-testid="admin.audit-link"
        >
          {t('admin.admins.audit_link')}
        </Link>
      </p>
    </>
  );
}

type Factor = AdminDetail['factors'][number];

function Security({ admin }: { admin: AdminDetail }) {
  const columns: DataTableColumn<Factor>[] = [
    {
      id: 'factor',
      header: t('admin.admins.column_factor'),
      priority: true,
      cell: (factor) => (
        <>
          <span className="font-bold">{factor.label}</span>
          <span className="block text-body-sm text-fg-2">{factorKind(factor.kind)}</span>
        </>
      ),
    },
    {
      id: 'added',
      header: t('admin.admins.column_added'),
      cell: (factor) => formatDayTime(factor.created_at),
    },
    {
      id: 'used',
      header: t('admin.admins.column_last_used'),
      cell: (factor) => whenText(factor.last_used_at),
    },
    {
      id: 'state',
      header: t('admin.admins.column_state'),
      priority: true,
      cell: (factor) => (
        <StatusBadge
          tone={factor.revoked_at ? 'neutral' : 'success'}
          form={factor.revoked_at ? 'outline' : 'soft'}
        >
          {factorState(factor)}
        </StatusBadge>
      ),
    },
  ];
  const lock: KeyValueItem[] = [
    { id: 'lock', label: t('admin.admins.fact_lock'), value: lockText(admin.lock) },
    {
      id: 'failed',
      label: t('admin.admins.fact_failed_logins'),
      value: String(admin.lock.failed_logins),
    },
    ...(admin.lock.lock_reason
      ? [{ id: 'reason', label: t('admin.admins.fact_lock_reason'), value: admin.lock.lock_reason }]
      : []),
    ...(admin.lock.lock_incident_id
      ? [
          {
            id: 'incident',
            label: t('admin.admins.fact_incident'),
            value: t(
              admin.lock.incident_open
                ? 'admin.admins.incident_open'
                : 'admin.admins.incident_closed',
              { id: shortId(admin.lock.lock_incident_id) },
            ),
          },
        ]
      : []),
    {
      id: 'codes',
      label: t('admin.admins.fact_recovery_codes'),
      value: (
        <span data-testid="admin.recovery-codes">
          {t('admin.admins.recovery_codes_left', { count: admin.recovery_codes_left })}
        </span>
      ),
    },
  ];
  return (
    <div className="grid gap-6">
      <section aria-labelledby="admin-factors">
        <h2 id="admin-factors" className="mb-2 text-title-sm font-bold">
          {t('admin.admins.factors_heading')}
        </h2>
        {admin.factors.length === 0 ? (
          <EmptyState title={t('admin.admins.factors_empty')} />
        ) : (
          <DataTable
            caption={t('admin.admins.factors_caption')}
            columns={columns}
            rows={admin.factors}
            getRowId={(factor) => factor.id}
            getRowLabel={(factor) => factor.label}
            labels={dataTableLabels<Factor>(admin.factors.length)}
            data-testid="admin.factors"
          />
        )}
      </section>
      <section aria-labelledby="admin-lock" data-testid="admin.lock">
        <h2 id="admin-lock" className="mb-2 text-title-sm font-bold">
          {t('admin.admins.lock_heading')}
        </h2>
        <KeyValueList items={lock} />
      </section>
    </div>
  );
}
