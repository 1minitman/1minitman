import {
  Button,
  DataTable,
  EmptyState,
  SegmentedControl,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { APPROVALS_PAGE_SIZE, approvalsQuery } from '../access/approval-queries';
import { permissionsQuery, useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  APPROVAL_STATUSES,
  actionLabel,
  agoText,
  approvalTabs,
  emptyText,
  reasonPreview,
  statusBadge,
  targetLabel,
  type ApprovalStatus,
  type ApprovalTab,
} from '../lib/approvals';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { adminName, hoursLeft, shortId, type Approval } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';

// Admin spec A06 `/access/approvals` (MOD-01-ADM-04a), board A06a. Three tabs: waiting for me,
// my requests, and every request (with `approvals.read`). The API serves them newest first and
// filters by status and permission (GAP-MOD01-45, GAP-MOD01-46). `?tab=` keeps the tab.
interface ApprovalsSearch {
  tab?: ApprovalTab;
}

export const Route = createFileRoute('/access/approvals/')({
  validateSearch: (search: Record<string, unknown>): ApprovalsSearch =>
    search.tab === 'waiting' || search.tab === 'mine' || search.tab === 'all'
      ? { tab: search.tab }
      : {},
  component: Approvals,
});

const TAB_LABEL = {
  waiting: 'admin.approvals.tab_waiting',
  mine: 'admin.approvals.tab_mine',
  all: 'admin.approvals.tab_all',
} as const;

function Approvals() {
  const { me, holds } = useHolds();
  const navigate = Route.useNavigate();
  const tabs = approvalTabs(holds('approvals.read'));
  const asked = Route.useSearch().tab ?? 'waiting';
  const tab = tabs.includes(asked) ? asked : 'waiting';
  const { names } = useAdminNames();
  const catalogue = useQuery({ ...permissionsQuery, enabled: holds('roles.read') });
  const gated = (catalogue.data?.items ?? []).filter((item) => item.requires_approval);
  const [status, setStatus] = useState<ApprovalStatus | 'any'>('any');
  const [permission, setPermission] = useState('');
  const [cursor, setCursor] = useState<string>();
  const query = useQuery({
    ...approvalsQuery({
      tab,
      ...(status === 'any' ? {} : { status }),
      ...(permission ? { permission_key: permission } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    enabled: me !== undefined,
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const filtered = status !== 'any' || permission !== '';
  // Times are counted from when the page was read; the stream reads it again on any change.
  const now = query.dataUpdatedAt;

  const columns: DataTableColumn<Approval>[] = [
    {
      id: 'requested',
      header: t('admin.approvals.column_requested'),
      cell: (request) => (
        <span className="whitespace-nowrap">
          {agoText(request.requested_at, now)}
          <span className="block text-caption text-fg-2">
            {formatDayTime(request.requested_at)}
          </span>
        </span>
      ),
    },
    {
      id: 'action',
      header: t('admin.approvals.column_action'),
      priority: true,
      cell: (request) => (
        <span>
          <span className="font-bold">{actionLabel(request.action)}</span>
          <span className="block text-caption text-fg-2">
            {targetLabel(request.target_type)}
            {request.target_id ? ` ${shortId(request.target_id)}` : ''} ·{' '}
            <span className="font-mono">{shortId(request.id)}</span>
          </span>
        </span>
      ),
    },
    {
      id: 'requested-by',
      header: t('admin.approvals.column_requested_by'),
      cell: (request) => (
        <span>
          {adminName(request.requested_by, names)}
          {request.approver_id ? (
            <span className="block text-caption text-fg-2">
              {t('admin.approvals.approver', { admin: adminName(request.approver_id, names) })}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'reason',
      header: t('admin.approvals.column_reason'),
      cell: (request) => <span className="text-fg-2">{reasonPreview(request.reason)}</span>,
    },
    {
      id: 'permission',
      header: t('admin.approvals.column_permission'),
      cell: (request) => <span className="font-mono text-caption">{request.permission_key}</span>,
    },
    {
      id: 'status',
      header: t('admin.approvals.column_status'),
      priority: true,
      cell: (request) => {
        const badge = statusBadge(request.status);
        return (
          <span className="flex flex-col items-start gap-1">
            <StatusBadge
              {...(badge.tone ? { tone: badge.tone } : {})}
              {...(badge.form ? { form: badge.form } : {})}
            >
              {badge.label}
            </StatusBadge>
            {request.status === 'pending' ? (
              <span className="text-caption whitespace-nowrap text-fg-2">
                {t('admin.approval.expires_in_hours', {
                  hours: hoursLeft(request.expires_at, now),
                })}
              </span>
            ) : null}
          </span>
        );
      },
    },
  ];

  const page = query.data;
  const restart = () => setCursor(undefined);
  return (
    <>
      <PageHeader
        title={t('admin.approvals.title')}
        description={t('admin.approvals.description')}
        crumbs={accessCrumbs({ label: t('admin.approvals.title') })}
      />
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2">
        <SegmentedControl
          label={t('admin.approvals.tabs_label')}
          options={tabs.map((value) => ({ value, label: t(TAB_LABEL[value]) }))}
          value={tab}
          onChange={(value) => {
            restart();
            void navigate({ search: { tab: value }, replace: true });
          }}
        />
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.approvals.status_filter')}
          <Select
            value={status}
            frameClassName="w-56"
            data-testid="approvals.status"
            onChange={(event) => {
              restart();
              setStatus(event.target.value as ApprovalStatus | 'any');
            }}
          >
            <option value="any">{t('admin.approvals.status_any')}</option>
            {APPROVAL_STATUSES.map((value) => (
              <option key={value} value={value}>
                {statusBadge(value).label}
              </option>
            ))}
          </Select>
        </label>
        {gated.length > 0 ? (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.approvals.permission_filter')}
            <Select
              value={permission}
              frameClassName="w-60"
              data-testid="approvals.permission"
              onChange={(event) => {
                restart();
                setPermission(event.target.value);
              }}
            >
              <option value="">{t('admin.approvals.permission_any')}</option>
              {gated.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.key}
                </option>
              ))}
            </Select>
          </label>
        ) : null}
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.approvals.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="approvals.empty">
          <EmptyState
            title={emptyText(tab, filtered)}
            {...(tab === 'waiting' && !filtered
              ? { body: t('admin.approvals.empty_waiting_hint') }
              : {})}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.approvals.caption')}
          columns={columns}
          rows={rows}
          getRowId={(request) => request.id}
          getRowLabel={(request) => `${actionLabel(request.action)} · ${shortId(request.id)}`}
          rowActions={(request) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/access/approvals/$approvalId"
                params={{ approvalId: request.id }}
                aria-label={t('admin.approvals.view_label', {
                  action: actionLabel(request.action),
                })}
                data-testid="approvals.view"
              >
                {t('admin.approvals.view')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<Approval>(APPROVALS_PAGE_SIZE)}
          data-testid="approvals.table"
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
