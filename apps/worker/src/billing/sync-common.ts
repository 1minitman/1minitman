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
 * Purchase evidence (P-0535; TRX-319; ADM A20): the terms in force for the member when they paid,
 * as a subquery for a `transactions` insert: their latest terms consent at or before `at`, its
 * document when that consent was a grant; NULL when it was a withdrawal or names no document.
 */
export const termsAcceptedAt = (tx: postgres.TransactionSql, member: string, at: string | null) =>
  tx`(SELECT CASE WHEN c.action = 'granted' THEN c.document_id END FROM consent_records c
       WHERE c.user_id = ${member}::uuid AND c.kind = 'terms'
         AND c.created_at <= COALESCE(${at}::timestamptz, now())
       ORDER BY c.created_at DESC, c.id DESC LIMIT 1)`;
