import type { Sql } from 'postgres';

// The age-check expiry of `cases.release_stale` (MOD-09-WRK-01 part, P-0619; MOD-09 plan §4.2 job
// row "age-check expiry at due_at" and §8 "expired age checks reopen the case"; TRX-049, TRX-282,
// TRX-409; coordinator, 16 Dec 2026). A member asked for an ID has `cases.age_check_due_days` (7,
// owner decision 14 Dec 2026, P-0490) from the request: past `due_at` with no ID sent, the request
// is `expired` and its case, waiting as `awaiting_member`, goes back to `queued` with its claim
// cleared and its `sla_due_at` kept (long past, so it surfaces first). The profile stays hidden:
// migration 0102's visibility guard keeps it hidden with `age_check` while the member's newest
// request is open, expired or failed. Nothing else: no ban or restriction (a ban is the outcome of
// a failed check only), no notification. Each expiry writes a system row of the audit log.

export const AGE_CHECK_EXPIRE_ACTION = 'age_check.expire';
export const AGE_CHECK_TARGET = 'age_verification_request';

export interface ExpiredAgeCheck {
  id: string;
  caseId: string | null;
  /** Whether its case was waiting and went back to the queue. */
  caseReopened: boolean;
}

/**
 * Expires every open age-check request past `due_at` with no ID sent, in batches of `batchSize`
 * (each its own short transaction), and answers the requests expired. Rows are taken `FOR UPDATE
 * SKIP LOCKED` and re-checked by the UPDATE, so a request the member is sending an ID for at that
 * moment (MOD-09-API-05's `submit_age_check` locks it the same way) is left to them, and a second
 * run changes nothing. A request with an ID sent (`submitted_at`) waits for review and never
 * expires. `onlyIds` is for tests that share a database with other suites.
 */
export const expireAgeChecks = async (
  sql: Sql,
  { batchSize = 200, onlyIds }: { batchSize?: number; onlyIds?: readonly string[] } = {},
): Promise<ExpiredAgeCheck[]> => {
  const scope = onlyIds ? [...onlyIds] : null;
  const expired: ExpiredAgeCheck[] = [];
  for (;;) {
    const rows = await sql.begin(async (tx) => {
      const done = await tx<{ id: string; case_id: string | null; case_reopened: boolean }[]>`
        WITH due AS MATERIALIZED (
          SELECT id FROM age_verification_requests
           WHERE status = 'open' AND submitted_at IS NULL AND due_at < now()
             AND (${scope}::uuid[] IS NULL OR id = ANY(${scope}::uuid[]))
           ORDER BY due_at, id
           LIMIT ${batchSize}
           FOR UPDATE SKIP LOCKED),
        expired AS (
          UPDATE age_verification_requests r
             SET status = 'expired', decided_at = now()
            FROM due
           WHERE r.id = due.id AND r.status = 'open' AND r.submitted_at IS NULL
          RETURNING r.id, r.case_id),
        reopened AS (
          UPDATE moderation_cases c
             SET status = 'queued', claimed_by = NULL, claimed_at = NULL
            FROM expired e
           WHERE c.id = e.case_id AND c.status = 'awaiting_member'
          RETURNING c.id)
        SELECT e.id::text AS id, e.case_id::text AS case_id,
               EXISTS (SELECT 1 FROM reopened o WHERE o.id = e.case_id) AS case_reopened
          FROM expired e
         ORDER BY e.id`;
      if (done.length > 0) {
        // Array literals, not JSON or array parameters (postgres.js on a fresh connection): ids and
        // statuses only.
        const lit = (values: string[]) => `{${values.join(',')}}`;
        await tx`
          INSERT INTO admin_audit_log (actor_kind, action, target_type, target_id, before, after)
          SELECT 'system', ${AGE_CHECK_EXPIRE_ACTION}, ${AGE_CHECK_TARGET}, x.id::text,
                 '{"status":"open"}'::jsonb,
                 jsonb_build_object('status', 'expired', 'case_id', x.case_id,
                                    'case_reopened', x.case_reopened)
            FROM unnest(${lit(done.map((r) => r.id))}::uuid[],
                        ${lit(done.map((r) => r.case_id ?? 'NULL'))}::uuid[],
                        ${lit(done.map((r) => (r.case_reopened ? 't' : 'f')))}::boolean[])
                 AS x(id, case_id, case_reopened)`;
      }
      return done;
    });
    for (const row of rows) {
      expired.push({ id: row.id, caseId: row.case_id, caseReopened: row.case_reopened });
    }
    if (rows.length < batchSize) break;
  }
  return expired;
};
