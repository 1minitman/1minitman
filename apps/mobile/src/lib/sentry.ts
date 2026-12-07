import * as Sentry from '@sentry/react-native';
import * as Updates from 'expo-updates';
import type { ComponentType } from 'react';
import { appInfo } from './app-info';
import { env } from './env';
import { shouldReport, toAppError } from './errors';

type SentryEvent = Parameters<NonNullable<Sentry.ReactNativeOptions['beforeSend']>>[0];
type SentryBreadcrumb = Parameters<NonNullable<Sentry.ReactNativeOptions['beforeBreadcrumb']>>[0];

/**
 * Crash reports carry ids only: no names, e-mails, phone numbers, message text, tokens or
 * coordinates (1MM-STD-12 section 3.1). So the request data, the person and anything a
 * breadcrumb captured from a request or the console are removed before an event leaves the
 * device. What remains: the stack, the release, the tags below and the request id.
 */
export const scrubEvent = <T extends SentryEvent>(event: T): T => {
  delete event.request;
  delete event.user;
  delete event.server_name;
  return event;
};

/** Keeps navigation and lifecycle breadcrumbs; drops those that can hold what a person typed. */
export const scrubBreadcrumb = (breadcrumb: SentryBreadcrumb): SentryBreadcrumb | null => {
  if (breadcrumb.category === 'console') return null;
  if (breadcrumb.category === 'fetch' || breadcrumb.category === 'xhr') {
    // The method and status are enough to follow a fault; the URL can carry ids and queries.
    const { method, status_code } = (breadcrumb.data ?? {}) as Record<string, unknown>;
    return { ...breadcrumb, data: { method, status_code } };
  }
  return breadcrumb;
};

let started = false;

/** True once Sentry is running. False when no DSN is set: every call below is then a no-op. */
export const isSentryOn = () => started;

/**
 * Starts crash reporting, once, before the first screen. With an empty `EXPO_PUBLIC_SENTRY_DSN`
 * nothing is started and nothing is sent.
 */
export const initSentry = (dsn: string | undefined = env.sentryDsn): boolean => {
  if (started || !dsn) return started;
  Sentry.init({
    dsn,
    environment: appInfo.env,
    sendDefaultPii: false,
    // Screenshots and view hierarchies show a person's profile and messages.
    attachScreenshot: false,
    attachViewHierarchy: false,
    // Performance tracing is decided with the monitoring module; errors only until then.
    tracesSampleRate: 0,
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
  });
  // Ties a fault to one update (1MM-STD-19 section 8.2 rule 2).
  Sentry.setTags({
    'update.id': Updates.updateId ?? 'embedded',
    'update.channel': Updates.channel ?? 'none',
    'update.runtime': Updates.runtimeVersion ?? appInfo.version,
    'update.embedded': String(Updates.isEmbeddedLaunch),
  });
  started = true;
  if (Updates.isEmergencyLaunch) {
    Sentry.captureMessage('Emergency launch: fell back to the embedded bundle', {
      level: 'error',
      tags: { 'update.emergency_reason': Updates.emergencyLaunchReason ?? 'unknown' },
    });
  }
  return started;
};

/**
 * Reports a failure when it is one worth a report (1MM-STD-13 section 6.1 rule 4), with the
 * request id as a tag so support can find it. Expected outcomes are not reported.
 */
export const reportError = (thrown: unknown): void => {
  if (!started) return;
  const error = toAppError(thrown);
  if (!shouldReport(error)) return;
  Sentry.captureException(error.cause ?? error, {
    tags: {
      reason: error.reason,
      ...(error.requestId ? { request_id: error.requestId } : {}),
      ...(error.status === null ? {} : { status: String(error.status) }),
    },
  });
};

/** Wraps the root layout so an error while rendering is caught and reported. */
export const withSentry = <P extends Record<string, unknown>>(
  Root: ComponentType<P>,
): ComponentType<P> => (started ? Sentry.wrap(Root) : Root);
