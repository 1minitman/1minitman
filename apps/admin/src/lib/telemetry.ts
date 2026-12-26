import type { ErrorInfo } from 'react';

/**
 * Error reporting as the console sees it (P-1088, TRX-864), the billing web app's
 * (`apps/web/src/lib/telemetry.ts`) mirrored. The vendor SDK stays behind this.
 */
export interface Reporter {
  /** Reports an unexpected error; `info` is React's component stack for a render error. */
  captureException(error: unknown, info?: ErrorInfo): void;
}

export interface TelemetryOptions {
  /** `VITE_ADMIN_SENTRY_DSN`; empty or absent turns reporting off. */
  dsn: string | undefined;
  environment: string;
  release: string | undefined;
}

let reporter: Promise<Reporter> | undefined;

/**
 * Turns error reporting on when a DSN is set (`VITE_ADMIN_SENTRY_DSN`). Without one nothing is
 * loaded and nothing is sent: local development, tests, and every environment until its DSN
 * exists. Call once, before the console renders.
 */
export const initTelemetry = ({ dsn, environment, release }: TelemetryOptions): void => {
  if (!dsn || reporter) return;
  reporter = import('./sentry').then(({ startSentry }) =>
    startSentry({ dsn, environment, release }),
  );
  // Reporting is best effort: if the SDK cannot load, the console carries on without it.
  reporter.catch(() => undefined);
};

/** Reports an error if reporting is on; an error raised while the SDK loads is sent once it has. */
export const reportError = (error: unknown, info?: ErrorInfo): void => {
  reporter?.then((active) => active.captureException(error, info)).catch(() => undefined);
};
