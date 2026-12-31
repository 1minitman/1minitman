import { Button, KeyValueList, Notice, StatusBadge, type KeyValueItem } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { chainStatusQuery } from '../access/audit-queries';
import { VerifyRangeButton } from '../access/chain-verify';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import {
  VERIFY_CHAIN_PERMISSION,
  auditTime,
  rangeRunAwaited,
  runResult,
  type ChainRun,
} from '../lib/audit';
import { useDisplayZone } from '../lib/display-zone';
import { t } from '../lib/i18n';
import { PageHeader } from '../shell/page-header';

// Admin spec A07 `/access/audit/chain` (MOD-01-ADM-05a), board A07c. The latest nightly
// `audit.verify_chain` run: when, the period, the rows, the result and, when broken, the first
// bad row and its incident. "Verify range now" (TRX-181, MOD-01-ADM-followup-verify-range-now)
// is offered to holders of `audit.verify_chain`; the latest range check shows apart from the
// nightly run, with who asked for it, and is read again while it is awaited or running.

/** How often the page reads the tamper check while a range check is awaited or running. */
const RANGE_POLL_MS = 5_000;

export const Route = createFileRoute('/access/audit/chain')({
  component: ChainPage,
});

function ChainPage() {
  const { holds } = useHolds();
  const canVerify = holds(VERIFY_CHAIN_PERMISSION);
  // The latest range check's id when a check was filed here (null: there was none yet).
  const [asked, setAsked] = useState<string | null | undefined>(undefined);
  const query = useQuery({
    ...chainStatusQuery,
    refetchInterval: (state) =>
      rangeRunAwaited(state.state.data?.range_run ?? null, asked) ? RANGE_POLL_MS : false,
  });
  // P-1348: the console's display zone (admin.display_timezone), else the browser's.
  const { zone } = useDisplayZone();
  const title = t('admin.audit.chain_title');
  const crumbs = [
    ...accessCrumbs({ label: t('admin.audit.title'), to: '/access/audit' }),
    { label: title },
  ];
  return (
    <>
      <PageHeader
        title={title}
        description={t('admin.audit.chain_description')}
        crumbs={crumbs}
        {...(canVerify
          ? {
              actions: (
                <VerifyRangeButton
                  timeZone={zone}
                  onFiled={() => setAsked(query.data?.range_run?.id ?? null)}
                />
              ),
            }
          : {})}
      />
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.audit.chain_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <div className="flex flex-col gap-8">
          {query.data.run === null ? (
            <div data-testid="chain.none">
              <Notice tone="info" title={t('admin.audit.chain_none')}>
                {t('admin.audit.chain_none_body')}
              </Notice>
            </div>
          ) : (
            <Run run={query.data.run} heading={t('admin.audit.chain_latest')} testId="chain" />
          )}
          {query.data.range_run ? (
            <Run
              run={query.data.range_run}
              heading={t('admin.audit.chain_latest_range')}
              testId="chain.range"
            />
          ) : null}
        </div>
      )}
      <div className="mt-6">
        <Button asChild variant="ghost" size="compact">
          <Link to="/access/audit" data-testid="chain.back">
            {t('admin.audit.back')}
          </Link>
        </Button>
      </div>
    </>
  );
}

/** "41 seconds", "3 minutes": how long a finished run took. */
const tookText = (run: ChainRun) => {
  if (!run.finished_at) return undefined;
  const seconds = Math.max(
    0,
    Math.round((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1000),
  );
  return seconds < 120
    ? t('admin.audit.took_seconds', { count: seconds })
    : t('admin.audit.took_minutes', { count: Math.round(seconds / 60) });
};

/** Who asked for a range check: "You", their name when the admin may list admins, or "An admin". */
const useAskedBy = () => {
  const { me } = useHolds();
  const { names } = useAdminNames();
  return (adminId: string) =>
    adminId === me?.admin.id
      ? t('admin.audit.run_by_you')
      : (names.get(adminId) ?? t('admin.audit.run_by_admin'));
};

/** One run: the nightly check (`testId` "chain") or the latest range check ("chain.range"). */
function Run({ run, heading, testId }: { run: ChainRun; heading: string; testId: string }) {
  const askedBy = useAskedBy();
  const result = runResult(run);
  const broken = run.result === 'broken';
  const started = auditTime(run.started_at);
  const took = tookText(run);
  const headingId = `${testId.replace('.', '-')}-result`;
  const items: KeyValueItem[] = [
    {
      id: 'kind',
      label: t('admin.audit.run_kind'),
      value: run.run_by ? t('admin.audit.run_manual') : t('admin.audit.run_nightly'),
    },
    ...(run.run_by
      ? [{ id: 'by', label: t('admin.audit.run_by'), value: askedBy(run.run_by) }]
      : []),
    {
      id: 'started',
      label: t('admin.audit.run_started'),
      value: <span title={started.utc}>{started.local}</span>,
    },
    {
      id: 'period',
      label: t('admin.audit.run_period'),
      value: t('admin.audit.run_period_value', {
        from: auditTime(run.range_from).local,
        to: auditTime(run.range_to).local,
      }),
    },
    ...(run.rows_checked !== null
      ? [
          {
            id: 'rows',
            label: t('admin.audit.run_rows'),
            value: new Intl.NumberFormat('en-GB').format(run.rows_checked),
          },
        ]
      : []),
    ...(took ? [{ id: 'took', label: t('admin.audit.run_took'), value: took }] : []),
    ...(run.first_bad_chain_seq
      ? [
          {
            id: 'first-bad',
            label: t('admin.audit.run_first_bad'),
            value: run.first_bad_created_at
              ? t('admin.audit.run_first_bad_value', {
                  time: auditTime(run.first_bad_created_at).local,
                  seq: run.first_bad_chain_seq,
                })
              : run.first_bad_chain_seq,
            code: true,
          },
        ]
      : []),
    ...(run.break_cause
      ? [
          {
            id: 'cause',
            label: t('admin.audit.run_cause'),
            value: t(
              run.break_cause === 'null_chain_seq'
                ? 'admin.audit.cause_null_chain_seq'
                : 'admin.audit.cause_chain_mismatch',
              { count: run.null_chain_seq_rows ?? 0 },
            ),
          },
        ]
      : []),
    ...(run.incident_id
      ? [
          {
            id: 'incident',
            label: t('admin.audit.run_incident'),
            value: run.incident_id,
            code: true,
          },
        ]
      : []),
  ];
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4"
      data-testid={`${testId}.run`}
    >
      <h2 id={headingId} className="flex items-center gap-3 text-heading-sm font-bold">
        {heading}
        <span data-testid={`${testId}.result`}>
          <StatusBadge
            {...(result.tone ? { tone: result.tone } : {})}
            {...(result.form ? { form: result.form } : {})}
          >
            {result.label}
          </StatusBadge>
        </span>
      </h2>
      {broken ? (
        <div data-testid={`${testId}.broken`}>
          <Notice tone="error" title={t('admin.audit.chain_broken_title')}>
            {t('admin.audit.chain_broken_body')}
          </Notice>
        </div>
      ) : null}
      {run.result === 'failed' ? (
        <Notice tone="warning" title={t('admin.audit.chain_failed_title')}>
          {t(run.run_by ? 'admin.audit.range_failed_body' : 'admin.audit.chain_failed_body')}
        </Notice>
      ) : null}
      <KeyValueList items={items} className="max-w-2xl" />
    </section>
  );
}
