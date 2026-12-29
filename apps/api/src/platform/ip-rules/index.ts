import type { Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { ProblemError } from '../errors';
import type { AppEnv } from '../http/context';
import type { Logger } from '../logger';
import { contains, parseAddress, parseCidr, type ParsedCidr } from './match';

// The IP rule check (MOD-17-API-02, P-0771; TRX-546; MOD-17 plan §4.2 and rule 4; [ADM A32],
// [TR §13.1]; coordinator rulings of 21 Dec 2026). After the origin lock (which sets the client
// IP from CF-Connecting-IP alone) and before any route's rate limiter: a request whose client IP
// lies in a live deny rule for its surface's scope is refused with 403 `ip_blocked`, and nothing
// about the rule is answered. Scopes: `/v1` and `/public/v1` (the member WebSocket included) are
// `api`; `/webhooks` is `webhooks`; both also obey `all`. The admin surface is MOD-01's check
// (scope `admin` and `all`, with its allow-list); `/health` and `/ready` are not checked (ruling
// a). Allow rules restrict only the admin scope (MOD-01), so here a deny always wins.
//
// The API is the authority, without a restart: the live deny rules are held in a snapshot
// reloaded at most every `RULE_CACHE_MS`, and every request re-checks each rule's expiry, so an
// expired rule stops refusing at once (rule 4); a new or removed rule takes effect within the
// window, well inside rule 2's 60 s. A failed reload keeps the last good snapshot (no snapshot
// yet: nothing refused) and is logged once per streak of failures, with the snapshot's age, so a
// long-stale list is visible (ruling c: the platform has no gauge, so the age is in the log).

/**
 * How long a snapshot of the live deny rules is used before it is read again (ruling d: a code
 * constant). Five seconds keeps the database to one small read per instance every 5 s and puts a
 * new or removed rule into force well within the 60 s the plan allows (rule 2).
 */
export const RULE_CACHE_MS = 5_000;

export type IpRuleScope = 'api' | 'webhooks' | 'all';

/** A live deny rule as read from `ip_access_rules`. */
export interface IpDenyRule {
  cidr: string;
  scope: IpRuleScope;
  expiresAt: Date | null;
}

interface CachedRule {
  cidr: ParsedCidr;
  scope: IpRuleScope;
  expiresAt: number | null;
}

/** Reads the live deny rules (not removed, not expired) for the non-admin scopes. */
export type IpRuleLoader = () => Promise<IpDenyRule[]>;

export const postgresIpRuleLoader =
  (database: Database): IpRuleLoader =>
  async () =>
    (
      await database.db.execute<{
        cidr: string;
        scope: IpRuleScope;
        expires_at: string | null;
      }>(sql`
        SELECT cidr::text AS cidr, scope, expires_at FROM ip_access_rules
         WHERE list = 'deny' AND removed_at IS NULL AND scope IN ('api', 'webhooks', 'all')
           AND (expires_at IS NULL OR expires_at > now())`)
    ).map((row) => ({
      cidr: row.cidr,
      scope: row.scope,
      expiresAt: row.expires_at === null ? null : new Date(row.expires_at),
    }));

export interface IpRuleCheck {
  /** Whether a live deny rule refuses `ip` on `scope`; reloads the snapshot when it is due. */
  denied(ip: string | undefined, scope: 'api' | 'webhooks'): Promise<boolean>;
}

export interface IpRuleCheckOptions {
  load: IpRuleLoader;
  logger: Logger;
  now?: () => number;
  /** Tests only: a shorter window. */
  cacheMs?: number;
}

export const createIpRuleCheck = ({
  load,
  logger,
  now = Date.now,
  cacheMs = RULE_CACHE_MS,
}: IpRuleCheckOptions): IpRuleCheck => {
  let rules: CachedRule[] | null = null;
  let loadedAt = 0;
  let failing = false;
  let inFlight: Promise<void> | null = null;

  const reload = async () => {
    try {
      const fresh = await load();
      rules = fresh.flatMap((rule) => {
        const cidr = parseCidr(rule.cidr);
        return cidr
          ? [{ cidr, scope: rule.scope, expiresAt: rule.expiresAt?.getTime() ?? null }]
          : [];
      });
      loadedAt = now();
      if (failing) logger.info('ip rules reloaded after failures', { rules: rules.length });
      failing = false;
    } catch (error) {
      // Once per streak: the last good snapshot stays in force (none yet: nothing refused).
      if (!failing) {
        logger.error('ip rules reload failed; the last snapshot stays in force', {
          snapshot_age_ms: rules === null ? null : now() - loadedAt,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      failing = true;
      // Retry no sooner than the next window, so a database outage is not hammered.
      loadedAt = now();
    }
  };

  const fresh = async () => {
    if (rules !== null && now() - loadedAt < cacheMs) return;
    if (rules === null && failing && now() - loadedAt < cacheMs) return;
    inFlight ??= reload().finally(() => {
      inFlight = null;
    });
    await inFlight;
  };

  return {
    async denied(ip, scope) {
      await fresh();
      if (!rules || rules.length === 0 || !ip) return false;
      const address = parseAddress(ip);
      if (!address) return false;
      const at = now();
      return rules.some(
        (rule) =>
          (rule.scope === scope || rule.scope === 'all') &&
          (rule.expiresAt === null || rule.expiresAt > at) &&
          contains(rule.cidr, address),
      );
    },
  };
};

/** The scope a path is checked under; null for the admin surface and the system routes. */
export const scopeOfPath = (path: string): 'api' | 'webhooks' | null => {
  if (path === '/health' || path === '/ready' || path === '/health/worker') return null;
  if (path === '/admin/v1' || path.startsWith('/admin/v1/')) return null;
  if (path === '/webhooks' || path.startsWith('/webhooks/')) return 'webhooks';
  return 'api';
};

/** The middleware: mounted right after the origin lock (app.ts). */
export const ipRuleGuard =
  (check: IpRuleCheck): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    const scope = scopeOfPath(c.req.path);
    if (scope && (await check.denied(c.get('clientIp'), scope))) {
      throw new ProblemError('ip_blocked');
    }
    await next();
  };
