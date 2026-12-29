import { REPORT_CONTEXTS, REPORT_STATUSES } from '@1minitman/contracts';
import {
  Button,
  DataTable,
  EmptyState,
  Select,
  StatusBadge,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { CASE_PRIORITIES } from '../lib/case-queue';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  isReportFiltered,
  memberLabel,
  normaliseRef,
  reportSearch,
  type AdminReportListItem,
  type ReportSearch,
} from '../lib/reports';
import { PriorityValue, priorityOption } from '../review-queue/priority-value';
import { SlaCell } from '../review-queue/sla-cell';
import { reportStatusLabel } from '../safety/report-labels';
import { reportListQuery } from '../safety/report-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { useReviewLive } from '../safety/review-live';

// Admin spec A14 `/safety/reports` (MOD-09-ADM-02, P-0791; MOD-09 plan §3.2): every report the
// admin's scope reaches, newest first (or by deadline or severity), with the filters in the URL
// and a reference search. Severity shows its number and word; "Overdue" is the API's flag. Each
// report opens by id (`/safety/reports/:id`); frozen evidence is never in the list (rule 16).
// Needs reports.read (the shell refuses the route without it).

export const Route = createFileRoute('/safety/reports/')({
  validateSearch: reportSearch,
  component: Reports,
});

const PAGE_SIZE = 50;

function Reports() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const live = useReviewLive('reports');
  const query = useQuery({
    ...reportListQuery(search, cursor, live),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const page = query.data;
  const [ref, setRef] = useState(search.public_ref ?? '');
  const [refInvalid, setRefInvalid] = useState(false);
  // P-1235: Back/Forward changes the URL without remounting; the field follows it, from page 1.
  const [shownFor, setShownFor] = useState(search.public_ref);
  if (shownFor !== search.public_ref) {
    setShownFor(search.public_ref);
    setRef(search.public_ref ?? '');
    setRefInvalid(false);
  }

  const update = (next: Record<string, unknown>) => {
    setCursors([]);
    void navigate({ search: reportSearch(next), replace: true });
  };
  const setFilter = (key: keyof ReportSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    update(next);
  };

  const columns: DataTableColumn<AdminReportListItem>[] = [
    {
      id: 'ref',
      header: t('admin.reports.column_ref'),
      priority: true,
      cell: (item) => (
        <span>
          <span className="font-mono font-bold" data-testid="reports.ref">
            {item.public_ref}
          </span>
          <span className="block text-caption text-fg-2">{item.reason_key}</span>
        </span>
      ),
    },
    {
      id: 'severity',
      header: t('admin.reports.column_severity'),
      cell: (item) => <PriorityValue value={item.severity} testId="reports.severity" />,
    },
    {
      id: 'status',
      header: t('admin.reports.column_status'),
      cell: (item) => (
        <span data-testid="reports.status">
          <StatusBadge tone={item.status === 'open' ? 'warning' : 'neutral'}>
            {reportStatusLabel(item.status)}
          </StatusBadge>
        </span>
      ),
    },
    {
      id: 'sla',
      header: t('admin.reports.column_sla'),
      cell: (item) =>
        item.resolved_at ? '—' : <SlaCell dueAt={item.sla_due_at} overdue={item.overdue} />,
    },
    {
      id: 'reported',
      header: t('admin.reports.column_reported'),
      cell: (item) => (
        <span data-testid="reports.reported">
          {memberLabel(item.reported, t('admin.cases.erased'), t('admin.reports.no_member'))}
        </span>
      ),
    },
    {
      id: 'context',
      header: t('admin.reports.column_context'),
      cell: (item) => <span className="font-mono text-caption">{item.context}</span>,
    },
    {
      id: 'evidence',
      header: t('admin.reports.column_evidence'),
      cell: (item) => <span className="font-mono">{item.evidence_count}</span>,
    },
    {
      id: 'created',
      header: t('admin.reports.column_created'),
      cell: (item) => formatDayTime(item.created_at),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.reports.title')}
        description={t('admin.reports.description')}
        crumbs={breadcrumbsFor('/safety/reports')}
      />
      <form
        className="mb-3 flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (ref.trim() === '') {
            setRefInvalid(false);
            setFilter('public_ref', '');
            return;
          }
          const found = normaliseRef(ref);
          setRefInvalid(!found);
          if (found) setFilter('public_ref', found);
        }}
      >
        <label className="inline-flex flex-col gap-1 text-body-sm font-bold">
          {t('admin.reports.find')}
          <TextInput
            value={ref}
            placeholder="R-1042"
            frameClassName="w-44"
            onChange={(event) => setRef(event.target.value)}
            data-testid="reports.find"
          />
        </label>
        <Button type="submit" variant="secondary" data-testid="reports.find_go">
          {t('admin.reports.find_go')}
        </Button>
        {refInvalid ? (
          <p className="text-body-sm text-error" role="alert" data-testid="reports.find_invalid">
            {t('admin.reports.find_invalid')}
          </p>
        ) : null}
      </form>
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.reports.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-40"
            data-testid="reports.status_filter"
            onChange={(event) => setFilter('status', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {REPORT_STATUSES.map((value) => (
              <option key={value} value={value}>
                {reportStatusLabel(value)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.reports.column_severity')}
          <Select
            value={search.severity === undefined ? '' : String(search.severity)}
            frameClassName="w-36"
            data-testid="reports.severity_filter"
            onChange={(event) => setFilter('severity', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {CASE_PRIORITIES.map((value) => (
              <option key={value} value={value}>
                {priorityOption(value)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.context')}
          <Select
            value={search.context ?? ''}
            frameClassName="w-44"
            data-testid="reports.context_filter"
            onChange={(event) => setFilter('context', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {REPORT_CONTEXTS.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.overdue_filter')}
          <Select
            value={search.overdue === undefined ? '' : String(search.overdue)}
            frameClassName="w-28"
            data-testid="reports.overdue_filter"
            onChange={(event) => setFilter('overdue', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            <option value="true">{t('admin.cases.overdue_only')}</option>
            <option value="false">{t('admin.cases.on_time')}</option>
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.sort')}
          <Select
            value={search.sort ?? ''}
            frameClassName="w-48"
            data-testid="reports.sort"
            onChange={(event) => setFilter('sort', event.target.value)}
          >
            <option value="">{t('admin.reports.sort_newest')}</option>
            <option value="sla_due_at:asc">{t('admin.reports.sort_deadline')}</option>
            <option value="severity:desc">{t('admin.reports.sort_severity')}</option>
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.reports.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="reports.empty">
          <EmptyState
            title={t(
              isReportFiltered(search) ? 'admin.reports.empty_filtered' : 'admin.reports.empty',
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.reports.caption')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.public_ref}
          rowActions={(item) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/safety/reports/$reportId"
                params={{ reportId: item.id }}
                data-testid="reports.open"
              >
                {t('admin.reports.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AdminReportListItem>(PAGE_SIZE)}
          data-testid="reports.table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () =>
                    page.next_cursor && setCursors((list) => [...list, page.next_cursor!]),
                },
              }
            : {})}
        />
      )}
    </>
  );
}
