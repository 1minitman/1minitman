import {
  enqueueNotification,
  settleAccountStatus,
  unhideProfile,
  withWorkerTx,
  type Database,
  type SanctionAccountStatus,
  type Tx,
} from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { billingWorkerPort } from '../billing/port-adapters';
import { defineJob } from '../platform/job';
import { errorLabel, type Logger } from '../platform/logger';
import { accountSignalFromProcess, type WorkerAccountSignal } from '../realtime/account-signal';

// `restrictions.expire` (MOD-05-WRK-01, P-0403, TRX-217; plan §4.2, rules 10 and 12): every 15
// minutes, restrictions and suspensions past `ends_at` are lifted as an admin lift would be, with
// the account rules shared with the API (`@1minitman/db` account-sanctions). Bans never end
// (`ends_at` is NULL by CHECK) and are never read.

/** Candidates read per round; each is lifted in its own short transaction. */
export const EXPIRE_BATCH_SIZE = 200;
/** The audit actions of an expiry (coordinator, 12 Dec 2026). */
export const EXPIRE_AUDIT = {
  restricted: 'member.restriction.expire',
  suspended: 'member.suspension.expire',
} as const;
/** The ledger actions, as an admin lift writes them. */
const LIFT_ACTION = { restricted: 'lift_restriction', suspended: 'unsuspend' } as const;
/** The member's notice when a sanction ends (N35, "Restriction lifted"). */
export const LIFTED_NOTICE = 'N35';
/** An expiry is not an overturn: the credit, if any, is `restriction_cleared` (coordinator). */
export const EXPIRY_CREDIT_REASON = 'restriction_cleared';

/**
 * The member's web subscription around a suspension (shared shape with the API's `BillingPort`).
 * The job runs with MOD-10's `billingWorkerPort` (P-1284, TRX-1058; GAP-MOD05-10): an expired
 * suspension resumes the web plan through billing.sync's hand-off and credits the paid days lost
 * (rule 12). `noExpiryBilling` is the tests' stand-in.
 */
export interface ExpiryBilling {
  resumeWebSubscription(memberId: string): Promise<void>;
  /**
   * Read on the lift's own transaction (P-1411, TRX-1186): a read on the pool would need a second
   * connection while the lift holds one.
   */
  lostPaidDays(tx: Tx, memberId: string, since: Date): Promise<number>;
}

export const noExpiryBilling: ExpiryBilling = {
  resumeWebSubscription: () => Promise.resolve(),
  lostPaidDays: () => Promise.resolve(0),
};

type Kind = 'restricted' | 'suspended';

interface Candidate {
  id: string;
  user_id: string;
  kind: Kind;
}

export interface ExpiredSanction {
  id: string;
  memberId: string;
  kind: Kind;
  status: SanctionAccountStatus;
  creditedDays: number;
}

/**
 * Lifts one ended sanction, or answers null when it is no longer there to lift (lifted by an
 * admin or another run meanwhile, or locked by one right now). The member's row is locked first
 * and the sanction second, the order of the API's admin lift, so the two never deadlock; the
 * sanction is re-checked under `SKIP LOCKED`, so a row being lifted elsewhere is left to them.
 */
export const expireOne = (
  database: Database,
  candidate: Candidate,
  billing: ExpiryBilling,
): Promise<ExpiredSanction | null> =>
  withWorkerTx(database, async (tx) => {
    const [member] = await tx.execute<{ status: SanctionAccountStatus }>(sql`
      SELECT status::text AS status FROM users WHERE id = ${candidate.user_id}::uuid FOR UPDATE`);
    if (!member) return null;
    const [row] = await tx.execute<{
      id: string;
      kind: Kind;
      reason_code: string;
      action_id: string | null;
      starts_at: string;
    }>(sql`
      SELECT id::text AS id, kind::text AS kind, reason_code, action_id::text AS action_id,
             starts_at::text AS starts_at
        FROM account_restrictions
       WHERE id = ${candidate.id}::uuid AND kind IN ('restricted', 'suspended')
         AND lifted_at IS NULL AND ends_at IS NOT NULL AND ends_at <= now()
       FOR UPDATE SKIP LOCKED`);
    if (!row) return null;
    // Lost paid days are counted before the write, so a slow port holds no row lock longer than
    // the count itself; none or a negative figure is no credit, and more than 366 days (the column's limit) are credited as 366.
    const lost =
      row.kind === 'suspended'
        ? Math.min(
            366,
            Math.max(0, await billing.lostPaidDays(tx, candidate.user_id, new Date(row.starts_at))),
          )
        : 0;
    await tx.execute(sql`
      UPDATE account_restrictions SET lifted_at = now(), paid_days_credited = ${lost}
       WHERE id = ${row.id}::uuid`);
    await tx.execute(sql`
      INSERT INTO moderation_actions (actor_kind, target_user_id, target_type, target_id, action,
                                      reason_code, note, reverses_action_id)
      VALUES ('system', ${candidate.user_id}::uuid, 'user', ${candidate.user_id}::uuid,
              ${LIFT_ACTION[row.kind]}::moderation_action_t, ${row.reason_code}, 'ended',
              ${row.action_id}::uuid)`);
    if (lost > 0) {
      await tx.execute(sql`
        INSERT INTO billing_credits (user_id, days, reason, restriction_id)
        VALUES (${candidate.user_id}::uuid, ${lost}, ${EXPIRY_CREDIT_REASON}, ${row.id}::uuid)`);
    }
    const status = await settleAccountStatus(tx, candidate.user_id, member.status);
    if (row.kind === 'suspended' && status !== 'suspended' && status !== 'banned') {
      await unhideProfile(tx, candidate.user_id, 'suspended');
    }
    await enqueueNotification(tx, {
      templateCode: LIFTED_NOTICE,
      recipient: { kind: 'member', userId: candidate.user_id },
      params: {},
      dedupeKey: `sanction:${row.id}:lifted`,
    });
    // The chained audit log, as approvals.expire writes it: actor `system`, no admin.
    await tx.execute(sql`
      INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, before, after)
      VALUES ('system', ${EXPIRE_AUDIT[row.kind]}, 'user', ${candidate.user_id},
              ${JSON.stringify({ status: member.status })}::jsonb,
              ${JSON.stringify({ status, restriction_id: row.id, credit_days: lost })}::jsonb)`);
    return { id: row.id, memberId: candidate.user_id, kind: row.kind, status, creditedDays: lost };
  });

export interface ExpireOutcome {
  expired: ExpiredSanction[];
  rounds: number;
}

/**
 * Every ended restriction and suspension, round after round until a round finds nothing it can
 * lift. Candidates are read with no lock; each is then lifted (or skipped) in its own
 * transaction, so two workers lift each row once between them. `onlyIds` is for tests that share
 * a database with other suites.
 */
export const expireRestrictions = async (
  database: Database,
  {
    batchSize = EXPIRE_BATCH_SIZE,
    signal,
    billing = noExpiryBilling,
    accountSignal,
    logger,
    onlyIds,
  }: {
    batchSize?: number;
    signal?: AbortSignal;
    billing?: ExpiryBilling;
    accountSignal?: WorkerAccountSignal | null;
    logger?: Pick<Logger, 'warn'>;
    onlyIds?: readonly string[];
  } = {},
): Promise<ExpireOutcome> => {
  const scope = onlyIds ? [...onlyIds] : null;
  const expired: ExpiredSanction[] = [];
  let rounds = 0;
  for (;;) {
    if (signal?.aborted) break;
    const candidates = await database.sql<Candidate[]>`
      SELECT id::text AS id, user_id::text AS user_id, kind::text AS kind
        FROM account_restrictions
       WHERE kind IN ('restricted', 'suspended') AND lifted_at IS NULL
         AND ends_at IS NOT NULL AND ends_at <= now()
         AND (${scope}::uuid[] IS NULL OR id = ANY(${scope}::uuid[]))
       ORDER BY ends_at, id
       LIMIT ${batchSize}`;
    rounds += 1;
    let lifted = 0;
    for (const candidate of candidates) {
      if (signal?.aborted) break;
      const done = await expireOne(database, candidate, billing);
      if (!done) continue;
      lifted += 1;
      expired.push(done);
      // After the commit: the web subscription and the member's sockets. A failure is logged with
      // the sanction's id and changes nothing else.
      const follow = [
        ...(done.kind === 'suspended' ? [() => billing.resumeWebSubscription(done.memberId)] : []),
        ...(accountSignal ? [() => accountSignal.changed(done.memberId, done.status)] : []),
      ];
      for (const step of follow) {
        try {
          await step();
        } catch (error) {
          logger?.warn('restriction expiry follow-up failed', {
            restriction_id: done.id,
            error: errorLabel(error),
          });
        }
      }
    }
    // A round that lifted nothing ends the run: what is left is locked elsewhere right now, and
    // the next run (or the admin holding it) finishes it.
    if (lifted === 0) break;
  }
  return { expired, rounds };
};

/**
 * `restrictions.expire` (catalogue row: every 15 minutes, "Lift ended suspensions; credit paid
 * days"). The API Redis connection is opened when a run starts and closed when it ends.
 */
export const createRestrictionsExpire = (deps: {
  accountSignal: () => WorkerAccountSignal | null;
  /** The billing port, or how to make it from the run's database (production's). */
  billing?: ExpiryBilling | ((database: Database) => ExpiryBilling);
}) =>
  defineJob({
    name: 'restrictions.expire',
    async handle(_payload, { database, logger, signal }) {
      const accountSignal = deps.accountSignal();
      const billing = typeof deps.billing === 'function' ? deps.billing(database) : deps.billing;
      try {
        const outcome = await expireRestrictions(database, {
          signal,
          accountSignal,
          logger,
          ...(billing ? { billing } : {}),
        });
        logger.info('restrictions expired', {
          expired: outcome.expired.length,
          rounds: outcome.rounds,
        });
      } finally {
        accountSignal?.close();
      }
    },
  });

/**
 * P-1284 (TRX-1058; GAP-MOD05-10): the job's billing, MOD-10's port in place of `noExpiryBilling`.
 * It only writes a billing.sync hand-off (no vendor call here) and reads paid days.
 */
export const restrictionsExpireBilling = (database: Database): ExpiryBilling =>
  billingWorkerPort(database, { requestedBy: 'restrictions.expire' });

export const restrictionsExpire = createRestrictionsExpire({
  accountSignal: accountSignalFromProcess,
  billing: restrictionsExpireBilling,
});
