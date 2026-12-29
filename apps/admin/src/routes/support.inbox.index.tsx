import {
  Button,
  DataTable,
  EmptyState,
  Select,
  StatusBadge,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useAdminNames } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { adminName } from '../lib/rbac';
import {
  isFiltered,
  replyClock,
  supportSearch,
  TICKET_CHANNELS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type SupportSearch,
  type SupportTicket,
} from '../lib/support';
import { PageHeader } from '../shell/page-header';
import { useSupportLive } from '../support/support-live';
import { queueQuery } from '../support/support-queries';
import { channelLabel, statusLabel, supportCrumbs } from '../support/support-ui';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A27 `/support/inbox` (MOD-14-ADM, P-0741; MOD-14 plan §4.3 rules 10, 12): the tickets
// the admin may see, highest priority then oldest first as the API orders them, filtered by
// status, channel, assignee and priority (URL parameters). The page reads again every 30 seconds
// while it is shown (GAP-MOD14-61). Each row opens the ticket.

export const Route = createFileRoute('/support/inbox/')({
  validateSearch: supportSearch,
  component: Inbox,
});

/** 50 a page (the API's page). */
const PAGE_SIZE = 50;

function Inbox() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const { names, admins, allowed: canListAdmins } = useAdminNames();
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const live = useSupportLive();
  const query = useQuery({
    ...queueQuery(search, cursor, live),
    placeholderData: keepPreviousData,
  });
  const rows = query.data?.items ?? [];
  const now = query.dataUpdatedAt;

  const update = (next: SupportSearch) => {
    setCursors([]);
    void navigate({ search: next, replace: true });
  };
  const setFilter = <K extends keyof SupportSearch>(key: K, value: SupportSearch[K] | '') => {
    const next = { ...search };
    if (value === '' || value === undefined) delete next[key];
    else next[key] = value;
    update(next);
  };

  const columns: DataTableColumn<SupportTicket>[] = [
    {
      id: 'ticket',
      header: t('admin.support.column_ticket'),
      priority: true,
      cell: (ticket) => (
        <span>
          <span className="font-bold">{ticket.subject ?? t('admin.support.no_subject')}</span>
          <span className="block text-caption text-fg-2">
            <span className="font-mono" data-testid="support.ref">
              {ticket.public_ref}
            </span>{' '}
            · {channelLabel(ticket.channel)}
          </span>
        </span>
      ),
    },
    {
      id: 'from',
      header: t('admin.support.column_from'),
      cell: (ticket) =>
        ticket.member_id ? (
          <span className="font-mono text-caption">…{ticket.member_id.slice(-8)}</span>
        ) : (
          <span className="text-caption">{ticket.contact_email_masked ?? '—'}</span>
        ),
    },
    {
      id: 'priority',
      header: t('admin.support.column_priority'),
      cell: (ticket) => <span>{ticket.priority}</span>,
    },
    {
      id: 'status',
      header: t('admin.support.column_status'),
      priority: true,
      cell: (ticket) => {
        const clock = replyClock(ticket, now);
        return (
          <span className="flex flex-col items-start gap-1">
            <StatusBadge>{statusLabel(ticket.status)}</StatusBadge>
            {clock === 'overdue' ? (
              <StatusBadge tone="error">{t('admin.support.overdue')}</StatusBadge>
            ) : null}
          </span>
        );
      },
    },
    {
      id: 'assignee',
      header: t('admin.support.column_assignee'),
      cell: (ticket) =>
        ticket.assigned_admin_id ? (
          <span>{adminName(ticket.assigned_admin_id, names)}</span>
        ) : (
          <span className="text-fg-2">{t('admin.support.unassigned')}</span>
        ),
    },
    {
      id: 'waiting',
      header: t('admin.support.column_waiting'),
      cell: (ticket) =>
        ticket.last_member_message_at ? (
          <span className="whitespace-nowrap">{formatDayTime(ticket.last_member_message_at)}</span>
        ) : (
          <span className="text-fg-2">—</span>
        ),
    },
  ];

  const page = query.data;
  return (
    <>
      <PageHeader
        title={t('admin.support.inbox_title')}
        description={t('admin.support.inbox_description')}
        crumbs={supportCrumbs({ label: t('admin.support.inbox_title') })}
      />
      <div
        className="mb-4 flex flex-wrap items-start gap-x-6 gap-y-3"
        role="group"
        aria-label={t('admin.support.filters_label')}
        data-testid="support.filters"
      >
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.support.column_status')}
          <Select
            value={search.status ?? ''}
            frameClassName="w-48"
            data-testid="support.status"
            onChange={(event) =>
              setFilter('status', event.target.value as SupportSearch['status'] | '')
            }
          >
            <option value="">{t('admin.support.any')}</option>
            {TICKET_STATUSES.map((value) => (
              <option key={value} value={value}>
                {statusLabel(value)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.support.channel')}
          <Select
            value={search.channel ?? ''}
            frameClassName="w-48"
            data-testid="support.channel"
            onChange={(event) =>
              setFilter('channel', event.target.value as SupportSearch['channel'] | '')
            }
          >
            <option value="">{t('admin.support.any')}</option>
            {TICKET_CHANNELS.map((value) => (
              <option key={value} value={value}>
                {channelLabel(value)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.support.column_assignee')}
          <Select
            value={search.assigned ?? ''}
            frameClassName="w-56"
            data-testid="support.assigned"
            onChange={(event) => setFilter('assigned', event.target.value)}
          >
            <option value="">{t('admin.support.any')}</option>
            <option value="me">{t('admin.support.assigned_me')}</option>
            <option value="none">{t('admin.support.unassigned')}</option>
            {canListAdmins
              ? admins.map((admin) => (
                  <option key={admin.id} value={admin.id}>
                    {admin.display_name}
                  </option>
                ))
              : null}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.support.column_priority')}
          <Select
            value={search.priority ? String(search.priority) : ''}
            frameClassName="w-32"
            data-testid="support.priority"
            onChange={(event) =>
              setFilter('priority', event.target.value === '' ? '' : Number(event.target.value))
            }
          >
            <option value="">{t('admin.support.any')}</option>
            {TICKET_PRIORITIES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.support.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="support.empty">
          <EmptyState
            title={t(isFiltered(search) ? 'admin.support.empty_filtered' : 'admin.support.empty')}
          />
        </div>
      ) : (
        <DataTable
          caption={t('admin.support.caption')}
          columns={columns}
          rows={rows}
          getRowId={(ticket) => ticket.id}
          getRowLabel={(ticket) => ticket.public_ref}
          rowActions={(ticket) => (
            <Button asChild variant="ghost" size="compact">
              <Link
                to="/support/inbox/$ticketId"
                params={{ ticketId: ticket.id }}
                aria-label={t('admin.support.open_label', { ref: ticket.public_ref })}
                data-testid="support.open"
              >
                {t('admin.support.open')}
              </Link>
            </Button>
          )}
          labels={dataTableLabels<SupportTicket>(PAGE_SIZE)}
          data-testid="support.table"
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
