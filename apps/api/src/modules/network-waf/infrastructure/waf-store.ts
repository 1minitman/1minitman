import type { Database } from '@1minitman/db';
import { CLOUDFLARE_PUSHED_LISTS } from '@1minitman/contracts';
import { sql } from 'drizzle-orm';
import type { WafStore } from '../application/ports';

// The WAF page's own reads (MOD-17-API-06, P-1120; rule 18), from PostgreSQL on the admin pool, so
// they show whether or not Cloudflare answers: the imported edge events of the last 24 hours by
// rule (`edge_security_events`, filled by `edge.import`), and the IP rules' drift against
// Cloudflare from the sync columns `ip_rules.sync` keeps (GAP-MOD17-05: only deny rules of scope
// `all` are pushed; every other live rule is "API only" and never drift).

/** The most drift entries listed, newest first; `drift_count` counts them all. */
export const WAF_DRIFT_ENTRIES = 100;

type Row = Record<string, unknown>;
const PUSHED = `{${Object.keys(CLOUDFLARE_PUSHED_LISTS).join(',')}}`;
const iso = (v: unknown) =>
  v === null || v === undefined ? null : new Date(v as string).toISOString();

/** Each rule with its drift kind, or null when it is in sync or never pushed. */
const DRIFT = sql`
  WITH rules AS (
    SELECT id, cidr, list, sync_error, cf_rule_id, synced_at, created_at,
           COALESCE(removed_at, expires_at) AS ended_at,
           removed_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AS live,
           scope = 'all' AND list::text = ANY(${PUSHED}::text[]) AS pushed
      FROM ip_access_rules),
  drift AS (
    SELECT id, cidr, list, sync_error,
           CASE WHEN live THEN created_at ELSE ended_at END AS since,
           CASE WHEN sync_error IS NOT NULL THEN 'error'
                WHEN live THEN 'pending'
                ELSE 'removal_pending' END AS kind
      FROM rules
     WHERE pushed AND (
             (live AND (cf_rule_id IS NULL OR synced_at IS NULL OR sync_error IS NOT NULL))
          OR (NOT live AND cf_rule_id IS NOT NULL)))`;

export const createWafStore = (database: Database): WafStore => ({
  async events24h() {
    const rows = (await database.db.execute(sql`
      SELECT rule_id, max(rule_name) AS rule_name,
             count(*) FILTER (WHERE action = 'block')::int AS blocked,
             count(*) FILTER (WHERE action IN ('challenge', 'js_challenge', 'managed_challenge'))::int
               AS challenged,
             count(*) FILTER (WHERE action = 'log')::int AS logged
        FROM edge_security_events
       WHERE occurred_at > now() - interval '24 hours'
       GROUP BY rule_id
       ORDER BY count(*) DESC, rule_id
       LIMIT 200`)) as unknown as Row[];
    return rows.map((row) => ({
      rule_id: row.rule_id as string,
      rule_name: (row.rule_name as string | null) ?? null,
      blocked: Number(row.blocked),
      challenged: Number(row.challenged),
      logged: Number(row.logged),
    }));
  },

  async sync() {
    const [summary] = (await database.db.execute(sql`
      ${DRIFT}
      SELECT (SELECT count(*) FROM drift)::int AS drift_count,
             (SELECT max(synced_at) FROM rules WHERE pushed) AS last_synced_at,
             (SELECT count(*) FROM rules WHERE live AND NOT pushed)::int AS api_only_count`)) as unknown as Row[];
    const entries = (await database.db.execute(sql`
      ${DRIFT}
      SELECT id::text AS rule_id, cidr::text AS cidr, list::text AS list, kind, since, sync_error
        FROM drift ORDER BY since DESC, id LIMIT ${WAF_DRIFT_ENTRIES}`)) as unknown as Row[];
    const driftCount = Number(summary!.drift_count);
    return {
      state: driftCount > 0 ? 'drift' : 'in_sync',
      drift_count: driftCount,
      last_synced_at: iso(summary!.last_synced_at),
      api_only_count: Number(summary!.api_only_count),
      entries: entries.map((row) => ({
        rule_id: row.rule_id as string,
        cidr: row.cidr as string,
        list: row.list as 'allow' | 'deny',
        kind: row.kind as 'pending' | 'error' | 'removal_pending',
        since: iso(row.since)!,
        sync_error: (row.sync_error as string | null) ?? null,
      })),
    };
  },
});
