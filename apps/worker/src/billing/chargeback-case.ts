import type postgres from 'postgres';

/**
 * MOD-10 rule 23 (P-0870; TRX-645; GAP-MOD10-100, decided by the owner on 23 Dec 2026): a lost
 * card dispute opens a chargeback review case in the A14 moderation queue, suggesting a
 * `chargeback` restriction that a moderator confirms (the normal sanction path) or dismisses.
 * Nothing is applied here: no restriction, no notice to the member.
 *
 * The case is `payment_risk` with source `disputes` and the dispute's id, so the table's
 * `UNIQUE (kind, source_table, source_id)` keeps it to one per dispute: opening again changes
 * nothing. Flutterwave documents no chargeback webhook, so a dispute turns lost in the worker
 * only: `billing.disputes_sync` copying the list, or `billing.sync` recording an admin's decision
 * that Flutterwave shows decided. Both call this; every sync run also opens any lost dispute's
 * missing case (one lost before this shipped, or a run that failed after saving).
 *
 * The subject is the member who paid (`transactions.user_id`, never null). A member already erased
 * gets no case: there is no account left to restrict.
 */

export const CHARGEBACK_CASE_KIND = 'payment_risk';
export const CHARGEBACK_CASE_SOURCE = 'disputes';
/** As A14's default for a case with no stated priority (1 most urgent, 5 least). */
export const CHARGEBACK_CASE_PRIORITY = 3;
export const CHARGEBACK_CASE_SLA_KEY = 'billing.chargeback_case_sla_minutes';
/** The seed (migration 0251), PROPOSED: the owner's value is GAP-MOD10-102. */
export const DEFAULT_CHARGEBACK_CASE_SLA_MINUTES = 1440;

/** The SLA from `remote_config`; a missing or malformed value is the seed. */
export const chargebackCaseSlaMinutes = (value: unknown): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_CHARGEBACK_CASE_SLA_MINUTES;

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Opens the chargeback review case of every lost dispute that has none, or of the one dispute
 * named. Answers the ids of the cases opened (none when they were open already).
 */
export const openChargebackCases = async (
  sql: Sql,
  disputeId: string | null = null,
): Promise<string[]> => {
  const [config] = await (sql as postgres.Sql)<{ value: unknown }[]>`
    SELECT value FROM remote_config WHERE key = ${CHARGEBACK_CASE_SLA_KEY}`;
  const minutes = chargebackCaseSlaMinutes(config?.value);
  const rows = await (sql as postgres.Sql)<{ id: string }[]>`
    INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                  country, status, sla_due_at)
    SELECT ${CHARGEBACK_CASE_KIND}::case_kind_t, t.user_id, ${CHARGEBACK_CASE_SOURCE}, d.id,
           ${CHARGEBACK_CASE_PRIORITY}, u.country, 'queued',
           now() + make_interval(mins => ${minutes})
      FROM disputes d
      JOIN transactions t ON t.id = d.transaction_id
      JOIN users u ON u.id = t.user_id
     WHERE d.status = 'lost' AND u.deleted_at IS NULL
       AND (${disputeId}::uuid IS NULL OR d.id = ${disputeId}::uuid)
    ON CONFLICT (kind, source_table, source_id) DO NOTHING
    RETURNING id::text AS id`;
  return rows.map((row) => row.id);
};
