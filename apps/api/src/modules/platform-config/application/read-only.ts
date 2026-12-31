import { errorLabel, type Logger } from '../../../platform/logger';
import type { Platform } from '../domain/flags';
import { readOnlyState, type ReadOnlyState } from '../domain/read-only';
import type { BootstrapSource } from './bootstrap';

// The read-only gate for member writes (MOD-02-API-04; rule 12, TRX-135).

/**
 * How long the windows read for the gate are kept. Each write would otherwise read the table;
 * a window started or cancelled in A31 takes effect within this, well inside rule 3's 60 s.
 * Whether a kept window has started or ended is decided again on every request.
 */
export const READ_ONLY_CACHE_MS = 5_000;

export type ReadOnlyGate = (platform: Platform | undefined) => Promise<ReadOnlyState>;

export const createReadOnlyGate = (deps: {
  source: Pick<BootstrapSource, 'maintenanceWindows'>;
  logger: Logger;
  now?: () => Date;
}): ReadOnlyGate => {
  const now = deps.now ?? (() => new Date());
  let kept: {
    at: number;
    windows: Awaited<ReturnType<BootstrapSource['maintenanceWindows']>>;
  } | null = null;

  return async (platform) => {
    const at = now();
    if (!kept || at.getTime() - kept.at >= READ_ONLY_CACHE_MS) {
      try {
        kept = { at: at.getTime(), windows: await deps.source.maintenanceWindows(at) };
      } catch (error) {
        // Fail open: the write itself needs the same database, so a 503 here would only hide
        // the real failure. Kept windows, if any, still apply.
        deps.logger.warn('maintenance windows unreadable; read-only mode not checked', {
          error: errorLabel(error),
        });
        if (!kept) return { readOnly: false };
      }
    }
    return readOnlyState(kept.windows, platform, at);
  };
};
