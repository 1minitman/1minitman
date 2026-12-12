import type { Sql } from 'postgres';

// The review-queue claim rules shared by the API and the worker (MOD-04-API-05, TRX-206; rulings
// R16 and R29). A claimed case with no decision for `cases.claim_timeout_minutes` goes back to
// its queue: the API lets another reviewer take it at once (its claim UPDATE accepts a stale
// claim), and the `cases.release_stale` job returns it to `queued` for everyone. One queue table,
// `moderation_cases`, holds every queue's cases (A12, A13, A14), so one release covers them all.

/** The remote-config key of the claim timeout (baseline, A14, AD-26). */
export const CLAIM_TIMEOUT_KEY = 'cases.claim_timeout_minutes';

/** The baseline value, used only when the key has no value. */
export const CLAIM_TIMEOUT_DEFAULT_MINUTES = 30;

/** A case the release returned to its queue. */
export interface ReleasedClaim {
  id: string;
  kind: string;
  country: string | null;
  claimedBy: string;
}

/** The claim timeout in minutes: the key's value, else the baseline 30. */
export const claimTimeoutMinutes = async (sql: Sql): Promise<number> => {
  const [row] = await sql<{ minutes: number | null }[]>`
    SELECT (value #>> '{}')::int AS minutes FROM remote_config WHERE key = ${CLAIM_TIMEOUT_KEY}`;
  const minutes = row?.minutes;
  return typeof minutes === 'number' && minutes > 0 ? minutes : CLAIM_TIMEOUT_DEFAULT_MINUTES;
};

/**
 * Returns every case claimed longer than `minutes` ago with no decision to `queued`, in batches
 * of `batchSize` (each its own short transaction), and answers the cases released. Rows are
 * taken `FOR UPDATE SKIP LOCKED` in a materialized CTE and re-checked by the UPDATE, so a case a
 * reviewer is deciding at that moment is left to them and a second run changes nothing.
 * `onlyIds` is for tests that share a database with other suites.
 */
export const releaseStaleClaims = async (
  sql: Sql,
  {
    minutes,
    batchSize = 200,
    onlyIds,
  }: { minutes: number; batchSize?: number; onlyIds?: readonly string[] },
): Promise<ReleasedClaim[]> => {
  const scope = onlyIds ? [...onlyIds] : null;
  const released: ReleasedClaim[] = [];
  for (;;) {
    const rows = await sql.begin(
      (tx) => tx<{ id: string; kind: string; country: string | null; claimed_by: string }[]>`
        WITH stale AS MATERIALIZED (
          SELECT id, claimed_by FROM moderation_cases
           WHERE status = 'claimed'
             AND claimed_at < now() - make_interval(mins => ${minutes})
             AND (${scope}::uuid[] IS NULL OR id = ANY(${scope}::uuid[]))
           ORDER BY claimed_at, id
           LIMIT ${batchSize}
           FOR UPDATE SKIP LOCKED)
        UPDATE moderation_cases c
           SET status = 'queued', claimed_by = NULL, claimed_at = NULL
          FROM stale
         WHERE c.id = stale.id AND c.status = 'claimed'
        RETURNING c.id, c.kind::text AS kind, c.country, stale.claimed_by`,
    );
    for (const row of rows) {
      released.push({
        id: row.id,
        kind: row.kind,
        country: row.country,
        claimedBy: row.claimed_by,
      });
    }
    if (rows.length === 0) break;
  }
  return released;
};
