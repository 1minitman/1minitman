import { withWorkerTx, type Database } from '@1minitman/db';
import { adminAuditLog } from '@1minitman/db/schema';
import { sql } from 'drizzle-orm';
import { defineJob } from '../platform/job';

/** The audit action and target of a grant that reached its time limit (TRX-198). */
export const GRANT_EXPIRE_ACTION = 'grant.expire';
export const GRANT_TARGET = 'admin_user_role';

/** Grants handled per transaction: each batch is one short transaction. */
export const GRANT_EXPIRE_BATCH_SIZE = 100;

export interface GrantExpireOutcome {
  recorded: number;
  batches: number;
}

/**
 * Writes one system audit row for each time-limited role grant that has reached `expires_at`
 * (TRX-198, GAP-MOD01-62), so A05's History shows "Grant to … ended · System · time limit
 * reached". The grant itself is not changed: an expired grant already confers nothing
 * (`v_admin_effective_permissions` reads `expires_at`) and keeps its row until revoked.
 *
 * - Candidates: not revoked, `expires_at` passed, not the break-glass grant (which
 *   `admin.break_glass.expire` revokes and audits itself), and no `grant.expire` row yet for that
 *   grant and that `expires_at`. A grant extended after it expired and that expires again gets a
 *   second row, for the new time.
 * - Exactly once, with any number of workers: the candidates are locked `FOR UPDATE SKIP LOCKED`,
 *   and the row is written by a later statement that checks again for an existing row; under READ
 *   COMMITTED that statement sees whatever another worker committed before the lock was released.
 * - The row goes in through `admin_audit_log`'s own insert path, so its chain trigger sets
 *   `chain_seq`, `prev_hash` and `row_hash` as for every other row (A07): actor `system`, no admin,
 *   target the grant, `before` the grant as it stood, `after` its end time and `ended:
 *   time_limit`. Only ids and times: nothing personal.
 */
export const recordExpiredGrants = async (
  database: Database,
  {
    batchSize = GRANT_EXPIRE_BATCH_SIZE,
    onlyIds,
  }: {
    batchSize?: number;
    /** Tests only (P-1462): these grants and no others (the suites share a database). */
    onlyIds?: readonly string[];
  } = {},
): Promise<GrantExpireOutcome> => {
  const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
  let recorded = 0;
  let batches = 0;
  for (;;) {
    const written = await withWorkerTx(database, async (tx) => {
      const due = await tx.execute<{ id: string; expires_at: string }>(sql`
        SELECT g.id::text AS id,
               to_char(g.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                 AS expires_at
          FROM admin_user_roles g
         WHERE g.revoked_at IS NULL AND g.expires_at <= now() AND NOT g.is_break_glass
           AND (${scope}::uuid[] IS NULL OR g.id = ANY (${scope}::uuid[]))
           AND NOT EXISTS (
             SELECT 1 FROM admin_audit_log a
              WHERE a.target_type = ${GRANT_TARGET} AND a.target_id = g.id::text
                AND a.action = ${GRANT_EXPIRE_ACTION}
                AND a.after ->> 'expires_at' = to_char(g.expires_at AT TIME ZONE 'UTC',
                                                      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
         ORDER BY g.expires_at, g.id
         LIMIT ${batchSize}
         FOR UPDATE OF g SKIP LOCKED`);
      let count = 0;
      for (const grant of due) {
        // Checked again now that the row is locked: another worker may have written it meanwhile.
        const [seen] = await tx.execute<{ found: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM admin_audit_log
             WHERE target_type = ${GRANT_TARGET} AND target_id = ${grant.id}
               AND action = ${GRANT_EXPIRE_ACTION} AND after ->> 'expires_at' = ${grant.expires_at}
          ) AS found`);
        if (seen?.found) continue;
        await tx.insert(adminAuditLog).values({
          actorKind: 'system',
          action: GRANT_EXPIRE_ACTION,
          targetType: GRANT_TARGET,
          targetId: grant.id,
          before: { expires_at: grant.expires_at, revoked_at: null },
          after: { expires_at: grant.expires_at, ended: 'time_limit' },
        });
        count += 1;
      }
      return { found: due.length, count };
    });
    batches += 1;
    recorded += written.count;
    if (written.found < batchSize) return { recorded, batches };
  }
};

/**
 * `admin.grants.expire_audit` (MOD-01-WRK-followup-grant-expiry-audit, TRX-198). Every minute
 * (migration 0047); safe to run on demand: with nothing due it writes nothing.
 */
export const createAdminGrantsExpireAudit = (
  options: {
    /**
     * Tests only (P-1462): these grants and no others, so a test never records a grant another
     * suite left expired on a shared database. Never set in production wiring.
     */
    onlyIds?: readonly string[];
  } = {},
) =>
  defineJob({
    name: 'admin.grants.expire_audit',
    async handle(_payload, { database, logger }) {
      const outcome = await recordExpiredGrants(
        database,
        options.onlyIds ? { onlyIds: options.onlyIds } : {},
      );
      if (outcome.recorded > 0) {
        logger.info('expired grants recorded in the audit log', { recorded: outcome.recorded });
      }
    },
  });

export const adminGrantsExpireAudit = createAdminGrantsExpireAudit();
