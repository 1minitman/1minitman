import { sql, type SQL } from 'drizzle-orm';
import type { Scope } from '../../admin-access';
import { SAFETY_CHANNEL } from '../domain/safety-visibility';

// `domain/safety-visibility.ts` as SQL fragments (P-0641, TRX-425), shared by every admin read of
// `support_tickets`: the support inbox, Member 360's support tab and the dispute evidence pack,
// which never lists a safety ticket (GAP-MOD14-55). Each takes the columns of the caller's own
// query, so no read copies the rule.

/** The ticket's `channel` column is the safety channel. */
export const isSafetyChannelSql = (channel: SQL): SQL =>
  sql`(${channel}::text = ${SAFETY_CHANNEL})`;

/**
 * `caseScopeCoversTicket` for any scope of `caseScopes`, against the ticket's member's `country`
 * (NULL for a contact's ticket, which only a global grant covers). City, queue and own cover none
 * (GAP-MOD14-54). No scope: false.
 */
export const caseScopesCoverSql = (caseScopes: readonly Scope[], country: SQL): SQL => {
  const parts: SQL[] = [];
  for (const scope of caseScopes) {
    if (scope.kind === 'global') return sql`true`;
    if (scope.kind === 'country' && scope.value) {
      parts.push(sql`(${country} IS NOT NULL AND ${country} = ${scope.value})`);
    }
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
};
