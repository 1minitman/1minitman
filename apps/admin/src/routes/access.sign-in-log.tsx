import { DataTable, EmptyState, StatusBadge, type DataTableColumn } from '@1minitman/ui-web';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { SecurityTabs } from '../access/security-tabs';
import { api } from '../lib/api';
import { auditTime } from '../lib/audit';
import { t } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import { call } from '../lib/problem';
import {
  ALERT_PREFIX_KEY,
  DEFAULT_ALERT_PREFIX,
  SIGN_IN_LOG_PAGE_SIZE,
  browserLabel,
  failureText,
  networkOf,
  placeOf,
  readAlertPrefix,
  stepText,
  whoText,
  type LoginAttempt,
} from '../lib/sign-in-log';
import { remoteKeyQuery } from '../platform/config-queries';
import { PageHeader } from '../shell/page-header';

// Admin spec A03 board A03e `/access/sign-in-log` (MOD-01-ADM-followup-sign-in-log, P-0373):
// every sign-in step to the console, newest first, from `GET /admin-login-attempts` under
// `audit.read` (the shell refuses the page without it, as for the audit log). Read-only.
// Left out, with no stand-ins, because the API has neither yet (API follow-up P-0380):
// - the board's filter toolbar (search, Result pills, period, step) — GAP-MOD01-64;
// - the board's "Export" button — GAP-MOD01-65.
// The API sends no total, so the pager says how many are shown, not "of about N".
// Times are in the admin's own zone with UTC on hover, as on the audit log (GAP-MOD01-49).

export const Route = createFileRoute('/access/sign-in-log')({ component: SignInLog });

const fetchPage = (cursor?: string) =>
  call(
    api.GET('/admin/v1/admin-login-attempts', {
      params: {
        query: {
          limit: SIGN_IN_LOG_PAGE_SIZE,
          sort: 'created_at:desc',
          ...(cursor ? { cursor } : {}),
        },
      },
    }),
  );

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
  return query.data ? readAlertPrefix(query.data.row.value) : DEFAULT_ALERT_PREFIX;
};

function SignInLog() {
  const { names } = useAdminNames();
  const prefix = usePrefix();
  const [{ zone, label: zoneLabel }] = useState(ownZone);
  const [cursor, setCursor] = useState<string>();
  const query = useQuery({
    queryKey: ['admin-login-attempts', cursor ?? ''],
    queryFn: () => fetchPage(cursor),
    retry: false,
    placeholderData: keepPreviousData,
  });
  const page = query.data;
  const rows = useMemo(() => page?.items ?? [], [page]);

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
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.sign_in_log.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : rows.length === 0 ? (
        <div data-testid="sign-in-log.empty">
          <EmptyState title={t('admin.sign_in_log.empty')} />
        </div>
      ) : (
        <DataTable
          caption={t('admin.sign_in_log.caption')}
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
