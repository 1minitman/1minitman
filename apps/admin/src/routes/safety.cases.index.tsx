import {
  Button,
  DataTable,
  EmptyState,
  Notice,
  Select,
  StatusBadge,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import {
  CASE_KINDS,
  CASE_PRIORITIES,
  CASE_STATUSES,
  CLAIM_REASON_SUGGESTIONS,
  REPORT_CONTEXTS,
  caseSearch,
  claimState,
  isCaseFiltered,
  subjectOf,
  type AdminCase,
  type CaseKind,
  type CaseSearch,
} from '../lib/case-queue';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { ClaimReasonDialog } from '../review-queue/claim-dialog';
import { PriorityValue, priorityOption } from '../review-queue/priority-value';
import { QueueTabs } from '../review-queue/queue-tabs';
import { SlaCell } from '../review-queue/sla-cell';
import { useCaseClaims, type ClaimAction } from '../safety/case-claims';
import { caseQueueQuery } from '../safety/case-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';
import { useReviewLive } from '../safety/review-live';

// Admin spec A14 `/safety/cases` (MOD-09-ADM-01a, P-0788; MOD-09 plan §3.2, rules 13–15): one
// queue of every case kind, as the API orders and scopes it (a queue-scoped reviewer sees their
// queue's unclaimed cases and their own claims; a country-scoped admin, that country). Tabs per
// kind and the filters live in the URL. Claim next on a kind's tab, claim or release a row, each
// with its reason (the API's) and an Idempotency-Key. Built on the shared review-queue pieces
// (src/review-queue), which A13 and A12 reuse (coordinator, 21 Dec 2026).

export const Route = createFileRoute('/safety/cases/')({
  validateSearch: caseSearch,
  component: CaseQueue,
});

/** 50 a page (the API's page). */
const PAGE_SIZE = 50;

const kindLabel = (kind: CaseKind) => t(`admin.cases.kind_${kind}` as MessageKey);
const statusLabel = (status: string) => t(`admin.cases.status_${status}` as MessageKey);

function CaseQueue() {
  const navigate = Route.useNavigate();
  const go = useNavigate();
  const search = useValidSearch(Route);
  const { me, holds } = useHolds();
  const myId = me?.admin.id;
  const canClaim = holds('cases.claim');
  const canOpenMember = holds('users.read');
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const live = useReviewLive('cases');
  const query = useQuery({
    ...caseQueueQuery(search, cursor, live),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const page = query.data;
  const [pending, setPending] = useState<ClaimAction | undefined>();
  const claims = useCaseClaims((claimed) =>
    go({ to: '/safety/cases/$caseId', params: { caseId: claimed.id } }),
  );

  const update = (next: Record<string, unknown>) => {
    setCursors([]);
    void navigate({ search: caseSearch(next), replace: true });
  };
  const setFilter = (key: keyof CaseSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    update(next);
  };

  const columns: DataTableColumn<AdminCase>[] = [
    {
      id: 'priority',
      header: t('admin.cases.column_priority'),
      cell: (item) => <PriorityValue value={item.priority} testId="cases.priority" />,
    },
    {
      id: 'kind',
      header: t('admin.cases.column_kind'),
      priority: true,
      cell: (item) => (
        <span>
          <span className="font-bold" data-testid="cases.kind">
            {kindLabel(item.kind)}
          </span>
          {item.pending_approval_id ? (
            <span className="block text-caption text-fg-2" data-testid="cases.awaiting_approval">
              {t('admin.cases.awaiting_approval')}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'sla',
      header: t('admin.cases.column_sla'),
      cell: (item) =>
        item.status === 'decided' || item.status === 'closed' ? (
          '—'
        ) : (
          <SlaCell dueAt={item.sla_due_at} overdue={item.overdue} />
        ),
    },
    {
      id: 'subject',
      header: t('admin.cases.column_subject'),
      cell: (item) => {
        const subject = subjectOf(item);
        const name = subject.erased
          ? t('admin.cases.erased')
          : (subject.label ?? t('admin.cases.no_nickname'));
        return (
          <span data-testid="cases.subject">
            {canOpenMember && item.subject.user_id && !subject.erased ? (
              <Link
                to="/members/$memberId"
                params={{ memberId: item.subject.user_id }}
                className="underline"
                data-testid="cases.member"
              >
                {name}
              </Link>
            ) : (
              name
            )}
            {subject.idLast8 ? (
              <span className="block font-mono text-caption text-fg-2">…{subject.idLast8}</span>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'source',
      header: t('admin.cases.column_source'),
      cell: (item) =>
        item.report ? (
          <span>
            <span className="font-mono" data-testid="cases.report_ref">
              {item.report.public_ref}
            </span>
            <span className="block text-caption text-fg-2">{item.report.reason_key}</span>
          </span>
        ) : (
          <span className="font-mono text-caption">{item.source_table}</span>
        ),
    },
    {
      id: 'age',
      header: t('admin.cases.column_age'),
      cell: (item) => formatDayTime(item.created_at),
    },
    {
      id: 'claimed',
      header: t('admin.cases.column_claimed'),
      cell: (item) => {
        const state = claimState(item, myId);
        return (
          <span data-testid="cases.claimed_by">
            {state === 'mine'
              ? t('admin.cases.claimed_by_you')
              : item.claimed_by
                ? item.claimed_by.display_name
                : t('admin.cases.unclaimed')}
            {item.claimed_at ? (
              <span className="block text-caption text-fg-2">{formatDayTime(item.claimed_at)}</span>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'status',
      header: t('admin.cases.column_status'),
      cell: (item) => (
        <StatusBadge tone={item.status === 'queued' ? 'neutral' : 'info'}>
          {statusLabel(item.status)}
        </StatusBadge>
      ),
    },
  ];

  const kind = search.kind;
  const confirmPending = (reason: string) => {
    if (!pending) return;
    void claims.run(pending, reason).then((outcome) => {
      if (outcome !== 'cancelled') setPending(undefined);
    });
  };

  return (
    <>
      <PageHeader
        title={t('admin.cases.title')}
        description={t('admin.cases.description')}
        crumbs={breadcrumbsFor('/safety/cases')}
        actions={
          canClaim && kind ? (
            <Button
              onClick={() => setPending({ kind: 'next', caseKind: kind })}
              data-testid="cases.claim_next"
            >
              {t('admin.cases.claim_next')}
            </Button>
          ) : undefined
        }
      />
      <QueueTabs
        label={t('admin.cases.kinds')}
        tabs={[
          { value: undefined, label: t('admin.cases.kind_all') },
          ...CASE_KINDS.map((value) => ({ value, label: kindLabel(value) })),
        ]}
        value={kind}
        onChange={(value) => update({ ...(value ? { kind: value } : {}) })}
        testId="cases.tabs"
      />
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-40"
            data-testid="cases.status"
            onChange={(event) => setFilter('status', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            {CASE_STATUSES.map((value) => (
              <option key={value} value={value}>
                {statusLabel(value)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.column_priority')}
          <Select
            value={search.priority === undefined ? '' : String(search.priority)}
            frameClassName="w-36"
            data-testid="cases.priority_filter"
            onChange={(event) => setFilter('priority', event.target.value)}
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
          {t('admin.cases.claimed_by')}
          <Select
            value={search.claimed_by ?? ''}
            frameClassName="w-40"
            data-testid="cases.claimed_filter"
            onChange={(event) => setFilter('claimed_by', event.target.value)}
          >
            <option value="">{t('admin.cases.anyone')}</option>
            <option value="me">{t('admin.cases.claimed_by_you')}</option>
            <option value="unclaimed">{t('admin.cases.unclaimed')}</option>
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.overdue_filter')}
          <Select
            value={search.overdue === undefined ? '' : String(search.overdue)}
            frameClassName="w-32"
            data-testid="cases.overdue_filter"
            onChange={(event) => setFilter('overdue', event.target.value)}
          >
            <option value="">{t('admin.cases.any')}</option>
            <option value="true">{t('admin.cases.overdue_only')}</option>
            <option value="false">{t('admin.cases.on_time')}</option>
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.country')}
          <TextInput
            value={search.country ?? ''}
            maxLength={2}
            frameClassName="w-20"
            placeholder="NG"
            data-testid="cases.country"
            onChange={(event) => {
              const value = event.target.value.toUpperCase();
              if (value === '' || value.length === 2) setFilter('country', value);
            }}
          />
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.cases.sort')}
          <Select
            value={search.sort ?? ''}
            frameClassName="w-52"
            data-testid="cases.sort"
            onChange={(event) => setFilter('sort', event.target.value)}
          >
            <option value="">{t('admin.cases.sort_priority')}</option>
            <option value="sla_due_at:asc">{t('admin.cases.sort_sla')}</option>
            <option value="created_at:desc">{t('admin.cases.sort_newest')}</option>
          </Select>
        </label>
        {kind === 'report' ? (
          <>
            <label className="inline-flex items-center gap-2 text-body-sm font-bold">
              {t('admin.cases.context')}
              <Select
                value={search.context ?? ''}
                frameClassName="w-44"
                data-testid="cases.context"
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
              {t('admin.cases.human_within_1h')}
              <Select
                value={search.human_within_1h === undefined ? '' : String(search.human_within_1h)}
                frameClassName="w-28"
                data-testid="cases.human_filter"
                onChange={(event) => setFilter('human_within_1h', event.target.value)}
              >
                <option value="">{t('admin.cases.any')}</option>
                <option value="true">{t('admin.cases.yes')}</option>
                <option value="false">{t('admin.cases.no')}</option>
              </Select>
            </label>
          </>
        ) : null}
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.cases.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="cases.empty">
          <EmptyState
            title={t(isCaseFiltered(search) ? 'admin.cases.empty_filtered' : 'admin.cases.empty')}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.cases.caption')}
          columns={columns}
          rows={rows}
          getRowId={(item) => item.id}
          getRowLabel={(item) => `${kindLabel(item.kind)} ${item.report?.public_ref ?? ''}`.trim()}
          rowActions={(item) => {
            const state = claimState(item, myId);
            return (
              <span className="flex flex-wrap gap-1">
                <Button asChild variant="ghost" size="compact">
                  <Link
                    to="/safety/cases/$caseId"
                    params={{ caseId: item.id }}
                    data-testid="cases.open"
                  >
                    {t('admin.cases.open')}
                  </Link>
                </Button>
                {canClaim && state === 'unclaimed' ? (
                  <Button
                    variant="secondary"
                    size="compact"
                    onClick={() => setPending({ kind: 'claim', item })}
                    data-testid="cases.claim"
                  >
                    {t('admin.cases.claim')}
                  </Button>
                ) : null}
                {canClaim && state === 'mine' ? (
                  <Button
                    variant="ghost"
                    size="compact"
                    onClick={() => setPending({ kind: 'release', item })}
                    data-testid="cases.release"
                  >
                    {t('admin.cases.release')}
                  </Button>
                ) : null}
              </span>
            );
          }}
          labels={dataTableLabels<AdminCase>(PAGE_SIZE)}
          data-testid="cases.table"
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
      {!canClaim ? (
        <div className="mt-3" data-testid="cases.read_only">
          <Notice tone="info" title={t('admin.cases.read_only')} />
        </div>
      ) : null}
      <ClaimReasonDialog
        key={
          pending
            ? `${pending.kind}:${'item' in pending ? pending.item.id : pending.caseKind}`
            : 'none'
        }
        open={pending !== undefined}
        title={t(pending?.kind === 'release' ? 'admin.cases.release' : 'admin.cases.claim')}
        confirmLabel={t(pending?.kind === 'release' ? 'admin.cases.release' : 'admin.cases.claim')}
        suggestions={CLAIM_REASON_SUGGESTIONS}
        required={pending?.kind !== 'release'}
        busy={claims.busy}
        onConfirm={confirmPending}
        onClose={() => setPending(undefined)}
      />
    </>
  );
}
