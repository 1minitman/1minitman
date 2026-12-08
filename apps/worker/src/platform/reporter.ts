import * as Sentry from '@sentry/bun';
import {
  scrubSentryBreadcrumb,
  scrubSentryEvent,
  SENTRY_DATA_COLLECTION,
} from '@1minitman/redaction/telemetry';

/** Tags that identify a failed attempt. Ids only: never the payload or personal data. */
export interface FailureTags {
  job: string;
  job_id: string;
  attempt: number;
}

/** Error tracking port. The worker reports to Sentry [TR §14] (DEC-003). */
export interface ErrorReporter {
  capture(error: unknown, tags: FailureTags): void;
  /** Sends what is queued before the process exits; resolves false on timeout. */
  flush(timeoutMs: number): Promise<boolean>;
}

/** Used when no DSN is configured (local development, tests). */
export const noopReporter: ErrorReporter = {
  capture: () => undefined,
  flush: () => Promise.resolve(true),
};

export interface SentryReporterOptions {
  /** `SENTRY_DSN_WORKER`; empty or absent turns reporting off. */
  dsn?: string;
  environment: string;
  release: string;
  /** Replaces the network transport (tests). */
  transport?: Sentry.BunOptions['transport'];
}

/**
 * Sentry for the worker [TR §14], DEC-003. Tracing is not enabled here: traces go to Sentry from
 * the API (TRX-097, MOD-00-API-09); job spans are left for later (GAP-MOD00-12).
 *
 * Nothing but the error, its stack and the tags above leaves the worker. The collection settings
 * and the two hooks are the API's, from one definition (`@1minitman/redaction/telemetry`): no
 * user fields, headers, bodies, query parameters, database values, queue arguments or local
 * variables are collected, and every event and breadcrumb is scrubbed of credentials, e-mail
 * addresses and sensitive fields and loses the host name, the module list and the device,
 * operating system and locale contexts (GAP-MOD00-74). A `console` line written past the logger
 * sends no breadcrumb.
 */
export const createSentryReporter = (options: SentryReporterOptions): ErrorReporter => {
  if (!options.dsn) return noopReporter;
  Sentry.init({
    dsn: options.dsn,
    environment: options.environment,
    release: options.release,
    dataCollection: SENTRY_DATA_COLLECTION,
    beforeSend: (event) => scrubSentryEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubSentryBreadcrumb(breadcrumb),
    ...(options.transport ? { transport: options.transport } : {}),
  });
  return {
    capture(error, tags) {
      Sentry.withScope((scope) => {
        scope.setTags({ job: tags.job, job_id: tags.job_id, attempt: tags.attempt });
        Sentry.captureException(error);
      });
    },
    flush: (timeoutMs) => Sentry.flush(timeoutMs),
  };
};
