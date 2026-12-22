import { recordWebhookEvent, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { queueRevenueExport, type RevenueExportRequest } from './billing-exports';

// Admin billing writes (MOD-10-API-10b part a, P-0524; [ADM A19]; TRX-311). Each is one audited
// transaction with the admin's reason (rule 37); none moves money. Replays and resyncs hand the
// work to `billing.sync`, the single apply path.

export const WEBHOOK_REPLAY_ACTION = 'billing.webhook.replay';
export const DRIFT_RESYNC_ACTION = 'billing.drift.resync';
export const RECONCILIATION_EXPLAIN_ACTION = 'billing.reconciliation.explain';

const rows = async (tx: Tx, query: SQL) =>
  (await tx.execute(query)) as unknown as Record<string, unknown>[];

/** The billing providers whose failed events can be replayed (`billing.sync` applies them). */
const REPLAYABLE = sql`('revenuecat', 'flutterwave')`;

/**
 * The RevenueCat re-read an admin asks for: a restore row (P-0511) keyed on the admin's request,
 * so the same request (its idempotency key) never records two.
 */
export const resyncEventId = (memberId: string, requestKey: string) =>
  `restore:${memberId}:admin-${requestKey}`;

/** The acting admin (these writes are only reached through the admin guard). */
const adminOf = (context: AuditContext): string => {
  if (context.actorKind !== 'admin') throw new Error('an admin billing write needs an admin');
  return context.adminId;
};

export const createAdminBillingWrites = (database: Database) => ({
  /** A23's export (P-0529): daily totals, queued at once under a reason. */
  queueRevenueExport: (context: AuditContext, request: RevenueExportRequest) =>
    queueRevenueExport(database, context, request),
  /** A failed, signed billing event back to `received`; anything else is `illegal_state`. */
  replayWebhook: (context: AuditContext, id: string) =>
    withAuditedAdminTx(database, context, async (tx, audit) => {
      const [event] = await rows(
        tx,
        sql`SELECT id::text AS id, provider, status, signature_valid
              FROM webhook_events WHERE id = ${id}::uuid AND provider IN ${REPLAYABLE}
               FOR UPDATE`,
      );
      if (!event) throw new ProblemError('not_found');
      if (event.status !== 'failed' || event.signature_valid !== true) {
        throw new ProblemError('illegal_state', {
          detail:
            event.status === 'processed'
              ? 'This event was applied already and is not applied twice. To correct the member, resync them.'
              : `Only a failed, signed event can be replayed (this one is ${String(event.status)}).`,
        });
      }
      // The new last attempt clears a permanent mark, so `webhooks.retry` and the admin agree.
      await tx.execute(sql`
        UPDATE webhook_events
           SET status = 'received',
               attempt_log = attempt_log || ${JSON.stringify([{ at: new Date().toISOString(), replayed_by: adminOf(context) }])}::jsonb
         WHERE id = ${id}::uuid`);
      await audit({
        action: WEBHOOK_REPLAY_ACTION,
        targetType: 'webhook_events',
        targetId: id,
        before: { status: 'failed' },
        after: { status: 'received' },
        plain: ['status'],
      });
      return { id, status: 'received' as const };
    }),

  /**
   * The member's role recomputed from their grants now, and a RevenueCat re-read recorded for
   * `billing.sync`. A member with no purchase keeps their role.
   */
  resyncMember: (context: AuditContext, memberId: string, requestKey: string) =>
    withAuditedAdminTx(database, context, async (tx, audit) => {
      const [member] = await rows(
        tx,
        sql`SELECT role::text AS role FROM users
             WHERE id = ${memberId}::uuid AND deleted_at IS NULL FOR UPDATE`,
      );
      if (!member) throw new ProblemError('not_found');
      const [after] = await rows(
        tx,
        sql`SELECT refresh_member_role(${memberId}::uuid, 'admin_resync', 'admin'::actor_kind_t,
                                       ${adminOf(context)}::uuid)::text AS role`,
      );
      const eventId = resyncEventId(memberId, requestKey);
      await recordWebhookEvent({ db: tx } as unknown as Database, {
        provider: 'revenuecat',
        eventId,
        eventType: 'RESTORE',
        signatureValid: true,
        payload: { event: { id: eventId, type: 'RESTORE', app_user_id: memberId } },
        status: 'received',
      });
      await audit({
        action: DRIFT_RESYNC_ACTION,
        targetType: 'users',
        targetId: memberId,
        before: { role: member.role },
        after: { role: after!.role },
        plain: ['role'],
      });
      return {
        user_id: memberId,
        role_before: member.role as string,
        role_after: after!.role as string,
        store_resync: 'requested' as const,
      };
    }),

  /** An open difference explained with a note; anything else is `illegal_state`. */
  explainReconciliation: (context: AuditContext, id: string, note: string) =>
    withAuditedAdminTx(database, context, async (tx, audit) => {
      const [item] = await rows(
        tx,
        sql`SELECT status FROM reconciliation_items WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (!item) throw new ProblemError('not_found');
      if (item.status !== 'open') {
        throw new ProblemError('illegal_state', {
          detail: `Only an open difference can be explained (this one is ${String(item.status)}).`,
        });
      }
      const [row] = await rows(
        tx,
        sql`UPDATE reconciliation_items
               SET status = 'explained', note = ${note}, explained_by = ${adminOf(context)}::uuid,
                   explained_at = now()
             WHERE id = ${id}::uuid
         RETURNING explained_at`,
      );
      await audit({
        action: RECONCILIATION_EXPLAIN_ACTION,
        targetType: 'reconciliation_items',
        targetId: id,
        before: { status: 'open' },
        after: { status: 'explained' },
        plain: ['status'],
      });
      return {
        id,
        status: 'explained' as const,
        note,
        explained_at: new Date(row!.explained_at as string).toISOString(),
      };
    }),
});

export type AdminBillingWrites = ReturnType<typeof createAdminBillingWrites>;
