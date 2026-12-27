import type { AdminNetworkWaf } from '@1minitman/contracts';
import type { Logger } from '../../../platform/logger';
import {
  WafUnavailableError,
  type StoredWafStatus,
  type WafReader,
  type WafStatusCache,
  type WafStore,
} from './ports';

// GET /admin/v1/network/waf (MOD-17-API-06, P-1120; rule 18; GAP-MOD17-03). Cloudflare is read at
// most once a minute: a stored status younger than that is used as it is; otherwise Cloudflare is
// asked, with a 3 s bound, and its answer stored (Redis `edge:waf:status`). When it cannot be
// reached, the page is still a 200: the last known status with its time, or `unknown`. The events
// and the drift come from PostgreSQL either way. Nothing here writes at Cloudflare (rule 16).

/** A stored status younger than this is used without asking Cloudflare. */
export const WAF_FRESH_MS = 60_000;
/** How long Cloudflare may take to answer before the last known status is shown. */
export const WAF_READ_TIMEOUT_MS = 3_000;

export interface WafReads {
  status(): Promise<AdminNetworkWaf>;
}

export interface WafReadsDeps {
  store: WafStore;
  /** Absent (no Redis): nothing is stored, so Cloudflare is asked on each read (rule 18 holds). */
  cache?: WafStatusCache;
  reader: WafReader;
  logger?: Pick<Logger, 'warn'>;
  /** Tests only. */
  now?: () => Date;
  timeoutMs?: number;
}

const errorKind = (error: unknown) =>
  error instanceof WafUnavailableError
    ? error.kind
    : error instanceof Error
      ? error.name
      : 'unknown';

/** Cloudflare's answer, or a WafUnavailableError('timeout') once the bound passes. */
const bounded = async (reader: WafReader, timeoutMs: number) => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.wafStatus(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new WafUnavailableError('timeout'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const createWafReads = (deps: WafReadsDeps): WafReads => {
  const now = deps.now ?? (() => new Date());
  const timeoutMs = deps.timeoutMs ?? WAF_READ_TIMEOUT_MS;

  /** The stored status, or null: a Redis that cannot answer reads as nothing stored. */
  const stored = async (): Promise<StoredWafStatus | null> => {
    try {
      return deps.cache ? await deps.cache.get() : null;
    } catch (error) {
      deps.logger?.warn('waf status cache unreadable', { error: errorKind(error) });
      return null;
    }
  };

  /** The status to show and whether it is live. */
  const edge = async (): Promise<{ live: boolean; value: StoredWafStatus | null }> => {
    const last = await stored();
    const at = now();
    if (last && at.getTime() - new Date(last.fetched_at).getTime() < WAF_FRESH_MS) {
      return { live: true, value: last };
    }
    try {
      const value = {
        fetched_at: at.toISOString(),
        snapshot: await bounded(deps.reader, timeoutMs),
      };
      await deps.cache?.set(value).catch((error: unknown) => {
        deps.logger?.warn('waf status not stored', { error: errorKind(error) });
      });
      return { live: true, value };
    } catch (error) {
      deps.logger?.warn('waf status unavailable', { error: errorKind(error) });
      return { live: false, value: last };
    }
  };

  return {
    async status() {
      const [{ live, value }, events, sync] = await Promise.all([
        edge(),
        deps.store.events24h(),
        deps.store.sync(),
      ]);
      const snapshot = value?.snapshot ?? null;
      return {
        status: !value ? 'unknown' : live ? 'live' : 'last_known',
        checked_at: value ? new Date(value.fetched_at).toISOString() : null,
        zone: snapshot ? { plan: snapshot.plan, settings: snapshot.settings } : null,
        rules: snapshot?.rules ?? [],
        usage: snapshot?.usage ?? [],
        events_24h: events,
        sync,
      };
    },
  };
};
