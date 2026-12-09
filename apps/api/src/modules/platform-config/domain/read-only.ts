import { isWindowActive, type MaintenanceWindowRow } from './bootstrap';
import { PLATFORMS, type Platform } from './flags';

// Read-only mode for member writes (MOD-02 rule 12; DEC-012 (a): `maintenance_windows` is the
// authority for the app, the web app and API read-only mode; TRX-135).

/**
 * With no end time, a refused write is retried after the edge life of `GET /v1/config` (60 s,
 * TRX-132 (4)): the soonest a client can learn that the window has ended. The website's forms use
 * the same rule (MOD-02-API-03).
 */
export const READ_ONLY_RETRY_AFTER_SECONDS = 60;

export type ReadOnlyState = { readOnly: false } | { readOnly: true; retryAfterSeconds: number };

/** The `X-Client-Platform` value when it is one of `platform_t`, else undefined. */
export const clientPlatform = (header: string | undefined): Platform | undefined =>
  (PLATFORMS as readonly string[]).includes(header ?? '') ? (header as Platform) : undefined;

/**
 * Rule 12. A write is refused while an active window with `read_only` covers the caller's
 * platform. A caller that names no platform is refused while any such window is active, whatever
 * its platforms: read-only mode protects the data, so an unknown client gets no way round it.
 * `Retry-After` is the time until the last of those windows ends, rounded up, or the default when
 * one has no end.
 */
export const readOnlyState = (
  windows: readonly MaintenanceWindowRow[],
  platform: Platform | undefined,
  now: Date,
): ReadOnlyState => {
  const blocking = windows.filter(
    (window) =>
      window.readOnly &&
      (platform === undefined
        ? PLATFORMS.some((each) => isWindowActive(window, each, now))
        : isWindowActive(window, platform, now)),
  );
  if (blocking.length === 0) return { readOnly: false };
  if (blocking.some((window) => window.endsAt === null)) {
    return { readOnly: true, retryAfterSeconds: READ_ONLY_RETRY_AFTER_SECONDS };
  }
  const last = Math.max(...blocking.map((window) => window.endsAt!.getTime()));
  return { readOnly: true, retryAfterSeconds: Math.ceil((last - now.getTime()) / 1000) };
};
