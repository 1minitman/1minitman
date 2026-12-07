import * as Sentry from '@sentry/react';
import type { ErrorInfo } from 'react';
import type { Reporter } from './telemetry';
import { scrubDeep } from './scrub';

/**
 * The Sentry SDK for the web app [TR §14], 1MM-ADR-0036, DEC-003. This file is its own chunk:
 * `telemetry.ts` imports it only when a DSN is set, so a build without one never downloads it.
 *
 * Errors only. No session replay, no feedback widget, no tracing: none is asked for, and each
 * would send more than an error report needs.
 */

/** The request headers an event may keep: the browser and its version, nothing else. */
const KEPT_HEADERS = new Set(['user-agent']);

type Scrubbable = Sentry.ErrorEvent | Sentry.Breadcrumb;

/** No user, cookie, form data, query string or referrer leaves the browser; text is scrubbed. */
const scrubEvent = <E extends Scrubbable>(event: E): E => {
  const out = scrubDeep(event) as E & {
    user?: unknown;
    request?: { cookies?: unknown; data?: unknown; query_string?: unknown; headers?: object };
  };
  delete out.user;
  if (out.request) {
    delete out.request.cookies;
    delete out.request.data;
    delete out.request.query_string;
    if (out.request.headers) {
      out.request.headers = Object.fromEntries(
        Object.entries(out.request.headers).filter(([name]) =>
          KEPT_HEADERS.has(name.toLowerCase()),
        ),
      );
    }
  }
  return out;
};

/**
 * Integrations are chosen, not defaulted: no console capture (a log line can quote anything).
 * Clicks, navigation and requests stay as breadcrumbs, as selectors and query-free addresses.
 */
const integrations = () => [
  Sentry.eventFiltersIntegration(),
  Sentry.functionToStringIntegration(),
  Sentry.linkedErrorsIntegration(),
  Sentry.dedupeIntegration(),
  Sentry.globalHandlersIntegration(),
  Sentry.httpContextIntegration(),
  Sentry.breadcrumbsIntegration(),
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
    // The same refusals as the API's (`DATA_COLLECTION` in its telemetry.ts), where a browser
    // has the category. Headers are cut down to the browser name in `scrubEvent`.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    // The API takes no trace headers from this app, and vendors never get them.
    tracePropagationTargets: [],
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubEvent(breadcrumb),
  });
  return {
    captureException: (error, info?: ErrorInfo) => {
      if (info) Sentry.captureReactException(error, info);
      else Sentry.captureException(error);
    },
  };
};
