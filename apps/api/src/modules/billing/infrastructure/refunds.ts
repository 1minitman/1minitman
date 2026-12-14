import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';

// Refunds (MOD-10-API-08a, P-0519; plan §4.3 A20; rules 13–15; TRX-308). The API writes only the
// request: a `refunds` row that holds no money yet, and its `refund:<id>` hand-off; `billing.sync`
// re-verifies the payment, asks the provider and settles the ledger and the member's access.
//
// * An admin refund needs a second admin (rule 14). `refund_approval_guard()` accepts its row only
//   under an approval still `approved`, decided by another admin; the engine marks the approval
//   `executed` right after the executor runs, so the executor writes the row, in the approval's
//   transaction (coordinator, 14 Dec 2026).
// * A system refund (MOD-06's `badge_not_approved`) needs none; its port is the worker's
//   (`createWorkerSystemRefunds`), where `badge.refund` runs.
// * Rule 15 is the database's (`refund_amount_guard()`, 0125): the requests waiting or made count.
// * Rule 13: an App Store purchase is never refunded by us (409 `store_billed`).

type Row = Record<string, unknown>;
const rows = async (tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as Row[];

/** Who refunds a provider's purchases: us (Flutterwave; Google Play through RevenueCat), or not. */
const REFUNDABLE: Record<string, string> = {
  flutterwave: 'flutterwave',
  google_play: 'revenuecat',
};

/** GAP-MOD10-65 (coordinator, 14 Dec 2026; the owner may change it): the access a refund ends. */
export const defaultAccessAction = (productKind: string) =>
  productKind === 'one_off' ? 'not_applicable' : 'revoke_now';

const refundChange = z
  .object({
    amount_usd_cents: z.number().int().min(1).max(100_000_000),
    refund_reason: z.enum(['customer_request', 'duplicate', 'service_issue', 'goodwill']),
    access_action: z.enum(['keep_until_period_end', 'revoke_now', 'not_applicable']).optional(),
  })
  .strict();
export type RefundChange = z.infer<typeof refundChange>;

interface Paid {
  provider: string;
  status: string;
  paid: number;
  taken: number;
  kind: string;
}

/** The paid transaction, locked, with what its refunds already hold (rule 15). */
const lockPaid = async (tx: Tx, transactionId: string | null): Promise<Paid | null> => {
  if (!transactionId || !/^[0-9a-f-]{36}$/i.test(transactionId)) return null;
  const [row] = await rows(
    tx,
    sql`SELECT t.provider::text AS provider, t.status::text AS status,
               t.amount_usd_cents::int AS paid, p.kind::text AS kind,
               (SELECT coalesce(sum(r.amount_usd_cents), 0)::int FROM refunds r
                 WHERE r.transaction_id = t.id
                   AND r.status IN ('pending_approval', 'pending', 'processing', 'succeeded')) AS taken
          FROM transactions t JOIN products p ON p.id = t.product_id
         WHERE t.id = ${transactionId}::uuid
         FOR UPDATE OF t`,
  );
  return (row as Paid | undefined) ?? null;
};

/** Why this transaction cannot be refunded this much, or null. */
const refusalOf = (paid: Paid | null, amount: number) => {
  if (!paid) return { code: 'not_found' as const };
  if (!REFUNDABLE[paid.provider]) {
    return {
      code: 'store_billed' as const,
      details: {
        detail:
          paid.provider === 'app_store'
            ? 'Apple refunds App Store purchases: the member asks Apple (reportaproblem.apple.com).'
            : 'This purchase is not refunded by us.',
      },
    };
  }
  if (!['succeeded', 'partially_refunded'].includes(paid.status)) {
    return {
      code: 'validation' as const,
      details: {
        errors: [
          {
            path: 'transaction_id',
            code: 'not_allowed',
            message: 'Only a paid transaction is refunded',
          },
        ],
      },
    };
  }
  if (paid.taken + amount > paid.paid) {
    return {
      code: 'validation' as const,
      details: {
        errors: [
          {
            path: 'amount_usd_cents',
            code: 'out_of_range',
            message: `At most ${paid.paid - paid.taken} cents remain refundable`,
          },
        ],
      },
    };
  }
  return null;
};

/** The request row and its hand-off, in the caller's transaction; answers the refund's id. */
const writeRequest = async (
  tx: Tx,
  input: {
    transactionId: string;
    provider: string;
    amountUsdCents: number;
    reason: string;
    accessAction: string;
    initiatedBy: 'admin' | 'system';
    adminId: string | null;
    approvalId: string | null;
    idempotencyKey: string;
  },
): Promise<string | null> => {
  const [made] = await rows(
    tx,
    sql`INSERT INTO refunds (transaction_id, amount_usd_cents, reason, status, initiated_by,
                             admin_id, approval_id, idempotency_key, access_action)
        VALUES (${input.transactionId}::uuid, ${input.amountUsdCents}, ${input.reason}::refund_reason_t,
                'pending', ${input.initiatedBy}::actor_kind_t, ${input.adminId}::uuid,
                ${input.approvalId}::uuid, ${input.idempotencyKey}, ${input.accessAction})
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id::text AS id`,
  );
  const id = (made?.id as string | undefined) ?? null;
  if (id) {
    await tx.execute(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES (${REFUNDABLE[input.provider]!}, ${`refund:${id}`}, 'refund.request', true,
              ${JSON.stringify({ source: 'refund', data: { refund_id: id } })}::jsonb)
      ON CONFLICT (provider, event_id) DO NOTHING`);
  }
  return id;
};

/** `billing.refund.create`: an admin refund, decided by a second admin (rule 14). */
export const refundExecutor: ApprovalExecutor<RefundChange> = {
  action: 'billing.refund.create',
  // The threshold is 0, so every admin refund takes the large path (OD-05).
  permissionKey: 'billing.refund_large',
  targetType: 'transactions',
  parse: (change) => refundChange.safeParse(change).data ?? null,
  async current(tx, transactionId) {
    const paid = await lockPaid(tx, transactionId);
    return paid ? { status: paid.status, refunded_usd_cents: paid.taken } : null;
  },
  async check(tx, transactionId, change) {
    return refusalOf(await lockPaid(tx, transactionId), change.amount_usd_cents);
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const paid = await lockPaid(tx, targetId);
    const accessAction = change.access_action ?? defaultAccessAction(paid!.kind);
    const id = await writeRequest(tx, {
      transactionId: targetId!,
      provider: paid!.provider,
      amountUsdCents: change.amount_usd_cents,
      reason: change.refund_reason,
      accessAction,
      initiatedBy: 'admin',
      adminId: requestedBy,
      approvalId,
      idempotencyKey: `approval:${approvalId}`,
    });
    return {
      before: { refunded_usd_cents: paid!.taken },
      after: {
        refunded_usd_cents: paid!.taken + change.amount_usd_cents,
        refund_id: id,
        access_action: accessAction,
      },
      plain: ['refunded_usd_cents', 'refund_id', 'access_action'],
    };
  },
};

export const registerBillingExecutors = (registry: ApprovalRegistry): void => {
  registry.register(refundExecutor);
};

export interface AdminRefund {
  id: string;
  public_ref: string;
  transaction_id: string;
  amount_usd_cents: number;
  reason: string;
  status: string;
  initiated_by: string;
  admin_id: string | null;
  approval_id: string | null;
  provider_refund_id: string | null;
  access_action: string | null;
  failure_message: string | null;
  attempts: number;
  store_guided: boolean;
  attention: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface RefundReads {
  list(filter: { transactionId?: string; status?: string }): Promise<AdminRefund[]>;
  get(id: string): Promise<AdminRefund | null>;
}

const COLUMNS = sql`
  id::text AS id, public_ref, transaction_id::text AS transaction_id,
  amount_usd_cents::int AS amount_usd_cents, reason::text AS reason, status,
  initiated_by::text AS initiated_by, admin_id::text AS admin_id, approval_id::text AS approval_id,
  provider_refund_id, access_action, failure_message, attempts::int AS attempts, store_guided, attention,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS completed_at`;

export const postgresRefundReads = (database: Database): RefundReads => ({
  // Reads only: one statement each, no transaction (writes go through the approval engine).
  async list({ transactionId, status }) {
    return (await database.db.execute(sql`
      SELECT ${COLUMNS} FROM refunds
       WHERE (${transactionId ?? null}::uuid IS NULL OR transaction_id = ${transactionId ?? null}::uuid)
         AND (${status ?? null}::text IS NULL OR status = ${status ?? null})
       ORDER BY created_at DESC, id DESC LIMIT 100`)) as unknown as AdminRefund[];
  },
  async get(id) {
    const [row] = (await database.db.execute(
      sql`SELECT ${COLUMNS} FROM refunds WHERE id = ${id}::uuid`,
    )) as unknown as AdminRefund[];
    return row ?? null;
  },
});
