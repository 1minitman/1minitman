import { enqueueNotification, withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { Logger } from '../platform/logger';
import { planName } from './member-copy';

// `billing.period_end` (P-1285, TRX-1059; MOD-10 plan §4.3 rule 7; GAP-MOD10-52, -55). A web
// (Flutterwave) cancel or downgrade is applied by `billing.sync` at once at Flutterwave (the plan
// stops renewing there, `flutterwave-sync.ts` applyPlanChange) and kept on our row until the
// period end: `cancel_at_period_end`, with `scheduled_plan_code` for a downgrade. Every five
// minutes (migration 0350) this job ends each such row whose period has ended:
// - the row leaves the live statuses (`uq_subs_one_live`) as `lapsed`, as a store plan's
//   EXPIRATION does, so the member can subscribe again: a downgraded member to the lower plan
//   through its checkout (GAP-MOD10-55: Flutterwave cannot move a plan to a cheaper one). Its
//   cancel and scheduled-change columns are kept as history (coordinator, 30 Dec 2026);
// - one `lapsed` event says which ended (`cancel` or `downgrade`) and what was scheduled;
// - the subscription's live grants are revoked through `revoke_entitlement` (rule 4), which
//   recomputes the role at once (not at the hourly drift sweep, GAP-MOD10-23) and runs BL6's hide
//   on the plan drop (migration 0232, rules 10 and 11);
// - N17 once ("Your {plan} plan has ended"), for a downgrade too until the owner's own copy exists
//   (GAP-MOD10-59); an erased member is sent nothing;
// - after the commit the cached entitlements are cleared and `entitlements.changed` published.
// No money moves, so no transactions row, and Flutterwave is never called: it stopped charging
// when the change was applied. Left alone: a row in grace (`billing.grace` ends it), a paused row
// (a suspension's: it is ended only after its resume, so MOD-05's credit is not lost; coordinator,
// 30 Dec 2026), store plans (their provider ends them) and trials (no subscription row until paid).
// The member's billing lock (`billing.member:<id>`, which `billing.sync` holds while it applies a
// change) is only tried: a row whose member is busy waits for the next run, so an uncancel and
// this job never interleave.

/** Rows considered per page. */
export let PERIOD_END_BATCH = 200;
/** Tests only: a small page proves the paging. */
export const setPeriodEndBatchForTest = (n: number) => {
  PERIOD_END_BATCH = n;
};

export interface PeriodEndDeps {
  database: Database;
  logger: Logger;
  /** After the commit: clears `ent:{member}` and publishes `entitlements.changed`. */
  notify(memberId: string): Promise<void>;
  now?: () => Date;
}

export interface PeriodEndOutcome {
  cancels: number;
  downgrades: number;
  /** Due rows left for the next run: their member's billing lock was held. */
  busy: number;
}

/** What a due row's end is: a downgrade when a lower plan was scheduled, else a cancel. */
export const endedKindOf = (scheduledPlan: string | null): 'cancel' | 'downgrade' =>
  scheduledPlan === null ? 'cancel' : 'downgrade';

/** N17's dedupe key: once per subscription and period end. */
export const periodEndNoticeKey = (subscriptionId: string, periodEnd: Date) =>
  `n17:${subscriptionId}:${periodEnd.toISOString()}`;

/** The rows this job ends: a web plan set to end, not in grace and not paused, past its end. */
const DUE = (at: string) => sql`
  s.provider = 'flutterwave' AND s.status IN ('active', 'cancelled') AND s.cancel_at_period_end
  AND s.current_period_end <= ${at}::timestamptz`;

type DueRow = {
  id: string;
  user_id: string;
  plan: string;
  scheduled_plan: string | null;
  period_end: string;
  alive: boolean;
  locale: string;
};

/** Ends one row in its own transaction; `busy` when its member's billing lock is held. */
const endOne = async (
  database: Database,
  id: string,
  member: string,
  now: Date,
): Promise<{ kind: 'cancel' | 'downgrade' } | 'busy' | null> =>
  withWorkerTx(database, async (tx) => {
    const at = now.toISOString();
    const [lock] = await tx.execute<{ ok: boolean }>(sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${`billing.member:${member}`}, 0)) AS ok`);
    if (!lock?.ok) return 'busy' as const;
    const [row] = await tx.execute<DueRow>(sql`
      SELECT s.id::text AS id, s.user_id::text AS user_id, s.plan_code::text AS plan,
             s.scheduled_plan_code::text AS scheduled_plan,
             s.current_period_end::text AS period_end,
             (u.deleted_at IS NULL AND u.status <> 'deleted') AS alive, u.locale::text AS locale
        FROM subscriptions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ${id}::uuid AND ${DUE(at)}
       FOR UPDATE OF s SKIP LOCKED`);
    // Ended by another run, or no longer due (an uncancel committed first).
    if (!row) return null;
    const kind = endedKindOf(row.scheduled_plan);
    const periodEnd = new Date(row.period_end);
    await tx.execute(sql`
      UPDATE subscriptions
         SET status = 'lapsed', lapsed_at = COALESCE(lapsed_at, ${at}::timestamptz),
             latest_event_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
       WHERE id = ${id}::uuid`);
    await tx.execute(sql`
      INSERT INTO subscription_events (subscription_id, event, from_plan, to_plan, occurred_at, details)
      VALUES (${id}::uuid, 'lapsed', ${row.plan}::plan_t, NULL, ${at}::timestamptz,
              ${JSON.stringify({
                source: 'billing.period_end',
                ended: kind,
                scheduled_plan: row.scheduled_plan,
                period_end: periodEnd.toISOString(),
              })}::jsonb)`);
    const live = await tx.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM entitlement_grants
       WHERE source_id = ${id}::uuid AND source IN ('subscription', 'trial') AND revoked_at IS NULL`);
    for (const grant of live) {
      await tx.execute(sql`SELECT revoke_entitlement(${grant.id}::uuid, 'period_end'::text)`);
    }
    if (row.alive) {
      await enqueueNotification(tx, {
        templateCode: 'N17',
        recipient: { kind: 'member', userId: row.user_id },
        params: { plan: planName(row.plan, row.locale) },
        dedupeKey: periodEndNoticeKey(id, periodEnd),
      });
    }
    return { kind };
  });

/** One run: every due row, page by page, until a page makes no progress. */
export const runBillingPeriodEnd = async (
  deps: PeriodEndDeps,
  {
    signal,
    onlyUsers,
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' subscriptions and no others. */
    onlyUsers?: readonly string[];
  } = {},
): Promise<PeriodEndOutcome> => {
  const { database } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const scoped = onlyUsers
    ? database.sql`AND s.user_id = ANY(${[...onlyUsers]}::uuid[])`
    : database.sql``;
  const outcome: PeriodEndOutcome = { cancels: 0, downgrades: 0, busy: 0 };
  const busy = new Set<string>();
  // Each end moves its row out of the due set, so the same query is read until a page makes no
  // progress; rows another run holds, or whose member is busy, are left for the next run.
  for (;;) {
    const due = await database.sql<{ id: string; user_id: string }[]>`
      SELECT s.id::text AS id, s.user_id::text AS user_id FROM subscriptions s
       WHERE s.provider = 'flutterwave' AND s.status IN ('active', 'cancelled')
         AND s.cancel_at_period_end AND s.current_period_end <= ${now.toISOString()}::timestamptz
         ${scoped}
       ORDER BY s.current_period_end, s.id LIMIT ${PERIOD_END_BATCH}`;
    let progressed = 0;
    for (const { id, user_id } of due) {
      if (signal?.aborted) return outcome;
      if (busy.has(id)) continue;
      const done = await endOne(database, id, user_id, now);
      if (done === 'busy') {
        busy.add(id);
        outcome.busy += 1;
        continue;
      }
      if (!done) continue;
      progressed += 1;
      if (done.kind === 'cancel') outcome.cancels += 1;
      else outcome.downgrades += 1;
      await deps.notify(user_id).catch((error: unknown) =>
        deps.logger.warn('billing.period_end signal failed', {
          error: error instanceof Error ? error.name : 'error',
        }),
      );
    }
    if (due.length < PERIOD_END_BATCH || progressed === 0) break;
  }
  return outcome;
};
