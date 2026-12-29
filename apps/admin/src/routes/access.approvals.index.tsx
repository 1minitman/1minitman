import {
  Button,
  DataTable,
  DateRangeFilter,
  EmptyState,
  SegmentedControl,
  Select,
  StatusBadge,
  resolveDateRange,
  type AnyDateRange,
  type DataTableColumn,
  type DateRangeValue,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { APPROVALS_PAGE_SIZE, approvalsQuery } from '../access/approval-queries';
import { permissionsQuery, useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  APPROVAL_RANGES,
  APPROVAL_STATUSES,
  APPROVAL_TARGET_TYPES,
  DEFAULT_APPROVAL_SORT,
  actionLabel,
  agoText,
  approvalTabs,
  approvalsSearch,
  emptyText,
  isFiltered,
  reasonPreview,
  sortCaption,
  sortColumn,
  sortFrom,
  statusBadge,
  targetLabel,
  type ApprovalStatus,
  type ApprovalsSearch,
} from '../lib/approvals';
import { t } from '../lib/i18n';
import { dataTableLabels, dateRangeLabels } from '../lib/labels';
import { adminName, hoursLeft, shortId, type Approval } from '../lib/rbac';
import { PageHeader } from '../shell/page-header';
import { usePageCursor } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A06 `/access/approvals` (MOD-01-ADM-04a; sorts and filters in
// MOD-01-ADM-followup-approvals-boards), board A06a. Three tabs: waiting for me, my requests, and
// every request (with `approvals.read`). Oldest first unless the admin sorts by another column
// (GAP-MOD01-45); filters by status, permission, requester, target type and the day it was
// requested (GAP-MOD01-46). The tab, the sort and every filter are URL parameters.
export const Route = createFileRoute('/access/approvals/')({
  validateSearch: approvalsSearch,
  component: Approvals,
});

/** The admin's own zone and its short name ("WAT"), as the audit log shows it. */
const ownZone = () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const label =
    new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'short' })
      .formatToParts(new Date())
      .find((part) => part.type === 'timeZoneName')?.value ?? zone;
  return { zone, label };
};

const TAB_LABEL = {
  waiting: 'admin.approvals.tab_waiting',
  mine: 'admin.approvals.tab_mine',
  all: 'admin.approvals.tab_all',
} as const;

function Approvals() {
  const { me, holds } = useHolds();
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const tabs = approvalTabs(holds('approvals.read'));
  const asked = search.tab ?? 'waiting';
  const tab = tabs.includes(asked) ? asked : 'waiting';
  const sort = search.sort ?? DEFAULT_APPROVAL_SORT;
  const { names, admins, allowed: canListAdmins } = useAdminNames();
  const catalogue = useQuery({ ...permissionsQuery, enabled: holds('roles.read') });
  const gated = (catalogue.data?.items ?? []).filter((item) => item.requires_approval);
  const [{ zone, label: zoneLabel }] = useState(ownZone);
  // A preset range is counted from when it was chosen, so the query and its pages stay one search.
  const [at, setAt] = useState(() => new Date());
  // A custom range is only sent once both days are picked.
  const [pendingCustom, setPendingCustom] = useState<DateRangeValue>();
  const range: DateRangeValue | AnyDateRange =
    search.range === 'custom' && search.from && search.to
      ? { preset: 'custom', from: search.from, to: search.to }
      : search.range && search.range !== 'custom'
        ? { preset: search.range }
        : { preset: 'any' };
  const period = range.preset === 'any' ? undefined : resolveDateRange(range, at, zone);
  const [cursor, setCursor] = usePageCursor(search);
  const query = useQuery({
    ...approvalsQuery({
      tab,
      sort,
      ...(search.status ? { status: search.status } : {}),
      ...(search.permission_key ? { permission_key: search.permission_key } : {}),
      ...(search.requester_id ? { requester_id: search.requester_id } : {}),
      ...(search.target_type ? { target_type: search.target_type } : {}),
      ...(period ? { from: period.from.toISOString(), to: period.to.toISOString() } : {}),
      ...(cursor ? { cursor } : {}),
    }),
    enabled: me !== undefined,
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const filtered = isFiltered(search);
  const update = (next: ApprovalsSearch) => {
    setCursor(undefined);
    void navigate({ search: next, replace: true });
  };
  /** Sets one filter, or clears it when `value` is empty. */
  const setFilter = <K extends keyof ApprovalsSearch>(key: K, value: ApprovalsSearch[K] | '') => {
    const next = { ...search };
    if (value) next[key] = value;
    else delete next[key];
    update(next);
  };
  const withRange = (value: DateRangeValue | AnyDateRange) => {
    const { range: _range, from: _from, to: _to, ...rest } = search;
    if (value.preset === 'custom') {
      if (value.from === '' || value.to === '') {
        setPendingCustom(value);
        return;
      }
      setPendingCustom(undefined);
      update({ ...rest, range: 'custom', from: value.from, to: value.to });
      return;
    }
    setPendingCustom(undefined);
    setAt(new Date());
    const preset = APPROVAL_RANGES.find((item) => item === value.preset);
    update(preset ? { ...rest, range: preset } : rest);
  };
  // Times are counted from when the page was read; the stream reads it again on any change.
  const now = query.dataUpdatedAt;

  const columns: DataTableColumn<Approval>[] = [
    {
      id: 'requested_at',
      header: t('admin.approvals.column_requested'),
      sortable: true,
      firstDirection: 'asc',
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
          </span>
        );
      },
    },
    {
      id: 'expires_at',
      header: t('admin.approvals.column_expires'),
      sortable: true,
      firstDirection: 'asc',
      cell: (request) =>
        request.status === 'pending' ? (
          <span className="whitespace-nowrap">
            {t('admin.approval.expires_in_hours', { hours: hoursLeft(request.expires_at, now) })}
            <span className="block text-caption text-fg-2">
              {formatDayTime(request.expires_at)}
            </span>
          </span>
        ) : (
          <span className="text-fg-2">—</span>
        ),
    },
  ];

  const page = query.data;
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
          onChange={(value) => update({ ...search, tab: value })}
        />
      </div>
      <div
        className="mb-4 flex flex-wrap items-start gap-x-6 gap-y-3"
        role="group"
        aria-label={t('admin.approvals.filters_label')}
        data-testid="approvals.filters"
      >
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.approvals.status_filter')}
          <Select
            value={search.status ?? 'any'}
            frameClassName="w-48"
            data-testid="approvals.status"
            onChange={(event) =>
              setFilter(
                'status',
                event.target.value === 'any' ? '' : (event.target.value as ApprovalStatus),
              )
            }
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
              value={search.permission_key ?? ''}
              frameClassName="w-60"
              data-testid="approvals.permission"
              onChange={(event) => setFilter('permission_key', event.target.value)}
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
        {canListAdmins ? (
          <label className="inline-flex items-center gap-2 text-body-sm font-bold">
            {t('admin.approvals.requester_filter')}
            <Select
              value={search.requester_id ?? ''}
              frameClassName="w-56"
              data-testid="approvals.requester"
              onChange={(event) => setFilter('requester_id', event.target.value)}
            >
              <option value="">{t('admin.approvals.requester_any')}</option>
              {admins.map((admin) => (
                <option key={admin.id} value={admin.id}>
                  {admin.display_name}
                </option>
              ))}
            </Select>
          </label>
        ) : null}
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.approvals.target_filter')}
          <Select
            value={search.target_type ?? ''}
            frameClassName="w-48"
            data-testid="approvals.target"
            onChange={(event) => setFilter('target_type', event.target.value)}
          >
            <option value="">{t('admin.approvals.target_any')}</option>
            {APPROVAL_TARGET_TYPES.map((type) => (
              <option key={type} value={type}>
                {targetLabel(type)}
              </option>
            ))}
          </Select>
        </label>
        <DateRangeFilter
          label={t('admin.approvals.range_filter')}
          anyLabel={t('admin.approvals.range_any')}
          value={pendingCustom ?? range}
          onChange={withRange}
          presets={APPROVAL_RANGES}
          timeZone={zone}
          timeZoneLabel={zoneLabel}
          labels={dateRangeLabels()}
          className="w-64"
        />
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
          caption={sortCaption(sort)}
          sort={sortColumn(sort)}
          onSortChange={(next) => {
            const chosen = sortFrom(next.columnId, next.direction);
            if (!chosen) return;
            const { sort: _sort, ...rest } = search;
            update(chosen === DEFAULT_APPROVAL_SORT ? rest : { ...rest, sort: chosen });
          }}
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
