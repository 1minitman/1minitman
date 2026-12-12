import { withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { RestrictionReader, RestrictionScope } from '../../../platform/auth';

/**
 * The live restriction of a member for the guard's scope check (MOD-05-API-05, TRX-214; rule 9):
 * one indexed read per request that names a scope and finds the member restricted, never cached,
 * so a restriction bites on the next call. A row past its end is not live (the expiry job lifts
 * it later). A database error rejects; the guard then fails closed.
 */
export const postgresRestrictionReader = (database: Database): RestrictionReader => ({
  liveRestriction: (memberId) =>
    withMemberTx(database, memberId, async (tx) => {
      const [row] = await tx.execute<{ scope: RestrictionScope[]; ends_at: string | null }>(sql`
        SELECT scope,
               to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ends_at
          FROM account_restrictions
         WHERE user_id = ${memberId}::uuid AND kind = 'restricted' AND lifted_at IS NULL
           AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now())
         ORDER BY created_at DESC LIMIT 1`);
      return row ? { scope: row.scope, endsAt: row.ends_at } : null;
    }),
});
