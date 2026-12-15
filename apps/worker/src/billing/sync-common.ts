import type postgres from 'postgres';

// What both `billing.sync` providers share (MOD-10-API-03 and -04a; P-0508, P-0512).

type Tx = postgres.TransactionSql;

/** A refusal that fails the event for an admin (never retried into success by waiting). */
export class BillingSyncRefusal extends Error {
  override readonly name = 'BillingSyncRefusal';
  constructor(readonly code: string) {
    super(code);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Q3: the app user is our member, alive; otherwise the event fails for an admin. */
export const memberOf = async (tx: Tx, appUserId: string | undefined): Promise<string> => {
  if (!appUserId || !UUID.test(appUserId)) throw new BillingSyncRefusal('unknown_member');
  const [user] = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM users
     WHERE id = ${appUserId}::uuid AND deleted_at IS NULL AND status <> 'deleted'`;
  if (!user) throw new BillingSyncRefusal('unknown_member');
  return user.id;
};

/**
 * Purchase evidence (P-0535; TRX-319; ADM A20): the terms the member had accepted when they paid,
 * as a subquery for a `transactions` insert: the document of their latest granted terms consent
 * at or before `at`, or NULL when none names one.
 */
export const termsAcceptedAt = (tx: postgres.TransactionSql, member: string, at: string | null) =>
  tx`(SELECT c.document_id FROM consent_records c
       WHERE c.user_id = ${member}::uuid AND c.kind = 'terms' AND c.action = 'granted'
         AND c.document_id IS NOT NULL
         AND c.created_at <= COALESCE(${at}::timestamptz, now())
       ORDER BY c.created_at DESC, c.id DESC LIMIT 1)`;
