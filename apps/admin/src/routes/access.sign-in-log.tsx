import {
  Button,
  DataTable,
  EmptyState,
  FilterBar,
  Notice,
  SegmentedControl,
  Select,
  StatusBadge,
  resolveDateRange,
  type DataTableColumn,
} from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { needsStepUp } from '../auth/step-up';
import { StepUpGate } from '../auth/step-up-gate';
import { createFileRoute } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { SecurityTabs } from '../access/security-tabs';
import { api } from '../lib/api';
import { auditTime } from '../lib/audit';
import { t } from '../lib/i18n';
import { dataTableLabels, filterBarLabels } from '../lib/labels';
import { call } from '../lib/problem';
import {
  ALERT_PREFIX_KEY,
  DEFAULT_ALERT_PREFIX,
  SIGN_IN_LOG_PAGE_SIZE,
  SIGN_IN_LOG_PERIODS,
  SIGN_IN_LOG_STEPS,
  browserLabel,
  failureText,
  networkOf,
  periodText,
  placeOf,
  readAlertPrefix,
  readSearchText,
  signInLogCaption,
  signInLogQuery,
  signInLogSearch,
  stepText,
  whoText,
  type LoginAttempt,
  type SignInLogResult,
  type SignInLogSearch,
} from '../lib/sign-in-log';
import { remoteKeyQuery } from '../platform/config-queries';
import { PageHeader } from '../shell/page-header';
import { usePageCursor } from '../lib/cursor-stack';
import { useValidSearch } from '../lib/route-search';

// Admin spec A03 board A03e `/access/sign-in-log` (MOD-01-ADM-followup-sign-in-log, P-0373):
// every sign-in step to the console, newest first, from `GET /admin-login-attempts` under
// `audit.read` (the shell refuses the page without it, as for the audit log). Read-only.
// The board's toolbar (GAP-MOD01-64, P-0380): search by admin or network, Result, period and
// step, each a URL parameter; a change starts again from the first page. Admin names come from
// the API (GAP-MOD01-66). Left out, with no stand-in: the board's "Export" button, which has no
// endpoint (GAP-MOD01-65). The API sends no total, so the pager says how many are shown, not
// "of about N".
// Times are in the admin's own zone with UTC on hover, as on the audit log (GAP-MOD01-49).

export const Route = createFileRoute('/access/sign-in-log')({
  validateSearch: signInLogSearch,
  component: SignInLog,
});

const fetchPage = (query: ReturnType<typeof signInLogQuery>) =>
  call(api.GET('/admin/v1/admin-login-attempts', { params: { query } }));

const RESULT_LABEL = {
  all: 'admin.sign_in_log.result_all',
  failed: 'admin.sign_in_log.result_failed',
  success: 'admin.sign_in_log.result_successful',
} as const;

/** The admin's own zone and its short name ("WAT"), as the audit log reads it. */
const ownZone = () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const label =
    new Intl.DateTimeFormat('en-GB', { timeZone: zone, timeZoneName: 'short' })
      .formatToParts(new Date())
      .find((part) => part.type === 'timeZoneName')?.value ?? zone;
  return { zone, label };
};

/**
 * How many bits make one network: `admin.alerts.prefix`, the alert rules' own value, read when
 * the admin may read remote config; otherwise its seeded value (GAP-MOD01-67).
 */
const usePrefix = () => {
  const { holds } = useHolds();
  const allowed = holds('config.remote');
  const query = useQuery({ ...remoteKeyQuery(ALERT_PREFIX_KEY), enabled: allowed });
  return {
    prefix: query.data ? readAlertPrefix(query.data.row.value) : DEFAULT_ALERT_PREFIX,
    // P-1015: refused for want of a fresh check, the page says so instead of grouping by the
    // seeded value without a word.
    gated: query.isError && needsStepUp(query.error),
    retry: () => void query.refetch(),
  };
};

function SignInLog() {
  // Read through the parser again: the router keeps parameters the root passes on unparsed, so
  // an unknown value (`period=1y`) would otherwise reach the page beside the parsed ones.
  const search = useValidSearch(Route);
  const navigate = Route.useNavigate();
  const { names, allowed: canListAdmins } = useAdminNames();
  const { prefix, gated: prefixGated, retry: retryPrefix } = usePrefix();
  const [{ zone, label: zoneLabel }] = useState(ownZone);
  // A period is counted from when it was chosen, so the query and its pages stay one search.
  const [at, setAt] = useState(() => new Date());
  const [cursor, setCursor] = usePageCursor(search);
  const period = search.period ?? '24h';
  const meaning = readSearchText(search.q, names);
  const sendable =
    meaning.kind === 'none' || meaning.kind === 'admin' || meaning.kind === 'network';
  const params = signInLogQuery(
    search,
    meaning,
    period === 'any' ? undefined : resolveDateRange({ preset: period }, at, zone),
    cursor,
  );
  const query = useQuery({
    queryKey: ['admin-login-attempts', params],
    queryFn: () => fetchPage(params),
    enabled: sendable,
    retry: false,
    placeholderData: keepPreviousData,
  });
  const page = query.data;
  const rows = useMemo(() => page?.items ?? [], [page]);
  const filtered = Boolean(search.q || search.result || search.step || search.period);

  /** A new filter: back to the first page; the URL holds every filter. */
  const update = (next: SignInLogSearch) => {
    setCursor(undefined);
    void navigate({ search: next, replace: true });
  };
  const without = <K extends keyof SignInLogSearch>(key: K) => {
    const next = { ...search };
    delete next[key];
    return next;
  };

  const rowLabel = (attempt: LoginAttempt) =>
    t('admin.sign_in_log.row_label', {
      result: t(
        attempt.success ? 'admin.sign_in_log.result_success' : 'admin.sign_in_log.result_failed',
      ),
      admin: whoText(attempt, names).name,
      time: auditTime(attempt.created_at, zone).local,
    });

  const columns: DataTableColumn<LoginAttempt>[] = [
    {
      id: 'created_at',
      header: t('admin.audit.column_time', { zone: zoneLabel }),
      priority: true,
      cell: (attempt) => {
        const time = auditTime(attempt.created_at, zone);
        return (
          <time
            dateTime={attempt.created_at}
            title={time.utc}
            className="font-code whitespace-nowrap tabular-nums"
          >
            {time.local}
            <span className="sr-only"> ({time.utc})</span>
          </time>
        );
      },
    },
    {
      id: 'admin',
      header: t('admin.sign_in_log.column_admin'),
      priority: true,
      cell: (attempt) => {
        const who = whoText(attempt, names);
        return who.known ? (
          <span className="font-bold">{who.name}</span>
        ) : (
          <span className="text-fg-2">{who.name}</span>
        );
      },
    },
    {
      id: 'step',
      header: t('admin.sign_in_log.column_step'),
      cell: (attempt) => stepText(attempt.step),
    },
    {
      id: 'result',
      header: t('admin.sign_in_log.column_result'),
      priority: true,
      cell: (attempt) =>
        attempt.success ? (
          <StatusBadge tone="success">{t('admin.sign_in_log.result_success')}</StatusBadge>
        ) : (
          <StatusBadge tone="error">{t('admin.sign_in_log.result_failed')}</StatusBadge>
        ),
    },
    {
      id: 'reason',
      header: t('admin.sign_in_log.column_reason'),
      cell: (attempt) => {
        const reason = failureText(attempt.failure_reason);
        return (
          <span className={reason.known ? 'text-fg-2' : 'font-code text-caption text-fg-2'}>
            {reason.text}
          </span>
        );
      },
    },
    {
      id: 'network',
      header: t('admin.sign_in_log.column_network'),
      cell: (attempt) => {
        const network = networkOf(attempt.ip, prefix) ?? attempt.ip;
        const place = placeOf(attempt);
        return (
          <>
            <span
              className="font-code text-body-sm whitespace-nowrap"
              {...(attempt.ip && network !== attempt.ip ? { title: attempt.ip } : {})}
            >
              {network ?? '—'}
            </span>
            {place ? <span className="block text-body-sm text-fg-2">{place}</span> : null}
          </>
        );
      },
    },
    {
      id: 'browser',
      header: t('admin.sign_in_log.column_browser'),
      cell: (attempt) => (
        <span className="text-fg-2" {...(attempt.user_agent ? { title: attempt.user_agent } : {})}>
          {browserLabel(attempt.user_agent)}
        </span>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.sign_in_log.title')}
        description={t('admin.sign_in_log.description')}
        crumbs={accessCrumbs(
          { label: t('admin.nav.access_sessions'), to: '/access/sessions' },
          { label: t('admin.sign_in_log.title') },
        )}
        actions={<StatusBadge form="dashed">{t('admin.audit.read_only')}</StatusBadge>}
      />
      <SecurityTabs />
      {prefixGated ? (
        <div className="mb-4">
          <StepUpGate action={t('admin.step_up.action_see_page')} onConfirmed={retryPrefix} />
        </div>
      ) : null}
      <FilterBar
        className="mb-4"
        label={t('admin.sign_in_log.filters_label')}
        search={{
          value: search.q ?? '',
          onChange: (value) => update(value ? { ...without('q'), q: value } : without('q')),
          label: t('admin.sign_in_log.search_label'),
          placeholder: t('admin.sign_in_log.search_placeholder'),
        }}
        chips={[]}
        onRemoveChip={() => undefined}
        onClearAll={() => update({})}
        actions={
          <>
            <SegmentedControl<SignInLogResult>
              label={t('admin.sign_in_log.result_label')}
              options={(['all', 'failed', 'success'] as const).map((value) => ({
                value,
                label: t(RESULT_LABEL[value]),
              }))}
              value={search.result ?? 'all'}
              onChange={(value) =>
                update(value === 'all' ? without('result') : { ...search, result: value })
              }
              data-testid="sign-in-log.result"
            />
            <Select
              aria-label={t('admin.sign_in_log.period_label')}
              value={period}
              frameClassName="w-44"
              data-testid="sign-in-log.period"
              onChange={(event) => {
                const value = SIGN_IN_LOG_PERIODS.find((item) => item === event.target.value);
                setAt(new Date());
                update(
                  !value || value === '24h' ? without('period') : { ...search, period: value },
                );
              }}
            >
              {SIGN_IN_LOG_PERIODS.map((value) => (
                <option key={value} value={value}>
                  {periodText(value)}
                </option>
              ))}
            </Select>
            <Select
              aria-label={t('admin.sign_in_log.step_label')}
              value={search.step ?? ''}
              frameClassName="w-52"
              data-testid="sign-in-log.step"
              onChange={(event) => {
                const value = SIGN_IN_LOG_STEPS.find((item) => item === event.target.value);
                update(value ? { ...search, step: value } : without('step'));
              }}
            >
              <option value="">{t('admin.sign_in_log.step_any')}</option>
              {SIGN_IN_LOG_STEPS.map((value) => (
                <option key={value} value={value}>
                  {t('admin.sign_in_log.step_option', { step: stepText(value) })}
                </option>
              ))}
            </Select>
          </>
        }
        labels={filterBarLabels()}
      />
      {meaning.kind === 'no_match' ? (
        <div data-testid="sign-in-log.no-match" role="status">
          <Notice
            tone="info"
            title={t('admin.sign_in_log.search_no_match', { text: search.q ?? '' })}
          >
            {canListAdmins ? null : t('admin.sign_in_log.search_no_names')}
          </Notice>
        </div>
      ) : meaning.kind === 'several' ? (
        <div data-testid="sign-in-log.several" role="status">
          <Notice
            tone="info"
            title={t('admin.sign_in_log.search_several', { text: search.q ?? '' })}
          >
            <ul
              aria-label={t('admin.sign_in_log.search_matches')}
              className="mt-2 flex flex-wrap gap-2"
            >
              {meaning.matches.map((match) => (
                <li key={match.id}>
                  <Button
                    variant="secondary"
                    size="compact"
                    onClick={() => update({ ...search, q: match.name })}
                  >
                    {match.name}
                  </Button>
                </li>
              ))}
            </ul>
          </Notice>
        </div>
      ) : query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.sign_in_log.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="sign-in-log.empty">
          <EmptyState
            title={t(filtered ? 'admin.sign_in_log.empty_filtered' : 'admin.sign_in_log.empty')}
          />
        </div>
      ) : (
        <DataTable
          caption={signInLogCaption(search, meaning, rows.length)}
          columns={columns}
          rows={rows}
          getRowId={(attempt) => attempt.id}
          getRowLabel={rowLabel}
          labels={dataTableLabels<LoginAttempt>(SIGN_IN_LOG_PAGE_SIZE)}
          data-testid="sign-in-log.table"
          pager={{
            summary: t('admin.sign_in_log.pager_summary', { count: rows.length }),
            hasPrevious: page?.prev_cursor != null,
            hasNext: page?.next_cursor != null,
            onPrevious: () => setCursor(page?.prev_cursor ?? undefined),
            onNext: () => setCursor(page?.next_cursor ?? undefined),
          }}
        />
      )}
    </>
  );
}
