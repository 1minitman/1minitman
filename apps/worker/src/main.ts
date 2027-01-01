import { WORKER_HEARTBEAT_INTERVAL_MS } from '@1minitman/contracts';
import {
  assertAppEnv,
  createDatabase,
  listenForQueueChanges,
  readVendorTimeoutSql,
} from '@1minitman/db';
import { RedisClient } from 'bun';
import { PgBoss } from 'pg-boss';
import { alertChannelsFromEnv, warnOffChannels } from './alerts/channels';
import { ALERT_POLL_INTERVAL_MS, deliverAlerts } from './alerts/deliver';
import { loadEnv } from './config/env';
import { WORKER_OPTIONAL_FEATURES, warnOffFeatures } from './config/off-features';
import { jobs, pendingJobs } from './jobs';
import { postgresCatalogue } from './platform/catalogue';
import { postgresFailureNotifier } from './platform/failure-notifier';
import { FAILED_JOBS_POLL_INTERVAL_MS, reportFailedQueueJobs } from './platform/failed-jobs';
import {
  checkEscalateStaleness,
  ESCALATE_STALE_POLL_INTERVAL_MS,
} from './platform/escalate-staleness';
import { createLogger, errorLabel } from './platform/logger';
import { grantJobReads } from './platform/queue-grants';
import { createSentryReporter } from './platform/reporter';
import {
  processRunRequests,
  RUN_REQUEST_INTERVAL_MS,
  startPollLoop,
} from './platform/run-requests';
import { beat } from './platform/heartbeat';
import { siteDeployerState } from './site/placeholders';
import { publishTimeoutMs, refreshPublishTimeout } from './platform/redis-timeouts';
import { startRunner } from './platform/runner';
import { createExclusiveLock } from './platform/exclusive-lock';
import { createShutdown } from './platform/shutdown';
import { createQueueRelay } from './realtime/queue-relay';
import { MEDIA_POLL_INTERVAL_MS, pollMediaPipeline } from './media/poller';
import { livenessVendorForRun } from './jobs/face-vendor';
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
  max: env.WORKER_DATABASE_POOL_MAX,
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
// P-1286 (TRX-1060): retention.purge and erasure.run never overlap. Their session lock needs one
// backend for its life: the queue login's direct host. On a pooled URL the worker still starts;
// the runner logs the setting and each of their attempts is refused and alerted.
const exclusiveLock = createExclusiveLock({
  url: env.QUEUE_DATABASE_URL,
  applicationName: 'worker-exclusive',
});
await startRunner(boss, jobs, {
  catalogue: postgresCatalogue(database),
  pending: pendingJobs,
  context: { database, logger },
  reporter,
  notifier: postgresFailureNotifier(database),
  // P-1006 (TRX-782): `vendors.redis.publish_timeout_ms`, read when each job run starts.
  beforeRun: refreshPublishTimeout,
  exclusiveLock,
});
// "Run now" and "Retry" requests from the Jobs page (MOD-02-WRK-02, TRX-138).
const runRequests = startPollLoop({
  name: 'job_run_requests',
  intervalMs: RUN_REQUEST_INTERVAL_MS,
  logger,
  pass: () => processRunRequests({ database, queue: boss }),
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
  // P-1362: also deletes at AWS a FaceId the API indexed but could not record.
  pass: () =>
    pollLivenessTemplates({ database, queue: boss, vendor: () => livenessVendorForRun(database) }),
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

// P-1087 (TRX-863): the heartbeat the API's /health/worker reads, and the external alerts. Both
// need the API's Redis (required in production); without it neither runs, and outside local the
// worker says so once.
const redis = env.REDIS_URL ? new RedisClient(env.REDIS_URL) : null;
const alertChannels = alertChannelsFromEnv(process.env, {
  // `vendors.default.timeout_ms` (P-1005), read at each send.
  timeoutMs: () => readVendorTimeoutSql(database.sql, 'vendors.default.timeout_ms'),
});
if (redis) {
  warnOffChannels(env.APP_ENV, alertChannels.off, (message, fields) =>
    logger.warn(message, fields),
  );
} else if (env.APP_ENV !== 'local') {
  logger.warn('worker heartbeat and external alerts are off: REDIS_URL not set', {
    missing: ['REDIS_URL'],
  });
}
// P-1163 (TRX-937): each optional feature that is off says so once, outside local (names only).
warnOffFeatures(env.APP_ENV, WORKER_OPTIONAL_FEATURES, process.env, (message, fields) =>
  logger.warn(message, fields),
);
const heartbeat = redis
  ? startPollLoop({
      name: 'worker_heartbeat',
      intervalMs: WORKER_HEARTBEAT_INTERVAL_MS,
      logger,
      pass: () =>
        beat(redis, {
          version: env.APP_VERSION,
          timeoutMs: publishTimeoutMs,
          // P-1426 (TRX-1201): what site.publish would get, as A29 shows it.
          siteDeployer: () => siteDeployerState(database),
        }),
    })
  : null;
const alerts = redis
  ? startPollLoop({
      name: 'external_alerts',
      intervalMs: ALERT_POLL_INTERVAL_MS,
      logger,
      pass: () =>
        deliverAlerts({
          sql: database.sql,
          redis,
          channels: alertChannels.channels,
          appEnv: env.APP_ENV,
          consoleOrigin: env.ADMIN_CONSOLE_ORIGIN,
          logger,
          redisTimeoutMs: publishTimeoutMs,
        }),
    })
  : null;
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
// P-1089 (TRX-865): no completed checkin.escalate run for safety.escalate_stale_minutes alerts the
// safety desk and the super admins, even when the job is switched off. pgboss.job is read only.
const escalateStale = startPollLoop({
  name: 'checkin_escalate_stale',
  intervalMs: ESCALATE_STALE_POLL_INTERVAL_MS,
  logger,
  pass: () =>
    checkEscalateStaleness({
      queue: boss.getDb(),
      sql: database.sql,
      catalogue: postgresCatalogue(database),
      logger,
    }),
});

// P-1248 (TRX-1022): every new review case and prompt answer in review (migration 0347) becomes the
// console's `queue.counts`. LISTEN holds one session, so it uses the queue login's direct
// connection (QUEUE_DATABASE_URL: one more long-lived connection); the driver reconnects and
// listens again by itself, and each (re)listen is logged. Needs the API's Redis, as the heartbeat.
let queueListens = 0;
const queueRelay = redis ? createQueueRelay(redis, { timeoutMs: publishTimeoutMs }) : null;
const queueChanges = queueRelay
  ? await listenForQueueChanges({
      url: env.QUEUE_DATABASE_URL,
      onListen: () => {
        queueListens += 1;
        if (queueListens === 1) logger.info('admin queue changes: listening');
        else
          logger.warn('admin queue changes: listening again after a reconnect', {
            listens: queueListens,
          });
      },
      onPayload: (payload) => {
        void queueRelay.relay(payload).then(
          (outcome) => {
            if (outcome === 'malformed') logger.warn('admin queue change malformed, dropped');
          },
          (error: unknown) =>
            logger.warn('admin queue change not relayed', { error: errorLabel(error) }),
        );
      },
    })
  : null;

const shutdown = createShutdown({
  logger,
  steps: [
    () => runRequests.stop(),
    () => mediaPipeline.stop(),
    () => livenessTemplates.stop(),
    () => transcriptions.stop(),
    () => privacyEvidence.stop(),
    () => failedJobs.stop(),
    () => escalateStale.stop(),
    async () => {
      await queueChanges?.close();
      await heartbeat?.stop();
      await alerts?.stop();
      redis?.close();
    },
    () => boss.stop({ graceful: true, timeout: 20_000 }),
    () => exclusiveLock.close(),
    () => reporter.flush(2_000),
    () => database.close(),
  ],
  exit: (code) => process.exit(code),
});
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
