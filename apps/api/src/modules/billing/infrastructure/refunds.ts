import type { Database, Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ProblemError } from '../../../platform/errors';
import { createCursorCodec } from '../../../platform/pagination';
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
    /** P-1301 (TRX-1075): the admin checked that a `renewal_unmatched` payment is no renewal. */
    confirm_unmatched_renewal: z.boolean().optional(),
  })
  .strict();
export type RefundChange = z.infer<typeof refundChange>;

interface Paid {
  provider: string;
  status: string;
  paid: number;
  taken: number;
  kind: string;
  failure_code: string | null;
}

/** The paid transaction, locked, with what its refunds already hold (rule 15). */
const lockPaid = async (tx: Tx, transactionId: string | null): Promise<Paid | null> => {
  if (!transactionId || !/^[0-9a-f-]{36}$/i.test(transactionId)) return null;
  const [row] = await rows(
    tx,
    sql`SELECT t.provider::text AS provider, t.status::text AS status,
               t.amount_usd_cents::int AS paid, p.kind::text AS kind, t.failure_code,
               (SELECT coalesce(sum(r.amount_usd_cents), 0)::int FROM refunds r
                 WHERE r.transaction_id = t.id
                   AND r.status IN ('pending_approval', 'pending', 'processing', 'succeeded')) AS taken
          FROM transactions t JOIN products p ON p.id = t.product_id
         WHERE t.id = ${transactionId}::uuid
         FOR UPDATE OF t`,
  );
  return (row as Paid | undefined) ?? null;
};

/**
 * Why this transaction cannot be refunded this much, or null. `unmatchedConfirmed`: P-1301
 * (TRX-1075; api-coordinator, 30 Dec 2026): a payment kept as `renewal_unmatched` (P-1297: a
 * Flutterwave charge on the member's own live plan) may be a real renewal, so its refund is
 * refused with 409 `renewal_unmatched_review` until the admin confirms they checked the plan.
 */
const refusalOf = (paid: Paid | null, amount: number, unmatchedConfirmed = true) => {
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
  if (paid.failure_code === 'renewal_unmatched' && !unmatchedConfirmed) {
    return {
      code: 'renewal_unmatched_review' as const,
      details: {
        detail:
          'This payment may be a real renewal. Check the member’s subscription first; to refund anyway, send confirm_unmatched_renewal.',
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
    return refusalOf(
      await lockPaid(tx, transactionId),
      change.amount_usd_cents,
      change.confirm_unmatched_renewal === true,
    );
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

const refundRetryChange = z.object({ refund_id: z.uuid() }).strict();
export type RefundRetryChange = z.infer<typeof refundRetryChange>;

interface RetryTarget {
  status: string;
  attention: string | null;
  store_guided: boolean;
  amount: number;
}

/** The refund to retry, locked, on this transaction only; null when it is not there. */
const lockRetryTarget = async (tx: Tx, transactionId: string | null, refundId: string) => {
  if (!transactionId || !/^[0-9a-f-]{36}$/i.test(transactionId)) return null;
  const [row] = await rows(
    tx,
    sql`SELECT status, attention, store_guided, amount_usd_cents::int AS amount FROM refunds
         WHERE id = ${refundId}::uuid AND transaction_id = ${transactionId}::uuid
         FOR UPDATE`,
  );
  return (row as RetryTarget | undefined) ?? null;
};

/**
 * `billing.refund.retry` (P-0939; TRX-714, GAP-MOD10-117; coordinator, 24 Dec 2026): a failed
 * refund asked again, under a second admin's approval as a new refund is (rule 14). The approval
 * targets the transaction, as `refund_approval_guard()` checks; the row stays `failed`, its history
 * shown, until the approval runs, then goes back to `pending` with the new approval, the requester,
 * a new provider key and a new hand-off. Its attempts and last failure stay.
 */
export const refundRetryExecutor: ApprovalExecutor<RefundRetryChange> = {
  action: 'billing.refund.retry',
  permissionKey: 'billing.refund_large',
  targetType: 'transactions',
  parse: (change) => refundRetryChange.safeParse(change).data ?? null,
  // Re-checked on approval (rule 34): a refund no longer failed, or now waiting for an admin, is
  // approval_target_changed (coordinator, 24 Dec 2026).
  async current(tx, transactionId, change) {
    const refund = await lockRetryTarget(tx, transactionId, change.refund_id);
    return refund ? { refund_status: refund.status, attention: refund.attention } : null;
  },
  async check(tx, transactionId, change) {
    const refund = await lockRetryTarget(tx, transactionId, change.refund_id);
    if (!refund) return { code: 'not_found' };
    if (refund.store_guided) {
      return {
        code: 'store_billed',
        details: { detail: 'Apple refunds App Store purchases: the member asks Apple.' },
      };
    }
    if (refund.status !== 'failed') {
      return {
        code: 'illegal_state',
        details: { detail: `Only a failed refund is retried (this one is ${refund.status}).` },
      };
    }
    if (refund.attention !== null) {
      return {
        code: 'illegal_state',
        details: {
          detail: `The refund waits for an admin (${refund.attention}): look it up first.`,
        },
      };
    }
    // Rule 15 again: a failed refund holds nothing, so asking again must still fit.
    return refusalOf(await lockPaid(tx, transactionId), refund.amount);
  },
  // At most one retry waiting per refund (coordinator, 24 Dec 2026). Checked here, once the new
  // request is written and only then: `check` runs again on approval, when the request being
  // approved is itself still pending. Another one waiting answers 409 `duplicate`, naming it, and
  // the throw undoes this request; two at once both refuse, never both pass.
  async afterRequest(tx, { approvalId, change }) {
    const [other] = await rows(
      tx,
      sql`SELECT id::text AS id FROM admin_approvals
           WHERE action = 'billing.refund.retry' AND status = 'pending' AND id <> ${approvalId}::uuid
             AND payload -> 'after' ->> 'refund_id' = ${change.refund_id}
           ORDER BY requested_at LIMIT 1`,
    );
    if (other) {
      throw new ProblemError('duplicate', {
        detail: `A retry of this refund is waiting for approval: ${String(other.id)}.`,
      });
    }
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const paid = await lockPaid(tx, targetId);
    const before = await lockRetryTarget(tx, targetId, change.refund_id);
    await tx.execute(sql`
      UPDATE refunds
         SET status = 'pending', approval_id = ${approvalId}::uuid, admin_id = ${requestedBy}::uuid,
             idempotency_key = ${`approval:${approvalId}`}, submitted_at = NULL, completed_at = NULL
       WHERE id = ${change.refund_id}::uuid`);
    await tx.execute(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES (${REFUNDABLE[paid!.provider]!}, ${`refund:${change.refund_id}:${approvalId}`},
              'refund.request', true,
              ${JSON.stringify({ source: 'refund', data: { refund_id: change.refund_id } })}::jsonb)
      ON CONFLICT (provider, event_id) DO NOTHING`);
    return {
      before: { refund_status: before?.status ?? null },
      after: { refund_status: 'pending', refund_id: change.refund_id },
      plain: ['refund_status', 'refund_id'],
    };
  },
};

export const registerBillingExecutors = (registry: ApprovalRegistry): void => {
  registry.register(refundExecutor);
  registry.register(refundRetryExecutor);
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
  member: { id: string; nickname: string | null };
  product: string;
  provider: string;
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

export interface RefundFilter {
  transactionId?: string;
  status?: string;
  reason?: string;
  provider?: string;
  initiatedBy?: string;
  createdFrom?: string;
  createdTo?: string;
  amountMin?: number;
  amountMax?: number;
}

export interface RefundPage {
  items: AdminRefund[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface RefundReads {
  list(filter: RefundFilter, page?: { limit?: number; cursor?: string }): Promise<RefundPage>;
  get(id: string): Promise<AdminRefund | null>;
}

/** Newest first: (created_at, id), the key as whole microseconds since the epoch (P-0939). */
const refundCodec = createCursorCodec({
  list: 'admin.billing.refunds',
  sort: 'created_at:desc',
  kind: 'timestamp',
});

const COLUMNS = sql`
  r.id::text AS id, r.public_ref, r.transaction_id::text AS transaction_id,
  r.amount_usd_cents::int AS amount_usd_cents, r.reason::text AS reason, r.status,
  r.initiated_by::text AS initiated_by, r.admin_id::text AS admin_id,
  r.approval_id::text AS approval_id, r.provider_refund_id, r.access_action, r.failure_message,
  r.attempts::int AS attempts, r.store_guided, r.attention,
  to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
  to_char(r.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS completed_at,
  json_build_object('id', t.user_id::text, 'nickname', pf.nickname) AS member,
  p.code AS product, t.provider::text AS provider`;
/** P-0939: each refund with its transaction's member, product and provider. */
const FROM = sql`refunds r JOIN transactions t ON t.id = r.transaction_id
  JOIN products p ON p.id = t.product_id LEFT JOIN profiles pf ON pf.user_id = t.user_id`;

export const postgresRefundReads = (database: Database): RefundReads => ({
  // Reads only: one statement each, no transaction (writes go through the approval engine).
  async list(f, page = {}) {
    const limit = page.limit ?? 100;
    const after = refundCodec.decode(page.cursor);
    const afterAt = after
      ? sql`(timestamptz 'epoch' + (${after.key}::bigint / 1000000) * interval '1 second'
              + (${after.key}::bigint % 1000000) * interval '1 microsecond')`
      : null;
    const found = (await database.db.execute(sql`
      SELECT ${COLUMNS}, ((extract(epoch from r.created_at) * 1000000)::bigint)::text AS cursor_key
        FROM ${FROM}
       WHERE (${f.transactionId ?? null}::uuid IS NULL OR r.transaction_id = ${f.transactionId ?? null}::uuid)
         AND (${f.status ?? null}::text IS NULL OR r.status = ${f.status ?? null})
         AND (${f.reason ?? null}::text IS NULL OR r.reason::text = ${f.reason ?? null})
         AND (${f.provider ?? null}::text IS NULL OR t.provider::text = ${f.provider ?? null})
         AND (${f.initiatedBy ?? null}::text IS NULL OR r.initiated_by::text = ${f.initiatedBy ?? null})
         AND (${f.createdFrom ?? null}::timestamptz IS NULL OR r.created_at >= ${f.createdFrom ?? null}::timestamptz)
         AND (${f.createdTo ?? null}::timestamptz IS NULL OR r.created_at < ${f.createdTo ?? null}::timestamptz)
         AND (${f.amountMin ?? null}::int IS NULL OR r.amount_usd_cents >= ${f.amountMin ?? null}::int)
         AND (${f.amountMax ?? null}::int IS NULL OR r.amount_usd_cents <= ${f.amountMax ?? null}::int)
         ${afterAt ? sql`AND (r.created_at, r.id) < (${afterAt}, ${after!.id}::uuid)` : sql``}
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT ${limit + 1}`)) as unknown as (AdminRefund & { cursor_key: string })[];
    const more = found.length > limit;
    const items = found.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items: items.map(({ cursor_key: _key, ...row }) => row),
      next_cursor:
        more && last
          ? refundCodec.encode({ key: last.cursor_key, id: last.id, toward: 'next' })
          : null,
      has_more: more,
    };
  },
  async get(id) {
    const [row] = (await database.db.execute(
      sql`SELECT ${COLUMNS} FROM ${FROM} WHERE r.id = ${id}::uuid`,
    )) as unknown as AdminRefund[];
    return row ?? null;
  },
});
