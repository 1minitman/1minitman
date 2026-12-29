import {
  CLOUDFLARE_PUSHED_LISTS,
  pushedToCloudflare,
  type CloudflarePushedList,
} from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { readWholeSetting } from '../config/settings';
import {
  CloudflarePlaceholderError,
  CloudflareRefusedError,
  CloudflareUnavailableError,
  edgeTargetOf,
  ownedNote,
  ruleIdOfNote,
  type EdgeIpRule,
  type IpAccessRulesPort,
} from '../edge/cloudflare';
import {
  jobFailedKey,
  postgresFailureNotifier,
  type FailureNotifier,
} from '../platform/failure-notifier';
import { defineJob } from '../platform/job';
import { errorLabel, type Logger } from '../platform/logger';
import { raiseStuckItems, STUCK_ITEM_HOURS } from '../platform/stuck-items';

// ip_rules.sync (MOD-17-WRK-01, P-1120; TRX-894; MOD-17 plan §4.3 rules 2, 4 and 16; GAP-MOD17-05).
// Copies the IP rules Cloudflare should hold to its IP Access Rules: each live deny rule of scope
// `all` (CLOUDFLARE_PUSHED_LISTS, deny only: coordinator ruling, 27 Dec 2026), and takes off the
// edge every rule of ours that has ended, been removed or no longer exists. Every other rule is
// "API only": the API enforces it (MOD-17-API-02) and it never goes to the edge.
//
// - Rule 2: an approval files a run in its transaction (ip-rules.ts in the API); the run-request
//   poller starts it within seconds. The `*/5` cron (migration 0188) catches anything missed.
// - It converges: list ours at Cloudflare, read the rows, create what is missing (a rule deleted
//   there by hand too), delete what should not be there and duplicates of our tag, and record
//   `cf_rule_id`, `synced_at` and `sync_error` per rule, each in its own statement; no transaction
//   is held during a call to Cloudflare. A second run makes no change at Cloudflare.
// - Rule 16: only rules tagged `1mm:ip_rule:<id>` are touched (the port lists only those, and
//   refuses to delete any other).
// - A refusal, a 429 or a 5xx on one rule records its code in `sync_error` (a fixed code, never
//   Cloudflare's text) and the run goes on; the next run tries again. A failed list throws before
//   anything is written: pg-boss retries, then `job.failed`. A rule still not synced after
//   `jobs.stuck_item_hours` raises `job.failed` (`item_stuck`, by its id).
// - Not configured (the PLACEHOLDER port in production, until MOD-17-OPS-01; coordinator ruling,
//   27 Dec 2026): the due rules get `sync_error = 'not_configured'` and the run completes, raising
//   one "Cloudflare not configured" notice a UTC day (`job.failed`, keyed by the date).

export const IP_RULES_SYNC_JOB = 'ip_rules.sync';
/** Below the 5-minute cron, so a stuck attempt ends before the next one is due. */
export const IP_RULES_SYNC_EXPIRE_SECONDS = 240;
/** Rules alerted as stuck per run. */
export const IP_RULES_STUCK_BATCH = 50;

/** The codes stored in `sync_error`: fixed codes only, never Cloudflare's text. */
export type SyncErrorCode =
  | 'rate_limited'
  | 'server_error'
  | 'unreachable'
  | 'limit_reached'
  | 'unsupported_prefix'
  | 'unauthorized'
  | 'not_configured';

/** The "Cloudflare not configured" notice's id: one a UTC day (`job.failed:ip_rules.sync:<id>`). */
export const NOT_CONFIGURED_NOTICE = 'cloudflare_not_configured';
export const notConfiguredNoticeId = (at: Date) =>
  `${NOT_CONFIGURED_NOTICE}:${at.toISOString().slice(0, 10)}`;

export const syncErrorOf = (error: unknown): SyncErrorCode => {
  if (error instanceof CloudflarePlaceholderError) return 'not_configured';
  if (error instanceof CloudflareUnavailableError) {
    if (error.kind === 'rate_limited') return 'rate_limited';
    return error.kind === 'server' ? 'server_error' : 'unreachable';
  }
  if (error instanceof CloudflareRefusedError) {
    if (error.code === 'invalid_target') return 'unsupported_prefix';
    if (error.code === 'limit_reached' || error.code === 'unauthorized') return error.code;
  }
  return 'server_error';
};

export interface IpRulesSyncOutcome {
  created: number;
  /** A rule Cloudflare already held (a duplicate refusal) taken as ours. */
  adopted: number;
  deleted: number;
  /** Rows recorded as in sync with a rule already at Cloudflare. */
  confirmed: number;
  /** Rules whose call failed this run (`sync_error` set). */
  failed: number;
  /** Rules marked `not_configured`. */
  notConfigured: number;
  stopped: 'not_configured' | 'aborted' | null;
}

export interface IpRulesSyncOptions {
  signal?: AbortSignal;
  /** Tests only: these rules and no others (the suites share a database). */
  onlyRules?: readonly string[];
  /** `job.failed` for a stuck rule and the not-configured notice; absent, none is written. */
  notifier?: FailureNotifier;
  /** Tests only: the clock of the not-configured notice's day. */
  now?: () => Date;
}

interface RuleRow {
  id: string;
  cidr: string;
  list: string;
  scope: string;
  live: boolean;
  cf_rule_id: string | null;
  synced: boolean;
  sync_error: string | null;
}

const PUSHED = Object.keys(CLOUDFLARE_PUSHED_LISTS);

export const syncIpRules = async (
  database: Database,
  edge: IpAccessRulesPort,
  logger: Logger,
  options: IpRulesSyncOptions = {},
): Promise<IpRulesSyncOutcome> => {
  const { signal, notifier } = options;
  const now = options.now ?? (() => new Date());
  const scope = options.onlyRules ? [...options.onlyRules] : null;
  const scoped = scope ? database.sql`AND id = ANY(${scope}::uuid[])` : database.sql``;
  const outcome: IpRulesSyncOutcome = {
    created: 0,
    adopted: 0,
    deleted: 0,
    confirmed: 0,
    failed: 0,
    notConfigured: 0,
    stopped: null,
  };

  const recordAt = (id: string, cfRuleId: string | null) => database.sql`
    UPDATE ip_access_rules SET cf_rule_id = ${cfRuleId}, synced_at = now(), sync_error = NULL
     WHERE id = ${id}::uuid`;
  const recordError = async (id: string, code: SyncErrorCode) => {
    await database.sql`UPDATE ip_access_rules SET sync_error = ${code} WHERE id = ${id}::uuid`;
    if (code === 'not_configured') outcome.notConfigured += 1;
    else outcome.failed += 1;
    logger.warn('ip rule not synced', { rule_id: id, code });
  };

  let atEdge: EdgeIpRule[];
  try {
    atEdge = await edge.listIpAccessRules(signal);
  } catch (error) {
    if (!(error instanceof CloudflarePlaceholderError)) throw error;
    const marked = await database.sql`
      UPDATE ip_access_rules SET sync_error = 'not_configured'
       WHERE scope = 'all' AND list::text = ANY(${PUSHED}::text[])
         AND sync_error IS DISTINCT FROM 'not_configured'
         AND CASE WHEN removed_at IS NULL AND (expires_at IS NULL OR expires_at > now())
                  THEN cf_rule_id IS NULL OR synced_at IS NULL
                  ELSE cf_rule_id IS NOT NULL END
         ${scoped}`;
    outcome.notConfigured = marked.count;
    if (notifier) {
      try {
        await notifier.jobFailed({
          job: IP_RULES_SYNC_JOB,
          jobId: notConfiguredNoticeId(now()),
          reason: 'not_configured',
        });
      } catch (notice) {
        logger.error('not-configured notice not written', { error: errorLabel(notice) });
      }
    }
    logger.warn('cloudflare not configured', { rules: marked.count });
    return { ...outcome, stopped: 'not_configured' };
  }

  const byRule = new Map<string, EdgeIpRule[]>();
  for (const rule of atEdge) {
    const id = ruleIdOfNote(rule.note);
    if (id) byRule.set(id, [...(byRule.get(id) ?? []), rule]);
  }
  const rows = await database.sql<RuleRow[]>`
    SELECT id::text AS id, cidr::text AS cidr, list::text AS list, scope, cf_rule_id,
           synced_at IS NOT NULL AS synced, sync_error,
           removed_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AS live
      FROM ip_access_rules
     WHERE (cf_rule_id IS NOT NULL
            OR (scope = 'all' AND list::text = ANY(${PUSHED}::text[]) AND removed_at IS NULL
                AND (expires_at IS NULL OR expires_at > now()))
            OR id::text = ANY(${[...byRule.keys()]}::text[]))
       ${scoped}
     ORDER BY created_at, id`;

  /** Deletes edge rules of ours; the code of the first failure, or null. */
  const deleteAll = async (rules: readonly EdgeIpRule[]): Promise<SyncErrorCode | null> => {
    let failure: SyncErrorCode | null = null;
    for (const rule of rules) {
      try {
        await edge.deleteIpAccessRule(rule, signal);
        outcome.deleted += 1;
      } catch (error) {
        failure ??= syncErrorOf(error);
      }
    }
    return failure;
  };

  /** A rule Cloudflare should hold: keep one of ours (no duplicates), or create it. */
  const keep = async (row: RuleRow, at: readonly EdgeIpRule[]) => {
    const kept = at.find((rule) => rule.id === row.cf_rule_id) ?? at[0];
    if (kept) {
      const extra = await deleteAll(at.filter((rule) => rule !== kept));
      if (extra) logger.warn('duplicate edge rule not deleted', { rule_id: row.id, code: extra });
      if (row.cf_rule_id !== kept.id || !row.synced || row.sync_error !== null) {
        await recordAt(row.id, kept.id);
        outcome.confirmed += 1;
      }
      return;
    }
    if (!edgeTargetOf(row.cidr)) return recordError(row.id, 'unsupported_prefix');
    try {
      const mode = CLOUDFLARE_PUSHED_LISTS[row.list as CloudflarePushedList];
      const made = await edge.createIpAccessRule({ ruleId: row.id, cidr: row.cidr, mode }, signal);
      await recordAt(row.id, made.id);
      outcome.created += 1;
    } catch (error) {
      if (error instanceof CloudflareRefusedError && error.code === 'duplicate') {
        // Another run made it first: take Cloudflare's copy as ours.
        try {
          const [held] = (await edge.listIpAccessRules(signal)).filter(
            (rule) => rule.note === ownedNote(row.id),
          );
          if (held) {
            await recordAt(row.id, held.id);
            outcome.adopted += 1;
            return;
          }
        } catch (again) {
          return recordError(row.id, syncErrorOf(again));
        }
      }
      await recordError(row.id, syncErrorOf(error));
    }
  };

  /** A rule Cloudflare should not hold: delete ours there, then clear its id. */
  const takeOff = async (row: RuleRow, at: readonly EdgeIpRule[]) => {
    const failure = await deleteAll(at);
    if (failure) return recordError(row.id, failure);
    if (row.cf_rule_id !== null || at.length > 0 || row.sync_error !== null) {
      await recordAt(row.id, null);
    }
  };

  const seen = new Set<string>();
  for (const row of rows) {
    if (signal?.aborted) return { ...outcome, stopped: 'aborted' };
    seen.add(row.id);
    const at = byRule.get(row.id) ?? [];
    if (row.live && pushedToCloudflare(row.list, row.scope)) await keep(row, at);
    else await takeOff(row, at);
  }
  // Tagged rules at Cloudflare whose row no longer exists (deleted, or never ours to keep).
  const unseen = [...byRule.keys()].filter((id) => !seen.has(id));
  const existing = new Set(
    unseen.length === 0
      ? []
      : (
          await database.sql<{ id: string }[]>`
            SELECT id::text AS id FROM ip_access_rules WHERE id::text = ANY(${unseen}::text[])`
        ).map((row) => row.id),
  );
  for (const id of unseen) {
    if (existing.has(id)) continue;
    const failure = await deleteAll(byRule.get(id)!);
    if (failure) logger.warn('orphan edge rule not deleted', { rule_id: id, code: failure });
  }

  if (notifier) {
    const hours = await readWholeSetting(database, STUCK_ITEM_HOURS);
    const stuck = await database.sql<{ id: string }[]>`
      SELECT id::text AS id FROM ip_access_rules t
       WHERE scope = 'all' AND list::text = ANY(${PUSHED}::text[])
         AND sync_error IS DISTINCT FROM 'not_configured'
         AND CASE WHEN removed_at IS NULL AND (expires_at IS NULL OR expires_at > now())
                  THEN (cf_rule_id IS NULL OR sync_error IS NOT NULL)
                       AND created_at <= now() - make_interval(hours => ${hours}::int)
                  ELSE cf_rule_id IS NOT NULL
                       AND COALESCE(removed_at, expires_at) <= now() - make_interval(hours => ${hours}::int)
             END
         ${scoped}
         AND NOT EXISTS (SELECT 1 FROM admin_notifications n
                          WHERE n.dedupe_key = ${jobFailedKey(IP_RULES_SYNC_JOB, '')} || t.id::text)
       ORDER BY created_at, id
       LIMIT ${IP_RULES_STUCK_BATCH}`;
    await raiseStuckItems(
      notifier,
      IP_RULES_SYNC_JOB,
      stuck.map((row) => row.id),
      logger,
    );
  }
  return outcome;
};

export const createIpRulesSync = (options: { edge: () => IpAccessRulesPort }) =>
  defineJob({
    name: IP_RULES_SYNC_JOB,
    expireInSeconds: IP_RULES_SYNC_EXPIRE_SECONDS,
    async handle(_payload, { database, logger, signal }) {
      const outcome = await syncIpRules(database, options.edge(), logger, {
        ...(signal ? { signal } : {}),
        notifier: postgresFailureNotifier(database),
      });
      logger.info('ip_rules.sync finished', { ...outcome });
    },
  });
