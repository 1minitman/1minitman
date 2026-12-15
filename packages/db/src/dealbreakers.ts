import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from './transactions';

// The deal-breaker pool count (migration 0077, TRX-252; MOD-04 rule P3). Other members' answers in
// a consent-gated set (faith, genotype) are not readable through `profile_answers`; the count of
// candidates that meet the member's saved deal-breakers comes from `dealbreaker_match_count()`, a
// SECURITY DEFINER function with the 0007 actor guard that returns a number, never an answer.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A uuid[] parameter; every element must be a UUID, so none can split the array literal. */
const uuidArray = (ids: readonly string[]): SQL => {
  const bad = ids.find((id) => !UUID.test(id));
  if (bad !== undefined) throw new TypeError(`dealBreakerCount: not a UUID: ${bad}`);
  return sql`${`{${ids.join(',')}}`}::uuid[]`;
};

/**
 * The SQL call `dealbreaker_match_count(viewer, candidates)`, for use inside a larger member query
 * (for example with `ARRAY(SELECT …)` as the candidates). Both arguments are SQL expressions.
 */
export const dealbreakerMatchCountSql = (viewer: SQL, candidates: SQL): SQL =>
  sql`dealbreaker_match_count(${viewer}, ${candidates})`;

/**
 * How many of `candidateIds` meet every deal-breaker `viewerId` saved, in the member's own
 * transaction (`withMemberTx` with `viewerId`). Hidden, inactive and blocked profiles are not
 * counted; a consent-gated set counts only under the candidate's current consent.
 */
export const dealBreakerCount = async (
  tx: Pick<Tx, 'execute'>,
  viewerId: string,
  candidateIds: readonly string[],
): Promise<number> => {
  const [row] = await tx.execute<{ n: number }>(
    sql`SELECT ${dealbreakerMatchCountSql(sql`${viewerId}::uuid`, uuidArray(candidateIds))} AS n`,
  );
  return Number(row?.n ?? 0);
};
