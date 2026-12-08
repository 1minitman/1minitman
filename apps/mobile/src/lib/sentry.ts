import { scrubDeep } from '@1minitman/redaction';
import * as Sentry from '@sentry/react-native';
import * as Updates from 'expo-updates';
import type { ComponentType } from 'react';
import { appInfo } from './app-info';
import { env } from './env';
import { shouldReport, toAppError, withoutCause } from './errors';

type SentryEvent = Parameters<NonNullable<Sentry.ReactNativeOptions['beforeSend']>>[0];
type SentryBreadcrumb = Parameters<NonNullable<Sentry.ReactNativeOptions['beforeBreadcrumb']>>[0];

/**
 * Crash reports carry ids only: no names, e-mails, phone numbers, message text, tokens or
 * coordinates (1MM-STD-12 section 3.1). Before an event leaves the device the request, the
 * person and the device name are removed, and everything that remains (the exception text,
 * breadcrumbs, tags, extra data) goes through the scrubbing rule every runtime shares (`@1minitman/redaction`): fields
 * with a sensitive name are dropped, and addresses, e-mail addresses, credentials and long
 * numbers are cut out of every string. Stack frames keep their file names.
 */
export const scrubEvent = <T extends SentryEvent>(event: T): T => {
  const { request: _request, user: _user, server_name: _serverName, ...rest } = event;
  return scrubDeep(rest) as T;
};

/**
 * Console breadcrumbs can hold anything a screen logged, so they are dropped. A request
 * breadcrumb keeps its method and status only. Every other breadcrumb (navigation, lifecycle)
 * is scrubbed, so a deep link loses its query and any token-like path segment.
 */
export const scrubBreadcrumb = (breadcrumb: SentryBreadcrumb): SentryBreadcrumb | null => {
  if (breadcrumb.category === 'console') return null;
  if (breadcrumb.category === 'fetch' || breadcrumb.category === 'xhr') {
    const { method, status_code } = (breadcrumb.data ?? {}) as Record<string, unknown>;
    return { ...breadcrumb, data: { method, status_code } };
  }
  return scrubDeep(breadcrumb) as SentryBreadcrumb;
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
    // The hooks above run in JavaScript. A native crash is sent by the iOS or Android SDK
    // underneath, with the breadcrumbs that layer collected itself, and never passes through
    // them. So the native layer records no requests: iOS would otherwise keep the address of
    // every call. What is left there is lifecycle and system events, which hold no data.
    enableNetworkBreadcrumbs: false,
    enableCaptureFailedRequests: false,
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
  // Only an Error is sent: its stack places the fault. Any other thrown value (a response body,
  // an object) would be serialised into the report, so it is left out and the AppError, which
  // holds a code and a request id only, is sent in its place, without that value attached.
  Sentry.captureException(error.cause instanceof Error ? error.cause : withoutCause(error), {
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
