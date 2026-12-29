import {
  Button,
  DataTable,
  EmptyState,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { APPEAL_STATUSES } from '@1minitman/contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  SANCTION_KINDS,
  appealSearch,
  isAppealFiltered,
  isOpen,
  type AdminAppeal,
  type AppealSearch,
} from '../lib/appeals';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { memberLabel } from '../lib/reports';
import { SlaCell } from '../review-queue/sla-cell';
import { actionLabel, appealStatusLabel, sanctionKindLabel } from '../safety/appeal-labels';
import { appealListQuery } from '../safety/appeal-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A16 `/safety/appeals` (MOD-09-ADM-03, P-0793; MOD-09 plan rules 23–25): the appeals,
// oldest due first (or newest), with the filters in the URL. Each row: the reference, the member,
// what was sanctioned and how, an excerpt of the appeal, its deadline and its status. Needs
// appeals.decide (the shell refuses the route without it).

export const Route = createFileRoute('/safety/appeals/')({
  validateSearch: appealSearch,
  component: Appeals,
});

const PAGE_SIZE = 50;

const target = (item: AdminAppeal) =>
  item.target.type === 'warning'
    ? sanctionKindLabel('warning')
    : sanctionKindLabel(item.target.kind);

function Appeals() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({ ...appealListQuery(search, cursor), placeholderData: keepPreviousData });
  const rows = query.data?.items ?? [];
  const page = query.data;

  const setFilter = (key: keyof AppealSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    setCursors([]);
    void navigate({ search: appealSearch(next), replace: true });
  };

  const columns: DataTableColumn<AdminAppeal>[] = [
    {
      id: 'ref',
      header: t('admin.appeals.column_ref'),
      priority: true,
      cell: (item) => (
        <span>
          <span className="font-mono font-bold" data-testid="appeals.ref">
            {item.public_ref}
          </span>
          <span className="block max-w-xs truncate text-caption text-fg-2">{item.excerpt}</span>
        </span>
      ),
    },
    {
      id: 'member',
      header: t('admin.appeals.column_member'),
      cell: (item) => (
        <span data-testid="appeals.member">
          {memberLabel(item.member, t('admin.cases.erased'), t('admin.reports.no_member'))}
        </span>
      ),
    },
    {
      id: 'sanction',
      header: t('admin.appeals.column_sanction'),
      cell: (item) => (
        <span data-testid="appeals.sanction">
          {target(item)}
          <span className="block text-caption text-fg-2">
            {actionLabel(item.original.action)} · {item.original.reason_code}
          </span>
        </span>
      ),
    },
    {
      id: 'status',
      header: t('admin.appeals.column_status'),
      cell: (item) => (
        <span data-testid="appeals.status">
          <StatusBadge tone={isOpen(item) ? 'warning' : 'neutral'}>
            {appealStatusLabel(item.status)}
          </StatusBadge>
        </span>
      ),
    },
    {
      id: 'sla',
      header: t('admin.appeals.column_sla'),
      cell: (item) =>
        isOpen(item) && item.sla_due_at ? (
          <SlaCell dueAt={item.sla_due_at} overdue={item.overdue} />
        ) : (
          '—'
        ),
    },
    {
      id: 'created',
      header: t('admin.appeals.column_created'),
      cell: (item) => formatDayTime(item.created_at),
    },
  ];

  const select = (
    key: keyof AppealSearch,
    label: string,
    values: readonly string[],
    name: (value: string) => string,
    width: string,
  ) => (
    <label className="inline-flex items-center gap-2 text-body-sm font-bold">
      {label}
      <Select
        value={search[key] ?? ''}
        frameClassName={width}
        data-testid={`appeals.${key}_filter`}
        onChange={(event) => setFilter(key, event.target.value)}
      >
        <option value="">{t('admin.cases.any')}</option>
        {values.map((value) => (
          <option key={value} value={value}>
            {name(value)}
          </option>
        ))}
      </Select>
    </label>
  );

  return (
    <>
      <PageHeader
        title={t('admin.appeals.title')}
        description={t('admin.appeals.description')}
        crumbs={breadcrumbsFor('/safety/appeals')}
      />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        {select(
          'status',
          t('admin.appeals.column_status'),
          APPEAL_STATUSES,
          (value) => appealStatusLabel(value as never),
          'w-40',
        )}
        {select(
          'sanction_kind',
          t('admin.appeals.column_sanction'),
          SANCTION_KINDS,
          (value) => sanctionKindLabel(value as never),
          'w-40',
        )}
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.sort')}
          <Select
            value={search.sort ?? ''}
            frameClassName="w-48"
            data-testid="appeals.sort"
            onChange={(event) => setFilter('sort', event.target.value)}
          >
            <option value="">{t('admin.appeals.sort_due')}</option>
            <option value="created_at:desc">{t('admin.appeals.sort_newest')}</option>
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.appeals.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="appeals.empty">
          <EmptyState
            title={t(
              isAppealFiltered(search) ? 'admin.appeals.empty_filtered' : 'admin.appeals.empty',
            )}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.appeals.caption')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => item.public_ref}
          rowActions={(item) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/safety/appeals/$appealId"
                params={{ appealId: item.id }}
                data-testid="appeals.open"
              >
                {t('admin.appeals.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<AdminAppeal>(PAGE_SIZE)}
          data-testid="appeals.table"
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
