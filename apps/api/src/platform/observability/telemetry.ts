import * as Sentry from '@sentry/bun';
import {
  scrubSentryBreadcrumb,
  scrubSentryEvent,
  scrubTelemetry,
  scrubTelemetryText,
  SENTRY_DATA_COLLECTION,
} from '@1minitman/redaction/telemetry';

/**
 * Tracing and error reporting for the API [TR §14], DEC-003, TRX-097: the Sentry SDK the worker
 * already uses (`@sentry/bun`, `apps/worker/src/platform/reporter.ts`), with its tracing turned on.
 * A request is one span (`http.server`) that continues the caller's `sentry-trace`; every query
 * on an instrumented postgres.js pool is a child span of it, so one trace joins a request to its
 * queries. Traces go to Sentry because no other backend is named (GAP-MOD00-12, TRX-097): no new
 * vendor, no new cost.
 */

/** The span of one request, as the observe middleware sees it. */
export interface RequestSpan {
  /** Names the span after the matched route once routing is done. */
  setRoute(method: string, routeKey: string): void;
  setStatus(status: number): void;
}

export interface TraceHeaders {
  sentryTrace?: string;
  baggage?: string;
}

export interface ErrorTags {
  request_id: string;
  route: string;
  /** The problem's registry code (P-1088, 1MM-STD-13 section 7.5). */
  reason?: string;
}

export interface CaptureOptions {
  /** Groups the events into one issue (P-1088: `[reason, route]` for a handled 5xx). */
  fingerprint?: string[];
}

export interface Telemetry {
  readonly enabled: boolean;
  /** Runs `handler` inside the request span, joined to the caller's trace. */
  traceRequest<T>(
    request: { method: string; requestId: string; headers: TraceHeaders },
    handler: (span: RequestSpan) => Promise<T>,
  ): Promise<T>;
  /** Reports an unexpected error with ids only: never a body, header, query or user field. */
  captureException(error: unknown, tags: ErrorTags, options?: CaptureOptions): void;
  /** Wraps a postgres.js `sql` so its queries become child spans of the active request span. */
  instrumentSql<T>(sql: T): T;
  /** Sends what is queued before the process exits; resolves false on timeout. */
  flush(timeoutMs: number): Promise<boolean>;
}

const noopSpan: RequestSpan = { setRoute: () => undefined, setStatus: () => undefined };

/** Used when no DSN is configured (local development, tests): nothing is traced or sent. */
export const noopTelemetry: Telemetry = {
  enabled: false,
  traceRequest: (_request, handler) => handler(noopSpan),
  captureException: () => undefined,
  instrumentSql: (sql) => sql,
  flush: () => Promise.resolve(true),
};

export interface SentryTelemetryOptions {
  /** `SENTRY_DSN_API`; empty or absent turns telemetry off. */
  dsn?: string;
  environment: string;
  release: string;
  /** Share of requests traced when the caller sent no sampling decision. */
  tracesSampleRate: number;
  /** Replaces the network transport (tests). */
  transport?: Sentry.BunOptions['transport'];
  /** Uniform in [0, 1) for the sampling decision; replaced in tests. */
  random?: () => number;
}

/**
 * Integrations are chosen, not defaulted: the Bun server integrations would open a second request
 * span with the full URL, and the console integration would copy log lines into breadcrumbs.
 * Outbound `fetch` (vendor calls) stays, as child spans with the query string scrubbed.
 */
const integrations = () => [
  Sentry.eventFiltersIntegration(),
  Sentry.functionToStringIntegration(),
  Sentry.linkedErrorsIntegration(),
  Sentry.dedupeIntegration(),
  Sentry.onUncaughtExceptionIntegration(),
  Sentry.onUnhandledRejectionIntegration(),
  Sentry.fetchIntegration(),
];

/** Sentry for the API [TR §14], DEC-003 (free plan, EU region), traces per TRX-097. */
export const createSentryTelemetry = (options: SentryTelemetryOptions): Telemetry => {
  if (!options.dsn) return noopTelemetry;
  const random = options.random ?? Math.random;
  Sentry.initWithoutDefaultIntegrations({
    dsn: options.dsn,
    environment: options.environment,
    release: options.release,
    integrations: integrations(),
    tracesSampleRate: options.tracesSampleRate,
    // The API is public, so `sentry-trace` and `baggage` come from anyone. A caller's `-1` flag or
    // `sentry-sample_rand` must not force every request into the span quota: the decision is the
    // API's own roll, returned as a boolean so no inherited sample rand is compared with it. The
    // trace id is still continued, so a sampled caller span joins a sampled API span.
    tracesSampler: () => random() < options.tracesSampleRate,
    // Outbound calls go to vendors: they get no trace headers (trace id, release, public key).
    tracePropagationTargets: [],
    dataCollection: SENTRY_DATA_COLLECTION,
    // One rule for the API and the worker (`@1minitman/redaction/telemetry`).
    beforeSend: (event) => scrubSentryEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubSentryBreadcrumb(breadcrumb),
    beforeSendSpan: (span) => ({
      ...span,
      name: scrubTelemetryText(span.name),
      attributes: scrubTelemetry(span.attributes) as typeof span.attributes,
    }),
    ...(options.transport ? { transport: options.transport } : {}),
  });

  return {
    enabled: true,
    traceRequest: (request, handler) =>
      Sentry.withIsolationScope(() =>
        Sentry.continueTrace(
          { sentryTrace: request.headers.sentryTrace, baggage: request.headers.baggage },
          () =>
            Sentry.startSpan(
              {
                name: request.method,
                op: 'http.server',
                forceTransaction: true,
                attributes: {
                  'http.request.method': request.method,
                  request_id: request.requestId,
                },
              },
              (span) =>
                handler({
                  setRoute(method, routeKey) {
                    span.updateName(`${method} ${routeKey}`);
                    span.setAttribute('http.route', routeKey);
                  },
                  setStatus(status) {
                    Sentry.setHttpStatus(span, status);
                  },
                }),
            ),
        ),
      ),
    captureException(error, tags, captureOptions) {
      Sentry.withScope((scope) => {
        scope.setTags({
          request_id: tags.request_id,
          route: tags.route,
          ...(tags.reason !== undefined ? { reason: tags.reason } : {}),
        });
        if (captureOptions?.fingerprint) scope.setFingerprint(captureOptions.fingerprint);
        Sentry.captureException(error);
      });
    },
    instrumentSql: (sql) => Sentry.instrumentPostgresJsSql(sql, { requireParentSpan: true }),
    flush: (timeoutMs) => Sentry.flush(timeoutMs),
  };
};
