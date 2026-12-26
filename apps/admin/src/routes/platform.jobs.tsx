import {
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Notice,
  SegmentedControl,
  StatusBadge,
  useToast,
  type DataTableColumn,
  useInvalidSubmit,
} from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { ErrorSummary, LoadFailed, Loading, ReasonField } from '../access/rbac-ui';
import { formatClock } from '../auth/format';
import { t, type MessageKey } from '../lib/i18n';
import { dataTableLabels } from '../lib/labels';
import {
  JOB_FILTERS,
  canRetry,
  canRun,
  filterJobs,
  isFailing,
  jobStatus,
  lastError,
  lastRunText,
  queueText,
  runnable,
  statusText,
  tookText,
  type Job,
  type JobFilter,
  type JobRunRequest,
} from '../lib/jobs';
import { problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { isStepUpCancelled } from '../platform/config-queries';
import { platformCrumbs } from '../platform/flag-ui';
import { jobRefusal, jobsQuery, useJobAction, type JobAction } from '../platform/ops-queries';
import { PageHeader } from '../shell/page-header';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A31 `/platform/jobs` (MOD-02-ADM-02b), board A31j: the background jobs with their
// last run, counts over 24 hours and last error. "Run now" and "Retry" are only for a job that may
// run on demand, is not destructive and is on (rule 17), each with a reason and behind "Confirm
// it's you"; the API files a request the worker carries out (202), so the page says it was
// requested, not started (GAP-MOD02-93). Running needs 1024 px (Q17). The run history and the featured action are left out
// (GAP-MOD02-91, -95).

export const Route = createFileRoute('/platform/jobs')({ component: Jobs });

const FILTER_LABEL: Record<JobFilter, MessageKey> = {
  all: 'admin.jobs.filter_all',
  failing: 'admin.jobs.filter_failing',
  runnable: 'admin.jobs.filter_runnable',
};

function Jobs() {
  const wide = useMediaQuery('(min-width: 1024px)');
  const { holds } = useHolds();
  const query = useQuery(jobsQuery);
  const [filter, setFilter] = useState<JobFilter>('all');
  const [acting, setActing] = useState<{ job: Job; action: JobAction }>();
  const [done, setDone] = useState<{ request: JobRunRequest; kind: JobAction['kind'] }[]>([]);
  const mayRun = wide && holds('jobs.run');

  return (
    <>
      <PageHeader
        title={t('admin.jobs.title')}
        description={t('admin.jobs.description')}
        crumbs={platformCrumbs({ label: t('admin.jobs.title') })}
      />
      {done.map(({ request, kind }) => (
        <div key={request.id} className="mb-4" data-testid="jobs.requested">
          <Notice
            live
            tone="success"
            title={t(kind === 'run' ? 'admin.jobs.run_requested' : 'admin.jobs.retry_requested', {
              job: request.job_name,
            })}
          >
            {t('admin.jobs.requested_body')}
          </Notice>
        </div>
      ))}
      {query.isError ? (
        <LoadFailed
          title={t('admin.jobs.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : query.isPending ? (
        <Loading />
      ) : (
        <>
          {query.data.filter(isFailing).map((job) => (
            <div key={job.name} className="mb-4" data-testid="jobs.failing">
              <Notice tone="error" title={t('admin.jobs.failing_title', { job: job.name })}>
                {lastError(job) ?? t('admin.jobs.failing_no_error')}
              </Notice>
            </div>
          ))}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl
              label={t('admin.jobs.filter_label')}
              options={JOB_FILTERS.map((value) => ({ value, label: t(FILTER_LABEL[value]) }))}
              value={filter}
              onChange={setFilter}
              data-testid="jobs.filter"
            />
            <span className="text-body-sm text-fg-2">
              {t('admin.jobs.updated', {
                time: formatClock(new Date(query.dataUpdatedAt).toISOString()),
              })}
            </span>
          </div>
          <JobTable
            all={query.data}
            rows={filterJobs(query.data, filter)}
            now={query.dataUpdatedAt}
            onAct={mayRun ? (job, action) => setActing({ job, action }) : undefined}
          />
          <p className="mt-4 text-fg-2">{t('admin.jobs.destructive_note')}</p>
          {!wide ? <Notice className="mt-4" title={t('admin.jobs.larger_screen')} /> : null}
        </>
      )}
      {acting ? (
        <ActionDialog
          job={acting.job}
          action={acting.action}
          onClose={() => setActing(undefined)}
          onDone={(request) => {
            setDone((list) => [{ request, kind: acting.action.kind }, ...list]);
            setActing(undefined);
          }}
        />
      ) : null}
    </>
  );
}

const STATUS_FORM = {
  off: 'dashed',
  unknown: 'dashed',
  failing: 'outline',
  failed_runs: 'soft',
  running: 'soft',
  healthy: 'solid',
} as const;

function JobTable({
  all,
  rows,
  now,
  onAct,
}: {
  all: readonly Job[];
  rows: Job[];
  now: number;
  onAct: ((job: Job, action: JobAction) => void) | undefined;
}) {
  const columns: DataTableColumn<Job>[] = [
    {
      id: 'job',
      header: t('admin.jobs.column_job'),
      priority: true,
      cell: (job) => (
        <span className="flex flex-col">
          <span className="font-mono font-bold break-all">{job.name}</span>
          <span className="text-fg-2">{job.schedule}</span>
        </span>
      ),
    },
    {
      id: 'last',
      header: t('admin.jobs.column_last_run'),
      cell: (job) => {
        const last = lastRunText(job, now);
        return (
          <span className="flex flex-col">
            <span>{last.when}</span>
            <span className="text-fg-2">{last.how}</span>
          </span>
        );
      },
    },
    {
      id: 'status',
      header: t('admin.jobs.column_status'),
      priority: true,
      cell: (job) => (
        <span className="flex flex-wrap items-center gap-1">
          <StatusBadge form={STATUS_FORM[jobStatus(job)]}>{statusText(job)}</StatusBadge>
          {job.pending_request ? (
            <StatusBadge form="dashed">{t('admin.jobs.pending')}</StatusBadge>
          ) : null}
        </span>
      ),
    },
    {
      id: 'queue',
      header: t('admin.jobs.column_queue'),
      cell: (job) => <span className="tabular-nums">{queueText(job.counts_24h)}</span>,
    },
    {
      id: 'error',
      header: t('admin.jobs.column_error'),
      cell: (job) => <span className="break-words">{lastError(job) ?? '—'}</span>,
    },
  ];
  if (onAct) {
    columns.push({
      id: 'actions',
      header: t('admin.jobs.column_actions'),
      cell: (job) =>
        canRetry(job) && job.last_run ? (
          <Button
            variant="secondary"
            size="compact"
            onClick={() =>
              onAct(job, { kind: 'retry', name: job.name, runId: job.last_run?.id ?? '' })
            }
            aria-label={t('admin.jobs.retry_label', { job: job.name })}
            data-testid="jobs.retry"
          >
            {t('admin.jobs.retry')}
          </Button>
        ) : canRun(job) ? (
          <Button
            variant="secondary"
            size="compact"
            onClick={() => onAct(job, { kind: 'run', name: job.name })}
            aria-label={t('admin.jobs.run_label', { job: job.name })}
            data-testid="jobs.run"
          >
            {t('admin.jobs.run')}
          </Button>
        ) : (
          <span className="text-fg-2">
            {t(runnable(job) ? 'admin.jobs.requested_short' : 'admin.jobs.schedule_only')}
          </span>
        ),
    });
  }
  if (all.length === 0) return <EmptyState title={t('admin.jobs.empty')} />;
  return (
    <DataTable
      caption={t('admin.jobs.caption', {
        shown: rows.length,
        count: all.length,
        failing: all.filter(isFailing).length,
      })}
      columns={columns}
      rows={rows}
      getRowId={(job) => job.name}
      getRowLabel={(job) => job.name}
      labels={dataTableLabels<Job>(rows.length)}
      data-testid="jobs.table"
    />
  );
}

const REASON_ID = 'job-reason';

/** "Run <job> now?" or "Retry <job>?": the job's line, how long it last took, and a reason. */
function ActionDialog({
  job,
  action,
  onClose,
  onDone,
}: {
  job: Job;
  action: JobAction;
  onClose: () => void;
  onDone: (request: JobRunRequest) => void;
}) {
  const act = useJobAction();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  // P-1080 (TRX-856): a refused send moves focus to the error summary (read once, on focus).
  const { focusInvalid } = useInvalidSubmit();
  const length = reason.trim().length;
  const error =
    length < LIMITS.reason.min || length > LIMITS.reason.max ? t('admin.jobs.error_reason') : null;
  const run = action.kind === 'run';

  const submit = () => {
    setTried(true);
    if (error) {
      focusInvalid();
      return;
    }
    act.mutate(
      { action, reason: reason.trim() },
      {
        onSuccess: onDone,
        onError: (failure) => {
          if (isStepUpCancelled(failure)) return;
          // P-1021 (C3): parameters, a job off or not run on demand, each said as such.
          toast.show({ tone: 'error', message: jobRefusal(problemOf(failure), action.kind) });
        },
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !act.isPending) onClose();
      }}
      title={t(run ? 'admin.jobs.run_title' : 'admin.jobs.retry_title', { job: job.name })}
      closeLabel={t('admin.common.close')}
      data-testid="jobs.dialog"
    >
      <div className="flex flex-col gap-4">
        <p>
          {job.description} {tookText(job)}
        </p>
        {!run && lastError(job) ? (
          <p className="text-fg-2">
            {t('admin.jobs.retry_error', { error: lastError(job) ?? '' })}
          </p>
        ) : null}
        <ErrorSummary errors={tried && error ? [{ id: REASON_ID, message: error }] : []} focused />
        <ReasonField
          id={REASON_ID}
          value={reason}
          onChange={setReason}
          error={tried && error ? error : undefined}
        />
        <span className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onClose} data-testid="jobs.cancel">
            {t('admin.common.cancel')}
          </Button>
          <Button onClick={submit} disabled={act.isPending} data-testid="jobs.send">
            {t(run ? 'admin.jobs.run' : 'admin.jobs.retry')}
          </Button>
        </span>
      </div>
    </Dialog>
  );
}
