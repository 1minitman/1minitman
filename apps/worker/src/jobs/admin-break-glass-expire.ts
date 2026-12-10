import {
  breakGlassAccount,
  breakGlassExpired,
  BreakGlassRefused,
  closeBreakGlass,
  withWorkerTx,
  type BreakGlassAuditEntry,
  type Tx,
} from '@1minitman/db';
import { adminAuditLog } from '@1minitman/db/schema';
import { defineJob } from '../platform/job';

/**
 * A system row of the audit log: no admin, no session. The values a close writes are ids,
 * statuses and counts, never personal data, so they are written as they are.
 */
const systemAudit = (tx: Tx) => async (entry: BreakGlassAuditEntry) => {
  await tx.insert(adminAuditLog).values({
    actorKind: 'system',
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    before: entry.before ?? null,
    after: entry.after ?? null,
  });
};

/**
 * `admin.break_glass.expire` (MOD-01-API-09 (c), rule 24, TRX-123). Every minute (migration
 * 0016): when the break-glass grant has passed `expires_at` and is not yet revoked, closes the
 * account exactly as `POST /admin/v1/break-glass/close` does (`closeBreakGlass`), with
 * `cause: expired` and no admin. The account row is locked before the check, so a close and a
 * new activation in between cannot have their fresh grant closed. Idempotent: a closed grant is
 * revoked, so a second run finds nothing.
 */
export const adminBreakGlassExpire = defineJob({
  name: 'admin.break_glass.expire',
  async handle(_payload, { database, logger }) {
    const closed = await withWorkerTx(database, async (tx) => {
      if (!(await breakGlassAccount(tx, true))) return null;
      if (!(await breakGlassExpired(tx))) return null;
      try {
        return await closeBreakGlass(tx, {
          closedBy: null,
          cause: 'expired',
          audit: systemAudit(tx),
        });
      } catch (error) {
        if (error instanceof BreakGlassRefused) return null;
        throw error;
      }
    });
    if (closed) {
      logger.info('break-glass closed at the end of its grant', {
        grant_id: closed.grantId,
        incident_id: closed.incidentId,
        sessions_ended: closed.sessionsEnded,
      });
    }
  },
});
