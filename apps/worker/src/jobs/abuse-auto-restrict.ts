import {
  enqueueNotification,
  settleAccountStatus,
  withWorkerTx,
  type Database,
  type SanctionAccountStatus,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';
import type { Logger } from '../platform/logger';
import { accountSignalFromProcess, type WorkerAccountSignal } from '../realtime/account-signal';

// `abuse.auto_restrict` (MOD-09-WRK-followup-abuse-auto-restrict, P-0680, TRX-460; GAP-MOD09-30;
// MOD-09 rules 8 and 30; TR §13.4 "auto-restrict the account pending review"), every minute
// (migration 0214). The member API records an `abuse_rule_hits` row with `action_taken`
// `auto_restrict` in the member's own transaction; that committed row is the request (the API
// login cannot reach pg-boss). Each run takes the waiting hits, member by member, each member in
// its own transaction, and:
//
// - restricts the member with no end, pending review: a system `moderation_actions` row (`restrict`,
//   reason `abuse_rule`, the rule's key and version in the note), an `account_restrictions` row
//   (every scope; source `money_reports` for the `money.reports` rule, plan rule 8, else
//   `rules_engine`), `users.status` by the account rules shared with the API, N21 as a moderator's
//   restriction sends (coordinator: an automated decision is told, and can be appealed), and a
//   system audit row `member.restriction.create`, as `restrictions.expire` writes its own;
// - opens the review: an `abuse_rule_hit` case on the safety desk whose source is the restriction,
//   due after `safety.auto_restrict_case_sla_minutes` (24 h, proposed: GAP-MOD09-84). The case
//   holds the restriction: a dismissal lifts it, a moderator's restriction or suspension replaces
//   it (P-0680, safety-cases);
// - stamps the hits with the restriction.
//
// A member who already has a live restriction is not restricted again: the hits are stamped with
// it, and its open `abuse_rule_hit` case, if any, is raised to the due time again. A banned or
// deleted member's hits are stamped and nothing else. Members are read with no lock, then each is
// locked (`users`, then the hits `SKIP LOCKED`, the order of every sanction write), so two runs
// restrict each member once between them; `uq_restriction_live` is the backstop.

export const ABUSE_AUTO_RESTRICT_JOB = 'abuse.auto_restrict';
/** Members read per round; each is handled in its own short transaction. */
export const AUTO_RESTRICT_BATCH = 100;
/** The sanction reason of an automatic restriction (0214; not a minor category, P-0695). */
export const AUTO_RESTRICT_REASON = 'abuse_rule';
/** Plan rule 8: the money-report rule's restrictions carry their own source. */
export const MONEY_REPORTS_RULE = 'money.reports';
/** The member's notice, as a moderator's restriction sends it (N21, "Restricted"). */
export const RESTRICTED_NOTICE = 'N21';
/** The audit action, as MOD-05's restrict writes it. */
export const AUTO_RESTRICT_AUDIT = 'member.restriction.create';
/** The case opened for the review, and its priority (a money report's severity, 4). */
export const AUTO_RESTRICT_CASE_KIND = 'abuse_rule_hit';
export const AUTO_RESTRICT_CASE_PRIORITY = 4;
export const CASE_SLA_KEY = 'safety.auto_restrict_case_sla_minutes';
/** 0214's seed, a proposed default (GAP-MOD09-84): a non-urgent report reason's 24 hours. */
export const DEFAULT_CASE_SLA_MINUTES = 1440;
/** Every scope `ck_restr_scope` allows, as A11's restrict without a scope. */
export const ALL_SCOPES = [
  'new_conversations',
  'direct_specs',
  'group_posts',
  'discovery',
  'spotlight',
] as const;
/** Statuses whose hits are stamped and left: a ban or a deletion already says more. */
const SKIPPED: ReadonlySet<string> = new Set(['banned', 'deleted']);

export interface AutoRestricted {
  memberId: string;
  /** The restriction made, or the live one the hits joined; null when skipped. */
  restrictionId: string | null;
  outcome: 'restricted' | 'joined' | 'skipped';
  caseId: string | null;
  hits: number;
  status: SanctionAccountStatus;
}

export interface AutoRestrictOutcome {
  members: AutoRestricted[];
  rounds: number;
}

type Hit = {
  id: string;
  key: string;
  version: number;
  surface: string;
};

const ids = (values: readonly string[]) => `{${values.join(',')}}`;

/** The case's SLA from `remote_config`; a missing or malformed value is the seed. */
export const caseSlaMinutes = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_CASE_SLA_MINUTES;

/** "abuse rule money.reports v3 on report": the rule and where it fired, never the text. */
export const autoRestrictNote = (hits: readonly Hit[]): string => {
  const seen = [...new Set(hits.map((h) => `${h.key} v${h.version} on ${h.surface}`))];
  return `abuse rule ${seen.join('; ')}`.slice(0, 2000);
};

/**
 * One member's waiting hits, in one transaction. Null when there is nothing left to take (another
 * run has them, or they were taken meanwhile).
 */
export const autoRestrictOne = (
  database: Database,
  memberId: string,
  options: { onlyHits?: readonly string[] } = {},
): Promise<AutoRestricted | null> =>
  withWorkerTx(database, async (tx) => {
    const [member] = await tx.execute<{ status: SanctionAccountStatus }>(sql`
      SELECT status::text AS status FROM users WHERE id = ${memberId}::uuid FOR UPDATE`);
    if (!member) return null;
    const only = options.onlyHits ? sql`AND h.id = ANY(${ids(options.onlyHits)}::bigint[])` : sql``;
    const hits = await tx.execute<Hit>(sql`
      SELECT h.id::text AS id, r.key, r.version, h.surface
        FROM abuse_rule_hits h JOIN abuse_rules r ON r.id = h.rule_id
       WHERE h.user_id = ${memberId}::uuid AND h.action_taken = 'auto_restrict'
         AND h.restriction_handled_at IS NULL ${only}
       ORDER BY h.id
         FOR UPDATE OF h SKIP LOCKED`);
    if (hits.length === 0) return null;
    const stamp = (restrictionId: string | null) =>
      tx.execute(sql`
        UPDATE abuse_rule_hits
           SET restriction_handled_at = now(), restriction_id = ${restrictionId}::uuid
         WHERE id = ANY(${ids(hits.map((h) => h.id))}::bigint[])`);
    const done = (
      outcome: AutoRestricted['outcome'],
      restrictionId: string | null,
      caseId: string | null,
      status: SanctionAccountStatus,
    ): AutoRestricted => ({ memberId, restrictionId, outcome, caseId, hits: hits.length, status });

    if (SKIPPED.has(member.status)) {
      await stamp(null);
      return done('skipped', null, null, member.status);
    }
    const [config] = await tx.execute<{ value: unknown }>(sql`
      SELECT value FROM remote_config WHERE key = ${CASE_SLA_KEY}`);
    const due = sql`now() + make_interval(mins => ${caseSlaMinutes(config?.value)}::int)`;

    // A row past its end that `restrictions.expire` has not reached yet still holds the unique
    // slot: it is closed here as expired, as MOD-05's restrict does.
    await tx.execute(sql`
      UPDATE account_restrictions SET lifted_at = now()
       WHERE user_id = ${memberId}::uuid AND kind = 'restricted' AND lifted_at IS NULL
         AND ends_at IS NOT NULL AND ends_at <= now()`);
    const [live] = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM account_restrictions
       WHERE user_id = ${memberId}::uuid AND kind = 'restricted' AND lifted_at IS NULL
       FOR UPDATE`);
    if (live) {
      // Already restricted (by a moderator, or by an earlier hit): no second restriction and no
      // second N21. Its open review, if it is one of ours, is due again.
      const [open] = await tx.execute<{ id: string }>(sql`
        UPDATE moderation_cases SET sla_due_at = LEAST(sla_due_at, ${due})
         WHERE kind = ${AUTO_RESTRICT_CASE_KIND}::case_kind_t
           AND source_table = 'account_restrictions' AND source_id = ${live.id}::uuid
           AND status IN ('queued', 'claimed', 'awaiting_member')
        RETURNING id::text AS id`);
      await stamp(live.id);
      return done('joined', live.id, open?.id ?? null, member.status);
    }

    const [reason] = await tx.execute<{ member_message_key: string | null }>(sql`
      SELECT member_message_key FROM decision_reasons
       WHERE domain = 'sanction' AND code = ${AUTO_RESTRICT_REASON} AND is_active`);
    if (!reason) throw new Error(`sanction reason ${AUTO_RESTRICT_REASON} is missing or inactive`);
    const source = hits.some((h) => h.key === MONEY_REPORTS_RULE)
      ? 'money_reports'
      : 'rules_engine';
    const note = autoRestrictNote(hits);
    // The restriction's id first: the case's source is the restriction, the ledger row names the
    // case, and the restriction names the ledger row.
    const [ids0] = await tx.execute<{ restriction_id: string }>(sql`
      SELECT uuid_v7()::text AS restriction_id`);
    const restrictionId = ids0!.restriction_id;
    const [opened] = await tx.execute<{ id: string }>(sql`
      INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                    country, status, sla_due_at)
      VALUES (${AUTO_RESTRICT_CASE_KIND}::case_kind_t, ${memberId}::uuid, 'account_restrictions',
              ${restrictionId}::uuid, ${AUTO_RESTRICT_CASE_PRIORITY},
              (SELECT country FROM users WHERE id = ${memberId}::uuid), 'queued', ${due})
      RETURNING id::text AS id`);
    const caseId = opened!.id;
    const [action] = await tx.execute<{ id: string }>(sql`
      INSERT INTO moderation_actions (case_id, actor_kind, target_user_id, target_type, target_id,
                                      action, reason_code, note)
      VALUES (${caseId}::uuid, 'system', ${memberId}::uuid, 'user', ${memberId}::uuid, 'restrict',
              ${AUTO_RESTRICT_REASON}, ${note})
      RETURNING id::text AS id`);
    await tx.execute(sql`
      INSERT INTO account_restrictions (id, user_id, kind, scope, source, reason_code,
                                        member_message_key, action_id, ends_at)
      VALUES (${restrictionId}::uuid, ${memberId}::uuid, 'restricted',
              ${ids([...ALL_SCOPES])}::text[], ${source}, ${AUTO_RESTRICT_REASON},
              ${reason.member_message_key}, ${action!.id}::uuid, NULL)`);
    const status = await settleAccountStatus(tx, memberId, member.status);
    await enqueueNotification(tx, {
      templateCode: RESTRICTED_NOTICE,
      recipient: { kind: 'member', userId: memberId },
      params: {},
      dedupeKey: `sanction:${restrictionId}:created`,
    });
    // The chained audit log, as `restrictions.expire` writes it: actor `system`, no admin. The
    // rule key stays in the ledger note; the audit row names the restriction and the case.
    await tx.execute(sql`
      INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, before, after)
      VALUES ('system', ${AUTO_RESTRICT_AUDIT}, 'user', ${memberId},
              ${JSON.stringify({ status: member.status })}::jsonb,
              ${JSON.stringify({
                status,
                restriction_id: restrictionId,
                reason_code: AUTO_RESTRICT_REASON,
                scope: ALL_SCOPES,
                ends_at: null,
                source,
                case_id: caseId,
              })}::jsonb)`);
    await stamp(restrictionId);
    return done('restricted', restrictionId, caseId, status);
  });

/**
 * Every member with waiting hits, round after round until a round handles nothing. `onlyHits` is
 * for tests that share a database with other suites.
 */
export const autoRestrictFromHits = async (
  database: Database,
  {
    batchSize = AUTO_RESTRICT_BATCH,
    signal,
    accountSignal,
    logger,
    onlyHits,
  }: {
    batchSize?: number;
    signal?: AbortSignal;
    accountSignal?: WorkerAccountSignal | null;
    logger?: Pick<Logger, 'warn' | 'error'>;
    onlyHits?: readonly string[];
  } = {},
): Promise<AutoRestrictOutcome> => {
  const scope = onlyHits ? ids(onlyHits) : null;
  const members: AutoRestricted[] = [];
  const failed = new Set<string>();
  let rounds = 0;
  for (;;) {
    if (signal?.aborted) break;
    const skip = failed.size > 0 ? ids([...failed]) : null;
    const candidates = await database.sql<{ user_id: string }[]>`
      SELECT user_id::text AS user_id
        FROM abuse_rule_hits
       WHERE action_taken = 'auto_restrict' AND restriction_handled_at IS NULL
         AND user_id IS NOT NULL
         AND (${scope}::bigint[] IS NULL OR id = ANY(${scope}::bigint[]))
         AND (${skip}::uuid[] IS NULL OR user_id <> ALL(${skip}::uuid[]))
       GROUP BY user_id
       ORDER BY min(id)
       LIMIT ${batchSize}`;
    rounds += 1;
    let handled = 0;
    for (const { user_id: memberId } of candidates) {
      if (signal?.aborted) break;
      let done: AutoRestricted | null;
      try {
        done = await autoRestrictOne(database, memberId, onlyHits ? { onlyHits } : {});
      } catch (error) {
        // One member's failure leaves their hits waiting for the next run and never stops the
        // others. The member's id is not logged: the hit count and the error only.
        failed.add(memberId);
        logger?.error('automatic restriction failed; retried next run', {
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!done) continue;
      handled += 1;
      members.push(done);
      if (done.outcome === 'restricted' && accountSignal) {
        // After the commit: the member's sockets and entitlement cache. A failure is logged and
        // changes nothing else; the next read sees the restriction anyway.
        try {
          await accountSignal.changed(done.memberId, done.status);
        } catch (error) {
          logger?.warn('automatic restriction follow-up failed', {
            restriction_id: done.restrictionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    // A round that handled nothing ends the run: what is left is locked elsewhere right now.
    if (handled === 0) break;
  }
  return { members, rounds };
};

/**
 * `abuse.auto_restrict` (catalogue row from 0214: every minute). The API Redis connection is
 * opened when a run starts and closed when it ends, as `restrictions.expire` does.
 */
export const createAbuseAutoRestrict = (deps: {
  accountSignal: () => WorkerAccountSignal | null;
}) =>
  defineJob({
    name: ABUSE_AUTO_RESTRICT_JOB,
    async handle(_payload, { database, logger, signal }) {
      const accountSignal = deps.accountSignal();
      try {
        const outcome = await autoRestrictFromHits(database, { signal, accountSignal, logger });
        const count = (kind: AutoRestricted['outcome']) =>
          outcome.members.filter((m) => m.outcome === kind).length;
        logger.info('abuse rule hits handled', {
          restricted: count('restricted'),
          joined: count('joined'),
          skipped: count('skipped'),
          rounds: outcome.rounds,
        });
      } finally {
        accountSignal?.close();
      }
    },
  });

export const abuseAutoRestrict = createAbuseAutoRestrict({
  accountSignal: accountSignalFromProcess,
});
