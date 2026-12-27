import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import {
  otpFailoverState,
  readVendorDownThreshold,
  vendorOutage,
  type FailoverState,
  type QuerySql,
} from '@1minitman/db';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { notifySuperAdmins } from '../platform/super-admins';

// `vendor.health` (MOD-02-WRK-01, [TR §11], TRX-153): every minute, probe each vendor that has a
// `probe_url`, write one `vendor_health_checks` row per probe, and tell the super admins when the
// OTP SMS failover turns on or off (GAP-MOD02-32, GAP-MOD02-33), and when a probed vendor goes
// down or recovers (P-1087, TRX-863).

/** A probe that has not answered after this long failed (GAP-MOD02-32: fixed, not a key). */
export const PROBE_TIMEOUT_MS = 5_000;
export const VENDOR_FAILOVER_TYPE = 'vendor.failover';
/** `vendor.down_threshold` failed probes in a row (P-1087): priority 1, once per outage. */
export const VENDOR_DOWN_TYPE = 'vendor.down';
/** The first good probe after an outage (P-1087): priority 2, once per outage. */
export const VENDOR_RECOVERED_TYPE = 'vendor.recovered';

/** What a probe stores: no body, header or address, ever. */
export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  /** `http_<status>`, `timeout` or `network` (GAP-MOD02-32). */
  detail: string;
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * The `probe_url` of a vendor's settings as a URL to probe, or null. Only https, and never one
 * that carries a user name or password: probes are credential-free (GAP-MOD02-32).
 */
export const probeTarget = (settings: unknown): URL | null => {
  const raw = (settings as { probe_url?: unknown } | null)?.probe_url;
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return url;
};

/** One GET; ok on 2xx or 3xx (redirects are not followed). The body is never read. */
export const probe = async (
  fetcher: Fetch,
  url: URL,
  { timeoutMs = PROBE_TIMEOUT_MS, now = () => performance.now() } = {},
): Promise<ProbeResult> => {
  const started = now();
  const elapsed = () => Math.max(0, Math.round(now() - started));
  try {
    const response = await fetcher(url.href, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => undefined);
    const ok = response.status >= 200 && response.status < 400;
    return { ok, latencyMs: elapsed(), detail: `http_${response.status}` };
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    const timedOut = name === 'TimeoutError' || name === 'AbortError';
    return { ok: false, latencyMs: elapsed(), detail: timedOut ? 'timeout' : 'network' };
  }
};

export interface VendorHealthOutcome {
  probed: number;
  failed: number;
  /** Set when this run turned the failover on or off. */
  changed: 'on' | 'off' | null;
  notified: number;
  /** Vendors whose `vendor.down` this run wrote (P-1087). */
  down: string[];
  /** Vendors whose `vendor.recovered` this run wrote (P-1087). */
  recovered: string[];
}

const switched = (before: FailoverState, after: FailoverState): 'on' | 'off' | null => {
  if (before.failing === after.failing || before.primary !== after.primary) return null;
  return after.failing ? 'on' : 'off';
};

/**
 * One run. Probes run side by side, so a run takes at most the probe timeout. Rows are written
 * only when every probe has an outcome; a stop (SIGTERM) before that writes nothing.
 *
 * The failover state is read before and after the rows are written; a change raises
 * `vendor.failover` to the super admins, priority 1, titled `<from> → <to>` (vendor codes), once
 * per change: the dedupe key names the probe that started the streak, or, when the failover
 * turns off, the failing streak it ended.
 */
export const checkVendors = async (
  sql: QuerySql,
  {
    fetcher,
    logger,
    signal,
    timeoutMs,
  }: { fetcher: Fetch; logger: Logger; signal?: AbortSignal; timeoutMs?: number },
): Promise<VendorHealthOutcome> => {
  const vendors = await sql<{ vendor: string; settings: unknown }[]>`
    SELECT vendor, settings FROM vendor_settings ORDER BY vendor`;
  const targets = vendors.flatMap(({ vendor, settings }) => {
    const url = probeTarget(settings);
    return url ? [{ vendor, url }] : [];
  });
  const before = await otpFailoverState(sql);
  const results = await Promise.all(
    targets.map(async ({ vendor, url }) => ({
      vendor,
      ...(await probe(fetcher, url, timeoutMs === undefined ? {} : { timeoutMs })),
    })),
  );
  if (signal?.aborted) {
    return { probed: 0, failed: 0, changed: null, notified: 0, down: [], recovered: [] };
  }
  if (results.length > 0) {
    await sql`
      INSERT INTO vendor_health_checks ${sql(
        results.map(({ vendor, ok, latencyMs, detail }) => ({
          vendor,
          ok,
          latency_ms: latencyMs,
          detail,
        })),
      )}`;
  }
  const after = await otpFailoverState(sql, before);
  const changed = switched(before, after);
  let notified = 0;
  if (changed) {
    const streak = changed === 'on' ? after.streakStartId : before.streakStartId;
    notified = await notifySuperAdmins(sql, {
      type: VENDOR_FAILOVER_TYPE,
      title: `${before.active ?? '-'} → ${after.active ?? '-'}`,
      link: ADMIN_NOTICE_LINKS.vendors(),
      dedupeKey: `${VENDOR_FAILOVER_TYPE}:${changed}:${streak ?? 'none'}`,
    });
  }
  const outages = await notifyOutages(
    sql,
    results.map((result) => result.vendor),
  );
  const failed = results.filter((result) => !result.ok);
  logger.info('vendor probes', {
    probed: results.length,
    failed: failed.map((result) => `${result.vendor}:${result.detail}`),
    failover: after.failing,
    ...(changed ? { changed, notified } : {}),
    ...(outages.down.length > 0 ? { down: outages.down } : {}),
    ...(outages.recovered.length > 0 ? { recovered: outages.recovered } : {}),
  });
  return { probed: results.length, failed: failed.length, changed, notified, ...outages };
};

/**
 * P-1087 (TRX-863): each probed vendor's two newest runs of equal outcomes. A run of
 * `vendor.down_threshold` failed probes or more raises `vendor.down` (priority 1); the first good
 * probe after such a run raises `vendor.recovered` (priority 2). The dedupe keys name the outage's
 * first probe, so each is written once per outage, however many runs see it. Returns the vendors
 * whose notice this run wrote (to at least one super admin).
 */
export const notifyOutages = async (
  sql: QuerySql,
  vendors: readonly string[],
): Promise<{ down: string[]; recovered: string[] }> => {
  const told = { down: [] as string[], recovered: [] as string[] };
  if (vendors.length === 0) return told;
  const threshold = await readVendorDownThreshold(sql);
  for (const vendor of vendors) {
    const outage = await vendorOutage(sql, vendor, threshold);
    if (outage.downSince !== null) {
      const written = await notifySuperAdmins(sql, {
        type: VENDOR_DOWN_TYPE,
        title: vendor,
        link: ADMIN_NOTICE_LINKS.vendors(),
        dedupeKey: `${VENDOR_DOWN_TYPE}:${vendor}:${outage.downSince}`,
      });
      if (written > 0) told.down.push(vendor);
    }
    if (outage.recoveredFrom !== null) {
      const written = await notifySuperAdmins(sql, {
        type: VENDOR_RECOVERED_TYPE,
        title: vendor,
        link: ADMIN_NOTICE_LINKS.vendors(),
        dedupeKey: `${VENDOR_RECOVERED_TYPE}:${vendor}:${outage.recoveredFrom}`,
        priority: 2,
      });
      if (written > 0) told.recovered.push(vendor);
    }
  }
  return told;
};

export const createVendorHealth = ({ fetcher }: { fetcher: Fetch }) =>
  defineJob({
    name: 'vendor.health',
    // Every minute: an attempt never outlives the next run.
    expireInSeconds: 50,
    handle: async (_payload, { database, logger, signal }) => {
      await checkVendors(database.sql, { fetcher, logger, ...(signal ? { signal } : {}) });
    },
  });
