import {
  Button,
  DataTable,
  EmptyState,
  Field,
  Notice,
  Select,
  TextInput,
  useToast,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { api } from '../lib/api';
import {
  FEEDBACK_PLATFORMS,
  datesBackwards,
  feedbackQuery,
  feedbackSearch,
  isFiltered,
  overallAverage,
  scopedCountries,
  weekBars,
  type FeedbackItem,
  type FeedbackSearch,
} from '../lib/feedback';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import { dataTableLabels } from '../lib/labels';
import { call, problemMessage, problemOf } from '../lib/problem';
import { PageHeader } from '../shell/page-header';
import { supportCrumbs } from '../support/support-ui';
import { useCursorStack } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A27 `/support/feedback` (MOD-14-ADM, P-0744; MOD-14-API-04, P-0572): what members
// rated and wrote, newest first, by rating, screen, platform, app version and days (URL
// parameters), with each week's count and average under the same filters. Read only, under
// support.tickets; the API applies the admin's scope (a country admin sees their countries' members
// only) and the page says so. Members are shown by id only. "Create ticket from feedback"
// (P-1323, GAP-MOD14-43): a row opens one `feedback` ticket for its member and goes to it in the
// inbox; a row that has one links to it; a gone member's row opens none.

export const Route = createFileRoute('/support/feedback')({
  validateSearch: feedbackSearch,
  component: Feedback,
});

/** 50 a page (the API's page). */
const PAGE_SIZE = 50;

/** P-1323: the row's ticket, or "Open a ticket", which opens it and goes to it in the inbox. */
const TicketCell = ({ item }: { item: FeedbackItem }) => {
  const key = useActionKey();
  const toast = useToast();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  if (item.ticket_id) {
    return (
      <Link
        to="/support/inbox/$ticketId"
        params={{ ticketId: item.ticket_id }}
        className="underline"
        data-testid="feedback.ticket"
      >
        {t('admin.feedback.view_ticket')}
      </Link>
    );
  }
  // A ticket names its member; feedback from a gone member opens none (the API answers 409).
  if (item.member_id === null) return <span className="text-fg-2">—</span>;
  const open = async () => {
    setBusy(true);
    try {
      const made = (await key.run(null, (header) =>
        call(
          api.POST('/admin/v1/feedback/{id}/ticket', {
            params: { path: { id: item.id }, header },
          } as never),
        ),
      )) as { ticket_id: string };
      await client.invalidateQueries({ queryKey: ['support', 'feedback'] });
      void navigate({ to: '/support/inbox/$ticketId', params: { ticketId: made.ticket_id } });
    } catch (error) {
      const problem = problemOf(error);
      const exists = problem.reason === 'already_requested';
      toast.show({
        tone: 'error',
        message: exists ? t('admin.feedback.ticket_exists') : problemMessage(problem),
      });
      // Opened from another tab or by another admin: the row then shows its ticket.
      if (exists) await client.invalidateQueries({ queryKey: ['support', 'feedback'] });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button
      variant="secondary"
      size="compact"
      disabled={busy}
      onClick={() => void open()}
      data-testid="feedback.open_ticket"
    >
      {t('admin.feedback.open_ticket')}
    </Button>
  );
};

const pageQuery = (search: FeedbackSearch, cursor?: string) =>
  queryOptions({
    queryKey: ['support', 'feedback', search, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/feedback', {
          params: { query: feedbackQuery(search, cursor) as never },
        }),
      ),
    retry: false,
  });

function Feedback() {
  const navigate = Route.useNavigate();
  const search = useValidSearch(Route);
  const { me, holds } = useHolds();
  const backwards = datesBackwards(search);
  const [cursors, setCursors] = useCursorStack(search);
  const cursor = cursors.at(-1);
  const query = useQuery({
    ...pageQuery(search, cursor),
    enabled: !backwards,
    placeholderData: keepPreviousData,
  });
  const [screen, setScreen] = useState(search.screen ?? '');
  const [version, setVersion] = useState(search.version ?? '');
  // P-1235: Back/Forward changes the URL without remounting; the fields follow it, from page 1.
  const [shownFor, setShownFor] = useState({ screen: search.screen, version: search.version });
  if (shownFor.screen !== search.screen || shownFor.version !== search.version) {
    setShownFor({ screen: search.screen, version: search.version });
    setScreen(search.screen ?? '');
    setVersion(search.version ?? '');
  }
  const countries = me ? scopedCountries(me.permissions) : null;
  const page = query.data;
  const rows = page?.items ?? [];
  const weeks = weekBars(page?.weekly ?? []);
  const average = overallAverage(page?.weekly ?? []);

  const go = (next: Record<string, unknown>) => {
    setCursors([]);
    void navigate({ search: feedbackSearch(next), replace: true });
  };
  const setFilter = (key: keyof FeedbackSearch, value: string) => {
    const next: Record<string, unknown> = { ...search };
    if (value === '') delete next[key];
    else next[key] = value;
    go(next);
  };

  const columns: DataTableColumn<FeedbackItem>[] = [
    {
      id: 'rating',
      header: t('admin.feedback.column_rating'),
      priority: true,
      cell: (item) => (
        <span className="font-bold" data-testid="feedback.rating">
          {t('admin.feedback.rating_value', { rating: item.rating })}
        </span>
      ),
    },
    {
      id: 'text',
      header: t('admin.feedback.column_text'),
      cell: (item) =>
        item.text ? (
          <span className="whitespace-pre-wrap" data-testid="feedback.text">
            {item.text}
          </span>
        ) : (
          <span className="text-fg-2">{t('admin.feedback.no_text')}</span>
        ),
    },
    {
      id: 'where',
      header: t('admin.feedback.column_where'),
      cell: (item) => (
        <span className="text-body-sm">
          {item.screen_code ?? '—'}
          <span className="block text-caption text-fg-2">
            {[
              item.platform ? t(`admin.feedback.platform_${item.platform}` as MessageKey) : null,
              item.app_version,
            ]
              .filter(Boolean)
              .join(' · ') || '—'}
          </span>
        </span>
      ),
    },
    {
      id: 'member',
      header: t('admin.feedback.column_member'),
      cell: (item) =>
        item.member_id === null ? (
          <span className="text-fg-2">{t('admin.feedback.member_gone')}</span>
        ) : holds('users.read') ? (
          <Link
            to="/members/$memberId"
            params={{ memberId: item.member_id }}
            className="underline"
            data-testid="feedback.member"
          >
            {t('admin.feedback.member_id', { id: item.member_id.slice(-8) })}
          </Link>
        ) : (
          t('admin.feedback.member_id', { id: item.member_id.slice(-8) })
        ),
    },
    {
      id: 'created',
      header: t('admin.feedback.column_created'),
      cell: (item) => formatDayTime(item.created_at),
    },
    {
      id: 'ticket',
      header: t('admin.feedback.column_ticket'),
      cell: (item) => <TicketCell item={item} />,
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.feedback.title')}
        description={t('admin.feedback.description')}
        crumbs={supportCrumbs({ label: t('admin.feedback.title') })}
      />
      {countries !== null ? (
        <div className="mb-4" data-testid="feedback.scope">
          <Notice
            tone="info"
            title={
              countries.length > 0
                ? t('admin.feedback.scope_countries', { countries: countries.join(', ') })
                : t('admin.feedback.scope_own')
            }
          />
        </div>
      ) : null}
      <div className="mb-4 flex flex-wrap items-end gap-4">
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.feedback.column_rating')}
          <Select
            value={search.rating === undefined ? '' : String(search.rating)}
            frameClassName="w-28"
            data-testid="feedback.filter_rating"
            onChange={(event) => setFilter('rating', event.target.value)}
          >
            <option value="">{t('admin.feedback.any')}</option>
            {[5, 4, 3, 2, 1].map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.feedback.platform')}
          <Select
            value={search.platform ?? ''}
            frameClassName="w-36"
            data-testid="feedback.filter_platform"
            onChange={(event) => setFilter('platform', event.target.value)}
          >
            <option value="">{t('admin.feedback.any')}</option>
            {FEEDBACK_PLATFORMS.map((value) => (
              <option key={value} value={value}>
                {t(`admin.feedback.platform_${value}` as MessageKey)}
              </option>
            ))}
          </Select>
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.feedback.from')}
          <TextInput
            type="date"
            value={search.from ?? ''}
            frameClassName="w-44"
            data-testid="feedback.filter_from"
            onChange={(event) => setFilter('from', event.target.value)}
          />
        </label>
        <label className="inline-flex items-center gap-2 text-body-sm font-bold">
          {t('admin.feedback.to')}
          <TextInput
            type="date"
            value={search.to ?? ''}
            frameClassName="w-44"
            data-testid="feedback.filter_to"
            onChange={(event) => setFilter('to', event.target.value)}
          />
        </label>
      </div>
      <form
        className="mb-4 flex flex-wrap items-end gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          go({ ...search, screen, version });
        }}
      >
        <Field label={t('admin.feedback.screen')} className="w-48">
          {(control) => (
            <TextInput
              {...control}
              value={screen}
              maxLength={60}
              onChange={(event) => setScreen(event.target.value)}
              data-testid="feedback.filter_screen"
            />
          )}
        </Field>
        <Field label={t('admin.feedback.version')} className="w-40">
          {(control) => (
            <TextInput
              {...control}
              value={version}
              maxLength={40}
              onChange={(event) => setVersion(event.target.value)}
              data-testid="feedback.filter_version"
            />
          )}
        </Field>
        <Button type="submit" variant="secondary" data-testid="feedback.apply">
          {t('admin.feedback.apply')}
        </Button>
        {isFiltered(search) ? (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setScreen('');
              setVersion('');
              go({});
            }}
            data-testid="feedback.clear"
          >
            {t('admin.feedback.clear')}
          </Button>
        ) : null}
      </form>
      {backwards ? (
        <div data-testid="feedback.backwards">
          <Notice tone="error" title={t('admin.feedback.dates_backwards')} />
        </div>
      ) : query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.feedback.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          <section aria-labelledby="feedback-weeks" className="mb-6" data-testid="feedback.weeks">
            <h2 id="feedback-weeks" className="mb-2 text-heading-sm font-bold">
              {t('admin.feedback.weeks')}
            </h2>
            {weeks.length === 0 ? (
              <p className="text-body-sm text-fg-2">{t('admin.feedback.no_weeks')}</p>
            ) : (
              <>
                <p className="mb-2 text-body-sm" data-testid="feedback.average">
                  {t('admin.feedback.average', {
                    average: average === null ? '—' : average.toFixed(2),
                  })}
                </p>
                <table className="w-full max-w-2xl text-body-sm">
                  <caption className="sr-only">{t('admin.feedback.weeks')}</caption>
                  <thead>
                    <tr className="text-left text-fg-2">
                      <th scope="col" className="py-1 pr-3 font-semibold">
                        {t('admin.feedback.week')}
                      </th>
                      <th scope="col" className="py-1 pr-3 font-semibold">
                        {t('admin.feedback.count')}
                      </th>
                      <th scope="col" className="py-1 font-semibold">
                        {t('admin.feedback.week_average')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {weeks.map((week) => (
                      <tr key={week.week} data-testid="feedback.week">
                        <th scope="row" className="py-1 pr-3 font-normal">
                          {t('admin.feedback.week_of', {
                            week: week.week,
                            start: week.week_start,
                          })}
                        </th>
                        <td className="py-1 pr-3">
                          <span className="inline-flex w-full items-center gap-2">
                            <span
                              aria-hidden
                              className="h-2 rounded-full bg-fg-2"
                              style={{ width: `${Math.max(week.share, 2)}%` }}
                            />
                            <span>{week.count}</span>
                          </span>
                        </td>
                        <td className="py-1">{week.average_rating.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </section>
          {rows.length === 0 ? (
            <div data-testid="feedback.empty">
              <EmptyState
                title={t(
                  isFiltered(search) ? 'admin.feedback.empty_filtered' : 'admin.feedback.empty',
                )}
              />
            </div>
          ) : (
            <DataTable
              caption={t('admin.feedback.caption')}
              columns={columns}
              rows={rows}
              getRowId={(item) => item.id}
              getRowLabel={(item) => t('admin.feedback.rating_value', { rating: item.rating })}
              labels={dataTableLabels<FeedbackItem>(PAGE_SIZE)}
              data-testid="feedback.table"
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
      )}
    </>
  );
}
