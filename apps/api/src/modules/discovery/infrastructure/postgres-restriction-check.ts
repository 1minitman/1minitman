import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { RestrictionCheck } from '../application/shared-ports';

// A live `account_restrictions` row of the member whose scope contains the asked one
// (GAP-MOD07-21). Live is `lifted_at IS NULL AND starts_at <= now() AND (ends_at IS NULL OR
// ends_at > now())`: a row past its end that `restrictions.expire` has not processed yet does not
// count. Every kind counts (a suspension or ban carries the scopes too), though the member guard
// already refuses suspended and banned accounts by `users.status`.

const isTx = (source: Database | Tx): source is Tx => 'execute' in source;

/**
 * Given a transaction, reads in it (the reaction's own, so a request holds one connection);
 * given the database, reads in a member transaction of its own.
 */
export const postgresRestrictionCheck = (source: Database | Tx): RestrictionCheck => {
  const read = async (tx: Tx, memberId: string, scope: string) => {
    const rows = await tx.execute(sql`
      SELECT 1 FROM account_restrictions
       WHERE user_id = ${memberId}::uuid AND ${scope} = ANY(scope)
         AND lifted_at IS NULL AND starts_at <= now()
         AND (ends_at IS NULL OR ends_at > now())
       LIMIT 1`);
    return rows.length > 0;
  };
  return {
    restrictedFrom: (memberId, scope) =>
      isTx(source)
        ? read(source, memberId, scope)
        : withMemberTx(source, memberId, (tx) => read(tx, memberId, scope)),
  };
};
