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

/**
 * A19's actions on a web (Flutterwave) subscription (P-0875; TRX-077, TRX-650; GAP-MOD10-03;
 * coordinator rulings of 23 Dec 2026). Each is checked here against the row, then handed to
 * `billing.sync` as the member's own changes are (P-0516) and MOD-05's pause and resume are
 * (0127): Flutterwave is told first, then the row and its event are written, in one transaction
 * there. The `source` is the worker's apply path; `uncancel` is this task's.
 */
export type SubscriptionAction = 'cancel' | 'resume' | 'pause' | 'unpause' | 'change';
const HAND_OFF_SOURCE: Record<SubscriptionAction, string> = {
  cancel: 'cancel',
  resume: 'uncancel',
  pause: 'pause',
  unpause: 'resume',
  change: 'downgrade',
};
/** The paid plans in rank order: a change goes down only (Q2). */
const PLAN_RANK: Record<string, number> = { premium: 1, gold: 2 };
/** The plain fields of a subscription action's audit row (no personal data). */
const SUBSCRIPTION_PLAIN = [
  'status',
  'plan_code',
  'cancel_at_period_end',
  'scheduled_plan_code',
  'paused_reason',
  'action',
  'plan',
  'hand_off_id',
];

/** Why an action does not apply to this subscription now, or null when it does. */
export const subscriptionActionRefusal = (
  action: SubscriptionAction,
  sub: {
    provider: string;
    status: string;
    plan_code: string;
    cancel_at_period_end: boolean;
    scheduled_plan_code: string | null;
    paused_reason: string | null;
    period_ended: boolean;
  },
  plan?: string,
): string | null => {
  if (sub.provider !== 'flutterwave') {
    return 'This plan is billed by the store: the member changes or cancels it there.';
  }
  const live = sub.status === 'active' || sub.status === 'grace';
  switch (action) {
    case 'cancel':
      if (!live) return `Only a live plan can be cancelled (this one is ${sub.status}).`;
      // A scheduled downgrade can still become a cancel, as a member's can; a cancel cannot repeat.
      return sub.cancel_at_period_end && !sub.scheduled_plan_code
        ? 'The plan is cancelled already: it ends at the period end.'
        : null;
    case 'resume':
      if (!sub.cancel_at_period_end) return 'There is no cancel or scheduled change to undo.';
      if (sub.status === 'paused') return 'The plan is paused: unpause it instead.';
      if (sub.period_ended) return 'The period has ended: the member subscribes again.';
      return null;
    case 'pause':
      if (sub.status === 'paused') {
        return sub.paused_reason === 'admin'
          ? 'The plan is paused already.'
          : 'The plan is paused by a suspension (MOD-05).';
      }
      return live || sub.status === 'cancelled'
        ? null
        : `Only a live plan can be paused (this one is ${sub.status}).`;
    case 'unpause':
      if (sub.status !== 'paused') return 'The plan is not paused.';
      return sub.paused_reason === 'admin'
        ? null
        : 'The plan is paused by a suspension: lifting the suspension resumes it (MOD-05).';
    case 'change': {
      if (!live) return `Only a live plan can change (this one is ${sub.status}).`;
      if (sub.cancel_at_period_end)
        return 'A cancel or a change is scheduled already: resume first.';
      const from = PLAN_RANK[sub.plan_code];
      const to = plan ? PLAN_RANK[plan] : undefined;
      if (from === undefined || to === undefined || to === from) {
        return 'The plan is the same, or not one a web plan changes between.';
      }
      return to > from ? 'An upgrade is the member’s to pay: they upgrade themselves.' : null;
    }
  }
};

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

  /**
   * An admin's action on a web subscription (P-0875): checked against the row (409 otherwise),
   * then one `webhook_events` hand-off per request (its idempotency key), which `billing.sync`
   * applies. One change at a time: another hand-off for the subscription not yet applied is 409.
   */
  requestSubscriptionAction: (
    context: AuditContext,
    id: string,
    action: SubscriptionAction,
    requestKey: string,
    plan?: 'premium' | 'gold',
  ) =>
    withAuditedAdminTx(database, context, async (tx, audit) => {
      const [sub] = await rows(
        tx,
        sql`SELECT id::text AS id, user_id::text AS user_id, provider::text AS provider,
                   status::text AS status, plan_code::text AS plan_code, cancel_at_period_end,
                   scheduled_plan_code::text AS scheduled_plan_code, paused_reason,
                   (current_period_end IS NOT NULL AND current_period_end <= now()) AS period_ended
              FROM subscriptions WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (!sub) throw new ProblemError('not_found');
      const refusal = subscriptionActionRefusal(
        action,
        sub as Parameters<typeof subscriptionActionRefusal>[1],
        plan,
      );
      if (refusal) throw new ProblemError('illegal_state', { detail: refusal });
      const [pending] = await rows(
        tx,
        sql`SELECT 1 FROM webhook_events
             WHERE provider = 'flutterwave' AND status IN ('received', 'processing')
               AND payload -> 'data' ->> 'subscription_id' = ${id}
             LIMIT 1`,
      );
      if (pending) {
        throw new ProblemError('illegal_state', {
          detail: 'Another change to this plan is still being applied: try again shortly.',
        });
      }
      const admin = adminOf(context);
      const data: Record<string, unknown> = {
        subscription_id: id,
        member_id: sub.user_id,
        requested_by: `admin:${admin}`,
        ...(action === 'cancel' ? { reasons: ['admin_request'] } : {}),
        ...(action === 'change' ? { plan } : {}),
        ...(action === 'pause' || action === 'unpause' ? { paused_reason: 'admin' } : {}),
      };
      const source = HAND_OFF_SOURCE[action];
      const [event] = await rows(
        tx,
        sql`INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
            VALUES ('flutterwave', ${`admin_${action}:${id}:${requestKey}`},
                    ${`subscription.admin_${action}`}, true,
                    ${JSON.stringify({ source, data })}::jsonb)
            RETURNING id::text AS id, received_at`,
      );
      await audit({
        action: `billing.subscription.${action}`,
        targetType: 'subscriptions',
        targetId: id,
        before: {
          status: sub.status,
          plan_code: sub.plan_code,
          cancel_at_period_end: sub.cancel_at_period_end,
          scheduled_plan_code: sub.scheduled_plan_code,
          paused_reason: sub.paused_reason,
        },
        after: { action, ...(plan ? { plan } : {}), hand_off_id: event!.id },
        plain: SUBSCRIPTION_PLAIN,
      });
      return {
        subscription_id: id,
        action,
        status: 'requested' as const,
        hand_off_id: event!.id as string,
        requested_at: new Date(event!.received_at as string).toISOString(),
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
