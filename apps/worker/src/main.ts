import { assertAppEnv, createDatabase } from '@1minitman/db';
import { PgBoss } from 'pg-boss';
import { loadEnv } from './config/env';
import { jobs, pendingJobs } from './jobs';
import { postgresCatalogue } from './platform/catalogue';
import { postgresFailureNotifier } from './platform/failure-notifier';
import { FAILED_JOBS_POLL_INTERVAL_MS, reportFailedQueueJobs } from './platform/failed-jobs';
import { createLogger, errorLabel } from './platform/logger';
import { grantJobReads } from './platform/queue-grants';
import { createSentryReporter } from './platform/reporter';
import {
  processRunRequests,
  RUN_REQUEST_INTERVAL_MS,
  startPollLoop,
} from './platform/run-requests';
import { refreshPublishTimeout } from './platform/redis-timeouts';
import { startRunner } from './platform/runner';
import { createShutdown } from './platform/shutdown';
import { MEDIA_POLL_INTERVAL_MS, pollMediaPipeline } from './media/poller';
import { LIVENESS_POLL_INTERVAL_MS, pollLivenessTemplates } from './verification/poller';
import { pollTranscriptions, TRANSCRIBE_POLL_INTERVAL_MS } from './media/transcribe-poller';
import {
  pollPrivacyEvidence,
  PRIVACY_EVIDENCE_POLL_INTERVAL_MS,
} from './media/privacy-evidence-poller';

const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL, { service: 'worker' });
const reporter = createSentryReporter({
  dsn: env.SENTRY_DSN_WORKER,
  environment: env.APP_ENV,
  release: env.APP_VERSION,
});

const database = createDatabase({
  url: env.WORKER_DATABASE_URL,
  surface: 'worker',
  appEnv: env.APP_ENV,
  max: 4,
  applicationName: 'worker',
});
// TRX-056: in production the worker login must carry app.env = 'production' as a role setting.
await assertAppEnv(database);
// pg-boss keeps its tables in its own `pgboss` schema, on its own connection and database role.
// Job payloads are stored there in plain text: pass ids, never secrets or personal data.
// The schema itself is created by `pnpm db:roles`; the queue role may not create schemas.
const boss = new PgBoss({
  connectionString: env.QUEUE_DATABASE_URL,
  application_name: 'worker-queue',
  createSchema: false,
});
// The label only: a queue driver's message can quote a job payload or a query value.
boss.on('error', (error) => logger.error('queue error', { error: errorLabel(error) }));

await boss.start();
// The admin API's read of pgboss.job (TRX-136): the table exists only now. Never fatal.
await grantJobReads(boss.getDb(), logger);
await startRunner(boss, jobs, {
  catalogue: postgresCatalogue(database),
  pending: pendingJobs,
  context: { database, logger },
  reporter,
  notifier: postgresFailureNotifier(database),
  // P-1006 (TRX-782): `vendors.redis.publish_timeout_ms`, read when each job run starts.
  beforeRun: refreshPublishTimeout,
});
// "Run now" and "Retry" requests from the Jobs page (MOD-02-WRK-02, TRX-138).
const runRequests = startPollLoop({
  name: 'job_run_requests',
  intervalMs: RUN_REQUEST_INTERVAL_MS,
  logger,
  pass: () => processRunRequests({ database, catalogue: postgresCatalogue(database), queue: boss }),
});

// The media pipeline's feed (MOD-04-WRK-01): assets the API marked `processing`.
const mediaPipeline = startPollLoop({
  name: 'media_pipeline',
  intervalMs: MEDIA_POLL_INTERVAL_MS,
  logger,
  pass: () => pollMediaPipeline({ database, queue: boss }),
});

// The face templates' feed (P-0423): sessions the API marked passed.
const livenessTemplates = startPollLoop({
  name: 'liveness_templates',
  intervalMs: LIVENESS_POLL_INTERVAL_MS,
  logger,
  pass: () => pollLivenessTemplates({ database, queue: boss }),
});

// MOD-04-WRK-02 (TRX-207): active voice prompts without a transcript become media.transcribe jobs.
const transcriptions = startPollLoop({
  name: 'media_transcribe',
  intervalMs: TRANSCRIBE_POLL_INTERVAL_MS,
  logger,
  pass: () => pollTranscriptions({ database, queue: boss }),
});

// P-0759 (TRX-536): privacy request evidence the admin API marked `processing`.
const privacyEvidence = startPollLoop({
  name: 'privacy_evidence',
  intervalMs: PRIVACY_EVIDENCE_POLL_INTERVAL_MS,
  logger,
  pass: () => pollPrivacyEvidence({ database, queue: boss }),
});

// P-1086 (TRX-862): jobs that failed without runAttempt (a timeout, a crash) raise job.failed.
// pgboss.job is read through the queue login and never written; the notice is the worker's.
const failedJobs = startPollLoop({
  name: 'failed_jobs',
  intervalMs: FAILED_JOBS_POLL_INTERVAL_MS,
  logger,
  pass: () =>
    reportFailedQueueJobs({
      queue: boss.getDb(),
      database,
      notifier: postgresFailureNotifier(database),
      logger,
    }),
});

const shutdown = createShutdown({
  logger,
  steps: [
    () => runRequests.stop(),
    () => mediaPipeline.stop(),
    () => livenessTemplates.stop(),
    () => transcriptions.stop(),
    () => privacyEvidence.stop(),
    () => failedJobs.stop(),
    () => boss.stop({ graceful: true, timeout: 20_000 }),
    () => reporter.flush(2_000),
    () => database.close(),
  ],
  exit: (code) => process.exit(code),
});
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
