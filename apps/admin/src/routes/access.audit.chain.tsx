import { Button, KeyValueList, Notice, StatusBadge, type KeyValueItem } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { chainStatusQuery } from '../access/audit-queries';
import { LoadFailed, Loading, accessCrumbs } from '../access/rbac-ui';
import { auditTime, runResult, type ChainRun } from '../lib/audit';
import { t } from '../lib/i18n';
import { PageHeader } from '../shell/page-header';

// Admin spec A07 `/access/audit/chain` (MOD-01-ADM-05a), board A07c. The latest
// `audit.verify_chain` run: when, the period, the rows, the result and, when broken, the first
// bad row and its incident. "Check a period now" has no API (GAP-MOD01-39) and is not offered.

export const Route = createFileRoute('/access/audit/chain')({
  component: ChainPage,
});

function ChainPage() {
  const query = useQuery(chainStatusQuery);
  const title = t('admin.audit.chain_title');
  const crumbs = [
    ...accessCrumbs({ label: t('admin.audit.title'), to: '/access/audit' }),
    { label: title },
  ];
  return (
    <>
      <PageHeader title={title} description={t('admin.audit.chain_description')} crumbs={crumbs} />
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <LoadFailed
          title={t('admin.audit.chain_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.data.run === null ? (
        <div data-testid="chain.none">
          <Notice tone="info" title={t('admin.audit.chain_none')}>
            {t('admin.audit.chain_none_body')}
          </Notice>
        </div>
      ) : (
        <Run run={query.data.run} />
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

function Run({ run }: { run: ChainRun }) {
  const result = runResult(run);
  const broken = run.result === 'broken';
  const started = auditTime(run.started_at);
  const took = tookText(run);
  const items: KeyValueItem[] = [
    {
      id: 'kind',
      label: t('admin.audit.run_kind'),
      value: run.run_by ? t('admin.audit.run_manual') : t('admin.audit.run_nightly'),
    },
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
    <section aria-labelledby="chain-result" className="flex flex-col gap-4" data-testid="chain.run">
      <h2 id="chain-result" className="flex items-center gap-3 text-heading-sm font-bold">
        {t('admin.audit.chain_latest')}
        <span data-testid="chain.result">
          <StatusBadge
            {...(result.tone ? { tone: result.tone } : {})}
            {...(result.form ? { form: result.form } : {})}
          >
            {result.label}
          </StatusBadge>
        </span>
      </h2>
      {broken ? (
        <div data-testid="chain.broken">
          <Notice tone="error" title={t('admin.audit.chain_broken_title')}>
            {t('admin.audit.chain_broken_body')}
          </Notice>
        </div>
      ) : null}
      {run.result === 'failed' ? (
        <Notice tone="warning" title={t('admin.audit.chain_failed_title')}>
          {t('admin.audit.chain_failed_body')}
        </Notice>
      ) : null}
      <KeyValueList items={items} className="max-w-2xl" />
    </section>
  );
}
