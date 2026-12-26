import * as Sentry from '@sentry/react';
import type { ErrorInfo } from 'react';
import type { Reporter } from './telemetry';
import { scrubDeep } from '@1minitman/redaction';

/**
 * The Sentry SDK for the admin console [TR §14], 1MM-STD-12 section 7.5 (P-1088, TRX-864): the
 * billing web app's setup (`apps/web/src/lib/sentry.ts`, 1MM-ADR-0036, DEC-003) mirrored, and
 * stricter. This file is its own chunk: `telemetry.ts` imports it only when a DSN is set, so a
 * build without one never downloads it.
 *
 * Errors only. No session replay, no feedback widget, no tracing. Breadcrumbs are navigation only:
 * no clicks, console, fetch or XHR, because console screens name members, and redaction cannot
 * catch a name in free text.
 */

/** The request headers an event may keep: the browser and its version, nothing else. */
const KEPT_HEADERS = new Set(['user-agent']);

type Scrubbable = Sentry.ErrorEvent | Sentry.Breadcrumb;

interface Loose {
  user?: unknown;
  extra?: Record<string, unknown>;
  request?: {
    cookies?: unknown;
    data?: unknown;
    query_string?: unknown;
    headers?: Record<string, unknown>;
  };
}

/**
 * Everything that leaves the browser passes here (`beforeSend`, `beforeBreadcrumb`); if this
 * throws, the SDK drops the event. Both nets of `scrubDeep` run over the whole event; then the
 * parts no report needs are removed outright: the user, cookies, form data, the query string,
 * every header but the browser's, and the copy the SDK makes of a thrown or rejected object
 * (`extra.__serialized__`: an API response body, as often as not).
 */
export const scrubEvent = <E extends Scrubbable>(event: E): E => {
  const kept = Object.entries((event as Loose).request?.headers ?? {}).filter(([name]) =>
    KEPT_HEADERS.has(name.toLowerCase()),
  );
  const out = scrubDeep(event) as E & Loose;
  delete out.user;
  if (out.extra) delete out.extra.__serialized__;
  if (out.request) {
    delete out.request.cookies;
    delete out.request.data;
    delete out.request.query_string;
    if (out.request.headers) out.request.headers = Object.fromEntries(kept);
  }
  return out;
};

/** The breadcrumbs the console records: navigation (history) only (P-1088, question 8). */
export const ADMIN_BREADCRUMBS = {
  console: false,
  dom: false,
  fetch: false,
  xhr: false,
  sentry: false,
  history: true,
} as const;

/**
 * The second net behind `ADMIN_BREADCRUMBS`: a breadcrumb that is not a navigation is dropped,
 * whatever made it; a navigation is scrubbed.
 */
export const keepBreadcrumb = (breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null =>
  breadcrumb.category === 'navigation' ? scrubEvent(breadcrumb) : null;

/** Integrations are chosen, not defaulted. */
const integrations = () => [
  Sentry.eventFiltersIntegration(),
  Sentry.functionToStringIntegration(),
  Sentry.linkedErrorsIntegration(),
  Sentry.dedupeIntegration(),
  Sentry.globalHandlersIntegration(),
  Sentry.httpContextIntegration(),
  Sentry.breadcrumbsIntegration(ADMIN_BREADCRUMBS),
];

export interface SentryOptions {
  dsn: string;
  environment: string;
  release: string | undefined;
}

export const startSentry = ({ dsn, environment, release }: SentryOptions): Reporter => {
  Sentry.init({
    dsn,
    environment,
    ...(release ? { release } : {}),
    defaultIntegrations: false,
    integrations: integrations(),
    // The same refusals as the web app's and the API's, where a browser has the category.
    // Headers are cut down to the browser name in `scrubEvent`.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    // The API takes no trace headers from the console, and vendors never get them.
    tracePropagationTargets: [],
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => keepBreadcrumb(breadcrumb),
  });
  return {
    captureException: (error, info?: ErrorInfo) => {
      if (info) Sentry.captureReactException(error, info);
      else Sentry.captureException(error);
    },
  };
};
