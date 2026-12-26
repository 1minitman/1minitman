import type { Tx } from '@1minitman/db';
import { CASE_PRIORITY } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import type { SupportEscalation } from '../../support';

// A support ticket escalated to trust and safety (MOD-14-API-followup-escalation-adapter, P-0552;
// MOD-14 rule 10, GAP-MOD14-24, TRX-337; coordinator rulings 16 Dec 2026). The ticket's one
// `safety_escalation` case on A14's queue (UNIQUE kind, source_table, source_id), opened in the
// escalation's audited transaction, which already holds the ticket's row lock:
//   - new: the member as subject and their country (a contact's ticket: neither), the highest
//     priority, queued, due `safety.ack_target_minutes` from now (GAP-MOD14-48: no support key yet);
//   - again while open: the same case, unchanged;
//   - again once decided or closed (`case_status_t`'s ends; A14 works `queued` and `claimed`, and
//     `awaiting_member` waits on the member's age check): back to `queued`, due afresh, its claim
//     cleared as every return to the queue clears it (`releaseCases`, `escalateCases`), and its
//     decision and decision time cleared (coordinator, 16 Dec 2026), so A14's QA, which takes a
//     case with `decided_at` set, no longer offers it. The old status, decision and time go to the
//     escalation's audit row (`before`); the ledger (`moderation_actions`) keeps the decision too.
//     A pending approval (A14a) is cleared as well: nothing clears it once the approval has run,
//     and a queued case pointing at one would show in A14 as awaiting approval.
//     `auto_decided`, `sampled_for_qa` and the `qa_*` columns are left alone: only badge cases
//     carry them (A26), never a support escalation.
//     No CHECK or trigger needs them on a queued row: 0001's CHECKs bind `claimed` and `decided`
//     only, and 0105's trigger acts on `claimed` only.

export const SUPPORT_ESCALATION_SLA_KEY = 'safety.ack_target_minutes';

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The statuses a case has ended in (`case_status_t`). */
const ENDED = sql`('decided', 'closed')`;

/** The minutes, or 503 while the key is not set (as A14's age-check period, `dueDays`). */
const ackMinutes = async (tx: Tx): Promise<number> => {
  const [row] = await tx.execute<{ value: unknown }>(sql`
    SELECT value FROM remote_config WHERE key = ${SUPPORT_ESCALATION_SLA_KEY}`);
  const minutes = row?.value;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1) {
    throw new ProblemError(
      'dependency_unavailable',
      {
        detail: `The escalation target is not set (${SUPPORT_ESCALATION_SLA_KEY}).`,
      },
      { expected: true },
    );
  }
  return minutes;
};

/** MOD-14's `SupportEscalation` port, on `moderation_cases`. */
export const supportTicketCases: SupportEscalation = {
  async open(tx, { ticketId, memberId }) {
    const minutes = await ackMinutes(tx);
    const [row] = await tx.execute<{
      id: string;
      previous_status: string | null;
      previous_decision: string | null;
      previous_decided_at: string | null;
      reopened: boolean;
    }>(sql`
      WITH prior AS (
        SELECT status::text AS status, decision::text AS decision,
               ${iso(sql`decided_at`)} AS decided_at
          FROM moderation_cases
         WHERE kind = 'safety_escalation' AND source_table = 'support_tickets'
           AND source_id = ${ticketId}::uuid
      ), upserted AS (
        INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, country,
                                      priority, status, sla_due_at)
        SELECT 'safety_escalation', u.id, 'support_tickets', ${ticketId}::uuid, u.country,
               ${CASE_PRIORITY.highest}, 'queued', now() + make_interval(mins => ${minutes})
          FROM (SELECT 1) one
          LEFT JOIN users u ON u.id = ${memberId}::uuid
        ON CONFLICT (kind, source_table, source_id) DO UPDATE
           SET status = CASE WHEN moderation_cases.status IN ${ENDED} THEN 'queued'
                             ELSE moderation_cases.status END,
               sla_due_at = CASE WHEN moderation_cases.status IN ${ENDED} THEN EXCLUDED.sla_due_at
                                 ELSE moderation_cases.sla_due_at END,
               claimed_by = CASE WHEN moderation_cases.status IN ${ENDED} THEN NULL
                                 ELSE moderation_cases.claimed_by END,
               claimed_at = CASE WHEN moderation_cases.status IN ${ENDED} THEN NULL
                                 ELSE moderation_cases.claimed_at END,
               decision = CASE WHEN moderation_cases.status IN ${ENDED} THEN NULL
                               ELSE moderation_cases.decision END,
               decided_at = CASE WHEN moderation_cases.status IN ${ENDED} THEN NULL
                                 ELSE moderation_cases.decided_at END,
               pending_approval_id = CASE WHEN moderation_cases.status IN ${ENDED} THEN NULL
                                          ELSE moderation_cases.pending_approval_id END,
               updated_at = now()
        RETURNING id::text AS id
      )
      SELECT upserted.id, prior.status AS previous_status,
             prior.decision AS previous_decision, prior.decided_at AS previous_decided_at,
             COALESCE(prior.status IN ${ENDED}, false) AS reopened
        FROM upserted LEFT JOIN prior ON true`);
    return {
      caseRef: row!.id,
      reopened: row!.reopened,
      ...(row!.previous_status
        ? {
            previous: {
              status: row!.previous_status,
              decision: row!.previous_decision,
              decidedAt: row!.previous_decided_at,
            },
          }
        : {}),
    };
  },
};
