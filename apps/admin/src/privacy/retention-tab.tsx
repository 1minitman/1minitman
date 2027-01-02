import { EmptyState, StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { t } from '../lib/i18n';
import type { PrivacyRetention } from '../lib/privacy-reads';
import { retentionQuery } from './privacy-read-queries';

// A36 Retention (P-1450, TRX-1225; [ADM A36]; 1MM-DB-06 §5): each retention rule with its jobs
// (schedule, next run, last run, failures in 7 days, rows the last run affected, P-1333), and the
// four compliance checks as Pass or Fail, each with its threshold's source (our proposal pending
// the specification, GAP-MOD16-57). Counts and dates only.

type Rule = PrivacyRetention['rules'][number];
type Job = Rule['jobs'][number];

const Dash = () => <span className="text-fg-2">—</span>;

const JobLine = ({ job }: { job: Job }) => (
  <li className="flex flex-col gap-0.5" data-testid="retention.job">
    <span className="font-mono font-bold">{job.name}</span>
    <span className="text-body-sm text-fg-2">
      {t('admin.privacy.retention_schedule')}: {job.schedule ?? job.cron ?? '—'}
    </span>
    <span className="text-body-sm">
      {t('admin.privacy.retention_next_run')}: {job.next_run ? formatDayTime(job.next_run) : '—'}
    </span>
    <span className="text-body-sm">
      {t('admin.privacy.retention_last_run')}:{' '}
      {job.last_run
        ? `${job.last_run.state}, ${formatDayTime(job.last_run.completed_on ?? job.last_run.created_on)}`
        : t('admin.privacy.retention_never_run')}
    </span>
    <span className="text-body-sm tabular-nums">
      {t('admin.privacy.retention_failures')}: {job.failures_7d ?? '—'} ·{' '}
      {t('admin.privacy.retention_rows')}: {job.rows_affected ?? '—'}
    </span>
  </li>
);

export function RetentionTab() {
  const query = useQuery(retentionQuery());
  const data = query.data;
  return (
    <section className="flex flex-col gap-6" aria-labelledby="retention-heading">
      <h2 id="retention-heading" className="text-heading-sm font-bold">
        {t('admin.privacy.tab_retention')}
      </h2>
      {query.isPending ? (
        <Loading />
      ) : query.isError || !data ? (
        <LoadFailed
          title={t('admin.privacy.retention_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          <div className="flex flex-col gap-2">
            <h3 className="text-body font-bold">{t('admin.privacy.retention_checks')}</h3>
            <ul className="flex flex-col gap-2" data-testid="retention.checks">
              {data.checks.map((check) => (
                <li
                  key={check.id}
                  className="flex flex-col gap-1 rounded-md border border-line p-3"
                  data-testid="retention.check"
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <StatusBadge tone={check.result === 'pass' ? 'success' : 'error'}>
                      {t(`admin.privacy.check_${check.result}`)}
                    </StatusBadge>
                    <span className="font-bold">{check.description}</span>
                  </span>
                  <span className="text-body-sm tabular-nums">
                    {t('admin.privacy.check_count', { count: check.count })}
                  </span>
                  <span className="text-body-sm text-fg-2">
                    {t('admin.privacy.check_source')}: {check.threshold_source}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="text-body font-bold">{t('admin.privacy.retention_rules')}</h3>
            {data.runs_available ? null : (
              <p className="text-body-sm text-fg-2" data-testid="retention.no_runs">
                {t('admin.privacy.retention_runs_unavailable')}
              </p>
            )}
            {data.rules.length === 0 ? (
              <EmptyState title={t('admin.privacy.retention_empty')} />
            ) : (
              <ul className="flex flex-col gap-3" data-testid="retention.rules">
                {data.rules.map((rule) => (
                  <li
                    key={rule.id}
                    className="rounded-md border border-line p-3"
                    data-testid="retention.rule"
                  >
                    <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-[minmax(10rem,auto)_1fr]">
                      <dt className="text-body-sm text-fg-2">
                        {t('admin.privacy.retention_data')}
                      </dt>
                      <dd className="text-body-sm font-bold">{rule.data}</dd>
                      <dt className="text-body-sm text-fg-2">
                        {t('admin.privacy.retention_kept_for')}
                      </dt>
                      <dd className="text-body-sm">{rule.kept_for}</dd>
                      <dt className="text-body-sm text-fg-2">
                        {t('admin.privacy.retention_then')}
                      </dt>
                      <dd className="text-body-sm">{rule.then}</dd>
                      <dt className="text-body-sm text-fg-2">
                        {t('admin.privacy.retention_source')}
                      </dt>
                      <dd className="text-body-sm">{rule.source}</dd>
                      <dt className="text-body-sm text-fg-2">
                        {t('admin.privacy.retention_jobs')}
                      </dt>
                      <dd className="text-body-sm">
                        {rule.jobs.length === 0 ? (
                          <Dash />
                        ) : (
                          <ul className="flex flex-col gap-2">
                            {rule.jobs.map((job) => (
                              <JobLine key={job.name} job={job} />
                            ))}
                          </ul>
                        )}
                      </dd>
                    </dl>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
