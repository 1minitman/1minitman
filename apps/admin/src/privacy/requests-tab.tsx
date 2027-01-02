import {
  PRIVACY_REQUEST_KINDS,
  PRIVACY_REQUEST_SOURCES,
  PRIVACY_REQUEST_STATUSES,
} from '@1minitman/contracts';
import {
  Button,
  DataTable,
  EmptyState,
  Field,
  Select,
  SlaTimer,
  StatusBadge,
  TextInput,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useAdminNames } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDay } from '../auth/format';
import { useCursorStack } from '../lib/cursor-stack';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { isUuid, type PrivacySearch } from '../lib/legal-holds';
import {
  OPEN_REQUEST_STATUSES,
  REQUEST_DUE_SOON_MS,
  requestKindLabel,
  requestSla,
  requestSourceLabel,
  requestStatusBadge,
  requestsQueryOf,
  type PrivacyRequest,
} from '../lib/privacy-requests';
import { adminName, shortId } from '../lib/rbac';
import { REQUESTS_PAGE_SIZE, requestsQuery } from './privacy-read-queries';

// A36 Requests (P-1451, TRX-1226; [ADM A36]): the privacy request register, newest first, with
// PR-n, kind, requester (the member, or the masked address), field, status, the due date as a timer
// while the request is open, and who handles it. P-1452: PR-n opens the request page. Filters
// status, kind, source and overdue in the URL; a member filter held in the page. Read only: the
// request page and its actions are P-1452.

export type RequestsFilter = Partial<
  Pick<PrivacySearch, 'request_status' | 'request_kind' | 'request_source' | 'request_overdue'>
>;

const Due = ({ row }: { row: PrivacyRequest }) =>
  OPEN_REQUEST_STATUSES.includes(row.status) ? (
    <span data-testid="requests.due">
      <SlaTimer
        dueAt={new Date(row.due_at)}
        formatLabel={requestSla}
        dueSoonMs={REQUEST_DUE_SOON_MS}
      />
    </span>
  ) : (
    <span className="text-fg-2" data-testid="requests.closed">
      {row.completed_at
        ? t('admin.privacy.request_closed_on', { day: formatDay(row.completed_at) })
        : t('admin.privacy.request_closed')}
    </span>
  );

export function RequestsTab({
  search,
  onFilter,
}: {
  search: PrivacySearch;
  onFilter: (next: RequestsFilter) => void;
}) {
  const { names } = useAdminNames();
  const [draft, setDraft] = useState('');
  const [memberId, setMemberId] = useState<string>();
  const [shown, setShown] = useState(false);
  const filters = {
    status: search.request_status,
    kind: search.request_kind,
    source: search.request_source,
    overdue: search.request_overdue,
    memberId,
  };
  const [cursors, setCursors] = useCursorStack(filters);
  const cursor = cursors.at(-1);
  const query = useQuery(requestsQuery(requestsQueryOf(search, memberId, cursor)));
  const page = query.data;
  const rows = page?.items ?? [];
  const current: RequestsFilter = {
    ...(search.request_status ? { request_status: search.request_status } : {}),
    ...(search.request_kind ? { request_kind: search.request_kind } : {}),
    ...(search.request_source ? { request_source: search.request_source } : {}),
    ...(search.request_overdue ? { request_overdue: true as const } : {}),
  };
  const set = (next: RequestsFilter) => onFilter({ ...current, ...next });
  const memberError =
    shown && draft.trim() !== '' && !isUuid(draft)
      ? t('admin.privacy.consents_member_error')
      : undefined;

  const columns: DataTableColumn<PrivacyRequest>[] = [
    {
      id: 'ref',
      header: t('admin.privacy.requests_column_ref'),
      priority: true,
      cell: (row) => (
        <Link
          to="/members/privacy/requests/$requestId"
          params={{ requestId: row.id }}
          className="font-mono font-bold underline"
          data-testid="requests.ref"
        >
          {row.public_ref}
        </Link>
      ),
    },
    {
      id: 'created',
      header: t('admin.privacy.requests_column_created'),
      cell: (row) => formatDay(row.created_at),
    },
    {
      id: 'kind',
      header: t('admin.privacy.requests_column_kind'),
      cell: (row) => <span data-testid="requests.kind">{requestKindLabel(row.kind)}</span>,
    },
    {
      id: 'requester',
      header: t('admin.privacy.requests_column_requester'),
      cell: (row) =>
        row.user_id ? (
          <Link
            to="/members/$memberId"
            params={{ memberId: row.user_id }}
            className="font-mono underline"
            data-testid="requests.member"
          >
            {shortId(row.user_id)}
          </Link>
        ) : row.contact_email ? (
          <span className="break-all" data-testid="requests.contact">
            {row.contact_email}
          </span>
        ) : (
          <span className="text-fg-2">—</span>
        ),
    },
    {
      id: 'field',
      header: t('admin.privacy.requests_column_field'),
      cell: (row) =>
        row.field ? (
          <span className="font-mono">{row.field}</span>
        ) : (
          <span className="text-fg-2">—</span>
        ),
    },
    {
      id: 'status',
      header: t('admin.privacy.column_status'),
      priority: true,
      cell: (row) => {
        const badge = requestStatusBadge(row.status);
        return (
          <span data-testid="requests.status">
            <StatusBadge tone={badge.tone} form={badge.form}>
              {badge.label}
            </StatusBadge>
          </span>
        );
      },
    },
    {
      id: 'due',
      header: t('admin.privacy.requests_column_due'),
      priority: true,
      cell: (row) => <Due row={row} />,
    },
    {
      id: 'source',
      header: t('admin.privacy.requests_column_source'),
      cell: (row) => requestSourceLabel(row.source),
    },
    {
      id: 'handled_by',
      header: t('admin.privacy.requests_column_handled_by'),
      cell: (row) =>
        row.handled_by ? (
          adminName(row.handled_by, names)
        ) : (
          <span className="text-fg-2">{t('admin.privacy.requests_unassigned')}</span>
        ),
    },
  ];

  const find = () => {
    setShown(true);
    const value = draft.trim();
    if (value === '') setMemberId(undefined);
    else if (isUuid(value)) setMemberId(value);
  };

  return (
    <section className="flex flex-col gap-4" aria-labelledby="requests-heading">
      <h2 id="requests-heading" className="text-heading-sm font-bold">
        {t('admin.privacy.tab_requests')}
      </h2>
      <div className="flex flex-wrap items-end gap-3" data-testid="requests.filters">
        <Field id="requests-status" label={t('admin.privacy.filter_status')}>
          {(control) => (
            <Select
              {...control}
              value={search.request_status ?? ''}
              onChange={(event) =>
                set({
                  request_status: (event.target.value ||
                    undefined) as RequestsFilter['request_status'],
                })
              }
              data-testid="requests.filter_status"
            >
              <option value="">{t('admin.privacy.filter_any')}</option>
              {PRIVACY_REQUEST_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {requestStatusBadge(status).label}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field id="requests-kind" label={t('admin.privacy.requests_filter_kind')}>
          {(control) => (
            <Select
              {...control}
              value={search.request_kind ?? ''}
              onChange={(event) =>
                set({
                  request_kind: (event.target.value || undefined) as RequestsFilter['request_kind'],
                })
              }
              data-testid="requests.filter_kind"
            >
              <option value="">{t('admin.privacy.filter_any')}</option>
              {PRIVACY_REQUEST_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {requestKindLabel(kind)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field id="requests-source" label={t('admin.privacy.requests_filter_source')}>
          {(control) => (
            <Select
              {...control}
              value={search.request_source ?? ''}
              onChange={(event) =>
                set({
                  request_source: (event.target.value ||
                    undefined) as RequestsFilter['request_source'],
                })
              }
              data-testid="requests.filter_source"
            >
              <option value="">{t('admin.privacy.filter_any')}</option>
              {PRIVACY_REQUEST_SOURCES.map((source) => (
                <option key={source} value={source}>
                  {requestSourceLabel(source)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <label className="inline-flex min-h-11 items-center gap-2 text-body-sm font-bold">
          <input
            type="checkbox"
            className="size-5"
            checked={search.request_overdue === true}
            onChange={(event) => set({ request_overdue: event.target.checked ? true : undefined })}
            data-testid="requests.filter_overdue"
          />
          {t('admin.privacy.requests_filter_overdue')}
        </label>
        <form
          className="flex items-end gap-2"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            find();
          }}
        >
          <Field
            id="requests-member"
            label={t('admin.privacy.consents_member')}
            hint={t('admin.privacy.consents_member_hint')}
            {...(memberError ? { error: memberError } : {})}
          >
            {(control) => (
              <TextInput
                {...control}
                value={draft}
                maxLength={36}
                autoComplete="off"
                className="font-mono"
                onChange={(event) => setDraft(event.target.value)}
                data-testid="requests.member_filter"
              />
            )}
          </Field>
          <Button type="submit" variant="secondary" size="compact" data-testid="requests.find">
            {t('admin.privacy.consents_find')}
          </Button>
        </form>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.privacy.requests_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="requests.empty">
          <EmptyState title={t('admin.privacy.requests_empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.privacy.requests_caption')}
          columns={columns}
          rows={rows}
          getRowId={(row) => row.id}
          getRowLabel={(row) => row.public_ref}
          labels={dataTableLabels<PrivacyRequest>(REQUESTS_PAGE_SIZE)}
          data-testid="requests.table"
          {...(page && (page.next_cursor || cursors.length > 0)
            ? {
                pager: {
                  summary: '',
                  hasPrevious: cursors.length > 0,
                  hasNext: page.next_cursor !== null,
                  onPrevious: () => setCursors((list) => list.slice(0, -1)),
                  onNext: () => {
                    const next = page.next_cursor;
                    if (next) setCursors((list) => [...list, next]);
                  },
                },
              }
            : {})}
        />
      )}
    </section>
  );
}
