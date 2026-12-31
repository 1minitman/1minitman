import { isIP } from 'node:net';
import { userAgentFamily } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { CloudflarePlaceholderError } from '../edge/cloudflare';
import {
  EDGE_EVENT_ACTIONS,
  type EdgeSecurityEvent,
  type SecurityEventsPort,
} from '../edge/security-events';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';

// edge.import (MOD-17-WRK-01, P-1121; TRX-895; MOD-17 plan §4.2, every 15 minutes; [DDR B51]).
// Copies Cloudflare's security events into `edge_security_events` for the WAF page.
//
// - Two windows a run, pages oldest first, at most EDGE_IMPORT_MAX_PAGES in all: the overlap, the
//   last EDGE_IMPORT_OVERLAP_MS up to the newest event already imported (late events, a page split
//   at one instant), with at most a quarter of the pages; then everything after that newest event,
//   up to now, with the rest. So a run always moves on, even when the overlap alone holds more than
//   a run reads (an attack): it never re-reads the same window run after run (review). The first
//   run, or one after a long outage, reads from EDGE_IMPORT_FIRST_LOOKBACK_MS back.
// - Stored once: `(occurred_at, ray_id)` is unique (migration 0330), so reading an event again adds
//   nothing (`ON CONFLICT DO NOTHING`). A run that reads the same window twice changes nothing.
// - Stored pseudonymous, as the table's comment and 1MM-DB-06 require: the address becomes its /24
//   (IPv4) or /48 (IPv6) prefix inside the INSERT, so a full address is never written (0330's CHECK
//   refuses one); the user agent becomes its family (`userAgentFamily`, as the API's rollups); the
//   path loses its query string and fragment; a country is two capital letters or nothing; an
//   action outside the table's seven is skipped and counted.
// - Not configured (the PLACEHOLDER port in production, until MOD-17-OPS-01): the run records it
//   and stores nothing, without failing every 15 minutes; `ip_rules.sync` raises the daily
//   "Cloudflare not configured" notice for the same missing token. An unreachable, rate-limited or
//   refusing Cloudflare throws: pg-boss retries, then `job.failed`.

export const EDGE_IMPORT_JOB = 'edge.import';
/** Below the 15-minute cron, so a stuck attempt ends before the next one is due. */
export const EDGE_IMPORT_EXPIRE_SECONDS = 600;
/** How far before the newest imported event each run starts reading again. */
export const EDGE_IMPORT_OVERLAP_MS = 10 * 60_000;
/** How far back the first run (or one after a long outage) reads. */
export const EDGE_IMPORT_FIRST_LOOKBACK_MS = 24 * 60 * 60_000;
/** Events per page. */
export const EDGE_IMPORT_PAGE_SIZE = 1000;
/** Pages per run; the next run continues. */
export const EDGE_IMPORT_MAX_PAGES = 20;
/** The longest path and host stored. */
const PATH_MAX = 512;
const HOST_MAX = 253;
const RULE_NAME_MAX = 200;

export interface EdgeImportOutcome {
  /** Events read from Cloudflare. */
  read: number;
  /** Rows added (a re-read event adds none). */
  stored: number;
  /** Events skipped for an action the table does not allow. */
  skipped: number;
  pages: number;
  /** Pages after the newest stored event were left for the next run. */
  more: boolean;
  /** The overlap held more than its share of pages; late events beyond it are not read again. */
  overlapCapped: boolean;
  /** The PLACEHOLDER port in production: nothing read or stored. */
  notConfigured: boolean;
}

const ACTIONS: ReadonlySet<string> = new Set(EDGE_EVENT_ACTIONS);

/** The request path without its query string or fragment, at most PATH_MAX characters. */
export const pathOnly = (path: string | undefined): string | null => {
  if (!path) return null;
  const cut = Math.min(
    ...[path.indexOf('?'), path.indexOf('#')].filter((at) => at >= 0),
    path.length,
  );
  return path.slice(0, Math.min(cut, PATH_MAX)) || null;
};

/** A country as two capital letters; Cloudflare's unknown (`XX`) and Tor (`T1`) give none. */
export const countryOf = (country: string | undefined): string | null => {
  const code = country?.trim().toUpperCase() ?? '';
  return /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : null;
};

/**
 * The client address, only when `inet` takes it (it is truncated in the INSERT). An IPv6 zone id
 * (`fe80::1%eth0`) passes `isIP` but not the cast (P-1355).
 */
export const addressOf = (ip: string | undefined): string | null =>
  ip && !ip.includes('%') && isIP(ip) ? ip : null;

export const importEdgeEvents = async (
  database: Database,
  port: SecurityEventsPort,
  logger: Logger,
  options: { now?: Date; signal?: AbortSignal; pageSize?: number; maxPages?: number } = {},
): Promise<EdgeImportOutcome> => {
  const now = options.now ?? new Date();
  const pageSize = options.pageSize ?? EDGE_IMPORT_PAGE_SIZE;
  const maxPages = options.maxPages ?? EDGE_IMPORT_MAX_PAGES;
  const outcome: EdgeImportOutcome = {
    read: 0,
    stored: 0,
    skipped: 0,
    pages: 0,
    more: false,
    overlapCapped: false,
    notConfigured: false,
  };
  // As ISO 8601 text, whatever the client's type parsers make of a timestamptz.
  const [newest] = await database.sql<{ at: string | null }[]>`
    SELECT to_json(max(occurred_at)) #>> '{}' AS at
      FROM edge_security_events WHERE ray_id IS NOT NULL`;
  const floor = now.getTime() - EDGE_IMPORT_FIRST_LOOKBACK_MS;
  const newestMs = newest?.at ? Date.parse(newest.at) : Number.NaN;
  const hasNewest = Number.isFinite(newestMs) && newestMs > floor;

  /** Stores one page: an unknown action, or an event without a ray id, is skipped and counted. */
  const store = async (events: readonly EdgeSecurityEvent[]) => {
    const kept: EdgeSecurityEvent[] = [];
    for (const event of events) {
      // A NULL or empty key never conflicts, so such an event would be stored again every run.
      if (ACTIONS.has(event.action) && event.rayId.trim() !== '') kept.push(event);
      else outcome.skipped += 1;
    }
    if (kept.length === 0) return;
    // One JSON parameter for the page, typed column by column in SQL (a null address or ASN
    // inside a parameter array has no type postgres.js can infer).
    const payload = JSON.stringify(
      kept.map((e) => ({
        occurred_at: e.occurredAt.toISOString(),
        ray_id: e.rayId,
        rule_id: e.ruleId,
        rule_name: e.ruleName?.slice(0, RULE_NAME_MAX) ?? null,
        action: e.action,
        ip: addressOf(e.clientIp),
        asn: Number.isInteger(e.asn) && e.asn! > 0 ? e.asn : null,
        country: countryOf(e.country),
        user_agent_family: userAgentFamily(e.userAgent),
        host: e.host?.slice(0, HOST_MAX) || null,
        path: pathOnly(e.path),
      })),
    );
    const rows = await database.sql<{ n: number }[]>`
      WITH added AS (
        INSERT INTO edge_security_events
          (occurred_at, ray_id, rule_id, rule_name, action, ip_prefix, asn, country,
           user_agent_family, host, path)
        SELECT occurred_at, ray_id, rule_id, rule_name, action,
               CASE WHEN ip IS NULL THEN NULL
                    ELSE network(set_masklen(ip, CASE family(ip) WHEN 4 THEN 24 ELSE 48 END))
               END,
               asn, country, user_agent_family, host, path
          FROM jsonb_to_recordset(${payload}::jsonb) AS t(
                 occurred_at timestamptz, ray_id text, rule_id text, rule_name text, action text,
                 ip inet, asn integer, country text, user_agent_family text, host text, path text)
        ON CONFLICT (occurred_at, ray_id) DO NOTHING
        RETURNING 1
      )
      SELECT count(*)::int AS n FROM added`;
    outcome.stored += rows[0]?.n ?? 0;
  };

  /** Reads one window within a page budget, storing each page; true when pages were left. */
  const readWindow = async (since: Date, until: Date, budget: number): Promise<boolean> => {
    let cursor: string | undefined;
    let used = 0;
    do {
      if (options.signal?.aborted || outcome.notConfigured) return false;
      let page;
      try {
        page = await port.listSecurityEvents(
          { since, until, limit: pageSize, ...(cursor ? { cursor } : {}) },
          options.signal,
        );
      } catch (error) {
        if (error instanceof CloudflarePlaceholderError) {
          outcome.notConfigured = true;
          return false;
        }
        throw error;
      }
      used += 1;
      outcome.pages += 1;
      outcome.read += page.events.length;
      await store(page.events);
      cursor = page.next;
      if (cursor && used >= budget) return true;
    } while (cursor);
    return false;
  };

  if (hasNewest) {
    const overlapBudget = Math.max(1, Math.floor(maxPages / 4));
    const from = new Date(Math.max(newestMs - EDGE_IMPORT_OVERLAP_MS, floor));
    outcome.overlapCapped = await readWindow(from, new Date(newestMs), overlapBudget);
  }
  if (!outcome.notConfigured) {
    const from = new Date(hasNewest ? newestMs : floor);
    outcome.more = await readWindow(from, now, Math.max(1, maxPages - outcome.pages));
  }
  if (outcome.skipped > 0) {
    logger.warn('edge.import skipped events (unknown action or no ray id)', {
      skipped: outcome.skipped,
    });
  }
  return outcome;
};

export const createEdgeImport = (options: { events: () => SecurityEventsPort }) =>
  defineJob({
    name: EDGE_IMPORT_JOB,
    expireInSeconds: EDGE_IMPORT_EXPIRE_SECONDS,
    async handle(_payload, { database, logger, signal }) {
      const outcome = await importEdgeEvents(database, options.events(), logger, {
        ...(signal ? { signal } : {}),
      });
      logger.info('edge.import finished', { ...outcome });
    },
  });
