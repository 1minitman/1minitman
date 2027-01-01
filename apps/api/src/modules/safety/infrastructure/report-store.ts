import {
  blockMember,
  closeConversation,
  recordTrustSignal,
  withMemberTx,
  type ClosedConversation,
  type Database,
  type Tx,
} from '@1minitman/db';
import { reports } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { defineKeysetList } from '../../../platform/pagination';
import type {
  MyReportRow,
  ReportStore,
  ReportTx,
  ResolvedSubject,
} from '../application/report-ports';
import { MONEY_REASONS } from '../domain/reports';

// PostgreSQL side of reports (MOD-09-API-04, P-0486). Every statement runs in the member's own
// transaction (`withMemberTx`): `report_evidence` takes INSERTs only, on the caller's own report
// (0097's policy), with ids made here and no RETURNING; the chat snapshot and a reported message's
// sender go through 0100's definers, which read conversations the caller has hidden.

/**
 * A PostgreSQL array literal for a bound parameter: drizzle's `sql` spreads a JS array into a list.
 * Only uuids (checked by the request schema) and the module's own reason keys pass through it.
 */
const pgArray = (values: readonly string[]) => `{${values.join(',')}}`;

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const myReports = defineKeysetList({
  list: 'member.my_reports',
  sorts: { newest: { column: reports.createdAt, kind: 'timestamp', direction: 'desc' } },
  id: reports.id,
});

const reportTx = (
  tx: Tx,
  memberId: string,
  deps: { undoSeconds: () => number | Promise<number> },
): ReportTx => {
  const one = async <T extends Record<string, unknown>>(query: SQL) =>
    (await tx.execute<T>(query))[0] ?? null;

  const owner = async (
    input: Parameters<ReportTx['resolveSubject']>[0],
  ): Promise<ResolvedSubject | null> => {
    switch (input.subject_type) {
      case 'user':
        return input.reported_user_id ? { reportedUserId: input.reported_user_id } : null;
      case 'message': {
        const row = await one<{ sender: string | null }>(sql`
          SELECT report_message_sender(${input.subject_id}::uuid, ${memberId}::uuid)::text AS sender`);
        return row?.sender ? { reportedUserId: row.sender } : null;
      }
      case 'dm_request': {
        const row = await one<{ other: string }>(sql`
          SELECT (CASE WHEN sender_id = ${memberId}::uuid THEN recipient_id ELSE sender_id END)::text AS other
            FROM dm_requests
           WHERE id = ${input.subject_id}::uuid
             AND ${memberId}::uuid IN (sender_id, recipient_id)`);
        return row ? { reportedUserId: row.other } : null;
      }
      case 'call': {
        const row = await one<{ other: string }>(sql`
          SELECT (CASE WHEN caller_id = ${memberId}::uuid THEN callee_id ELSE caller_id END)::text AS other
            FROM calls
           WHERE id = ${input.subject_id}::uuid
             AND ${memberId}::uuid IN (caller_id, callee_id)`);
        return row ? { reportedUserId: row.other, callId: input.subject_id! } : null;
      }
      case 'media': {
        const row = await one<{ owner: string }>(sql`
          SELECT user_id::text AS owner FROM media_assets
           WHERE id = ${input.subject_id}::uuid
             AND kind IN ('photo', 'clip', 'voice_prompt') AND status = 'active'`);
        return row ? { reportedUserId: row.owner } : null;
      }
      case 'group_message': {
        // P-0738: a message of a live group the caller is an active member of, sent since they
        // joined (the room as they saw it; 0217 freezes the same window). Never a system or a
        // deleted message.
        const row = await one<{ sender: string }>(sql`
          SELECT m.sender_id::text AS sender
            FROM group_messages m
            JOIN group_members gm ON gm.group_id = m.group_id AND gm.user_id = ${memberId}::uuid
                                 AND gm.status = 'active'
            JOIN groups g ON g.id = m.group_id
           WHERE m.id = ${input.subject_id}::uuid
             AND m.sender_id IS NOT NULL AND m.deleted_at IS NULL
             AND m.created_at >= gm.joined_at
             AND g.deleted_at IS NULL AND g.status IN ('active', 'paused')
           LIMIT 1`);
        return row ? { reportedUserId: row.sender, groupMessage: true } : null;
      }
      case 'meetup': {
        // P-0738: a meet-up the caller takes part in. A date is about the other person; a group
        // meet-up about its organiser, or about the participant the caller names. A name that is
        // not a participant is the same null as an unknown meet-up (coordinator, Q3), so nothing
        // tells who takes part.
        const row = await one<{
          kind: string;
          created_by: string;
          other: string | null;
          in_date: boolean;
          in_group: boolean;
          named: boolean;
        }>(sql`
          SELECT m.kind::text AS kind, m.created_by::text AS created_by,
                 (CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b
                       WHEN c.user_b = ${memberId}::uuid THEN c.user_a END)::text AS other,
                 (m.kind = 'date' AND EXISTS (
                    SELECT 1 FROM conversation_participants p
                     WHERE p.conversation_id = m.conversation_id
                       AND p.user_id = ${memberId}::uuid)) AS in_date,
                 (m.kind = 'group' AND (
                    m.created_by = ${memberId}::uuid
                    OR EXISTS (SELECT 1 FROM meetup_rsvps r
                                WHERE r.meetup_id = m.id AND r.user_id = ${memberId}::uuid)
                    OR EXISTS (SELECT 1 FROM group_members gm
                                WHERE gm.group_id = m.group_id AND gm.user_id = ${memberId}::uuid
                                  AND gm.status = 'active'))) AS in_group,
                 (${input.reported_user_id ?? null}::uuid IS NOT NULL AND (
                    m.created_by = ${input.reported_user_id ?? null}::uuid
                    OR EXISTS (SELECT 1 FROM meetup_rsvps r
                                WHERE r.meetup_id = m.id
                                  AND r.user_id = ${input.reported_user_id ?? null}::uuid
                                  AND r.status IN ('going', 'maybe', 'invited')))) AS named
            FROM meetups m LEFT JOIN conversations c ON c.id = m.conversation_id
           WHERE m.id = ${input.subject_id}::uuid`);
        if (!row) return null;
        if (row.in_date && row.other) return { reportedUserId: row.other };
        if (!row.in_group) return null;
        if (input.reported_user_id) {
          return row.named ? { reportedUserId: input.reported_user_id } : null;
        }
        return { reportedUserId: row.created_by };
      }
      case 'group': {
        // P-0738: a live group the caller can see (a member, or one not by invitation), and whose
        // owner has not blocked them (as 0158's room). About the group: no member.
        const row = await one<{ id: string }>(sql`
          SELECT g.id::text AS id FROM groups g
           WHERE g.id = ${input.subject_id}::uuid
             AND g.deleted_at IS NULL AND g.status IN ('active', 'paused')
             AND NOT is_blocked_pair(${memberId}::uuid, g.owner_id)
             AND (g.join_rule <> 'invite'
                  OR EXISTS (SELECT 1 FROM group_members gm
                              WHERE gm.group_id = g.id AND gm.user_id = ${memberId}::uuid
                                AND gm.status = 'active'))`);
        return row ? { reportedUserId: null, groupId: row.id } : null;
      }
      default:
        return null;
    }
  };

  return {
    async resolveSubject(input) {
      const subject = await owner(input);
      if (!subject) return null;
      // A reported member named in the request must be the subject's owner.
      if (input.reported_user_id && input.reported_user_id !== subject.reportedUserId) return null;
      // A group (P-0738) is about no member: its visibility was the whole check.
      if (subject.reportedUserId === null) return subject;
      if (subject.reportedUserId === memberId) return subject;
      // Rule 1, TRX-278: a member who has blocked the caller is unknown to them; a member the caller
      // has blocked can still be reported. `is_blocked_pair` sees both directions, `blocks` (RLS)
      // only the caller's own.
      const row = await one<{ live: boolean; hidden: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM users u
                        WHERE u.id = ${subject.reportedUserId}::uuid AND u.deleted_at IS NULL) AS live,
               (is_blocked_pair(${memberId}::uuid, ${subject.reportedUserId}::uuid)
                AND NOT EXISTS (SELECT 1 FROM blocks b
                                 WHERE b.blocker_id = ${memberId}::uuid
                                   AND b.blocked_id = ${subject.reportedUserId}::uuid
                                   AND b.unblocked_at IS NULL)) AS hidden`);
      return row?.live && !row.hidden ? subject : null;
    },

    async reason(key) {
      const row = await one<{ severity: number; sla_minutes: number; is_active: boolean }>(sql`
        SELECT severity, sla_minutes, is_active FROM report_reasons WHERE key = ${key}`);
      return row
        ? { severity: row.severity, slaMinutes: row.sla_minutes, isActive: row.is_active }
        : null;
    },

    async screenshots(ids) {
      const rows = await tx.execute<{ id: string; owned: boolean; status: string }>(sql`
        SELECT id::text AS id, (user_id = ${memberId}::uuid AND kind = 'evidence') AS owned,
               status::text AS status
          FROM media_assets WHERE id = ANY (${pgArray(ids)}::uuid[])`);
      return rows.map((row) => ({ id: row.id, ownedEvidence: row.owned, status: row.status }));
    },

    async hasConversationWith(reportedUserId) {
      const row = await one<{ found: boolean }>(sql`
        SELECT EXISTS (
          SELECT 1 FROM conversation_participants p
            JOIN conversations c ON c.id = p.conversation_id
           WHERE p.user_id = ${memberId}::uuid
             AND ${reportedUserId}::uuid IN (c.user_a, c.user_b)) AS found`);
      return row?.found === true;
    },

    async insertReport({ reportedUserId, input, includeMessages, severity, slaDueAt }) {
      const row = await one<{ id: string; public_ref: string }>(sql`
        INSERT INTO reports (reporter_id, reported_user_id, subject_type, subject_id, context,
                             reason_key, details, include_messages, also_blocked, severity,
                             sla_due_at)
        VALUES (${memberId}::uuid, ${reportedUserId}::uuid, ${input.subject_type}::report_subject_t,
                ${input.subject_id ?? null}::uuid, ${input.context}::report_context_t,
                ${input.reason_key}, ${input.details ?? null}, ${includeMessages},
                ${input.also_block}, ${severity}, ${slaDueAt.toISOString()}::timestamptz)
        RETURNING id::text AS id, public_ref`);
      return { id: row!.id, publicRef: row!.public_ref, status: 'open' };
    },

    async freezeGroupMessages(reportId) {
      const row = await one<{ frozen: number }>(sql`
        SELECT freeze_report_group_messages(${reportId}::uuid, ${memberId}::uuid) AS frozen`);
      return row?.frozen ?? 0;
    },

    async openOrJoinGroupCase({ id, groupId, severity, slaDueAt }) {
      // One open review case per group's reports; two reports at once take turns (as GAP-MOD09-37).
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${`reports.group_case:${groupId}`}, 0))`);
      const open = await one<{ id: string }>(sql`
        SELECT c.id::text AS id FROM moderation_cases c
          JOIN reports r ON c.source_table = 'reports' AND r.id = c.source_id
         WHERE c.kind = 'group_review' AND r.subject_type = 'group'
           AND r.subject_id = ${groupId}::uuid
           AND c.status IN ('queued', 'claimed', 'awaiting_member')
         ORDER BY c.created_at, c.id LIMIT 1 FOR UPDATE OF c`);
      let caseId: string;
      if (open) {
        caseId = open.id;
        await tx.execute(sql`
          UPDATE moderation_cases
             SET priority = GREATEST(priority, ${severity}::smallint),
                 sla_due_at = LEAST(sla_due_at, ${slaDueAt.toISOString()}::timestamptz)
           WHERE id = ${caseId}::uuid`);
      } else {
        const opened = await one<{ id: string }>(sql`
          INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                        country, status, sla_due_at)
          VALUES ('group_review', NULL, 'reports', ${id}::uuid, ${severity},
                  (SELECT u.country FROM groups g JOIN users u ON u.id = g.owner_id
                    WHERE g.id = ${groupId}::uuid), 'queued',
                  ${slaDueAt.toISOString()}::timestamptz)
          RETURNING id::text AS id`);
        caseId = opened!.id;
      }
      await tx.execute(sql`UPDATE reports SET case_id = ${caseId}::uuid WHERE id = ${id}::uuid`);
      return caseId;
    },

    async freezeMessages(reportId) {
      const row = await one<{ frozen: number }>(sql`
        SELECT freeze_report_messages(${reportId}::uuid, ${memberId}::uuid) AS frozen`);
      return row?.frozen ?? 0;
    },

    async freezeCall(reportId, callId) {
      // Rule 3: a call report freezes its time and duration only.
      await tx.execute(sql`
        INSERT INTO report_evidence (id, report_id, kind, snapshot)
        SELECT uuid_v7(), ${reportId}::uuid, 'call_metadata',
               jsonb_build_object('started_at', started_at, 'answered_at', answered_at,
                                  'ended_at', ended_at, 'duration_s', duration_s)
          FROM calls WHERE id = ${callId}::uuid`);
    },

    async addScreenshots(reportId, mediaIds) {
      await tx.execute(sql`
        INSERT INTO report_evidence (id, report_id, kind, media_id)
        SELECT uuid_v7(), ${reportId}::uuid, 'screenshot', m
          FROM unnest(${pgArray(mediaIds)}::uuid[]) AS m`);
    },

    async openOrJoinCase({ id, reportedUserId, severity, slaDueAt }) {
      // GAP-MOD09-37: one open report case per reported member; two reports at once take turns.
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${`reports.case:${reportedUserId}`}, 0))`);
      const open = await one<{ id: string }>(sql`
        SELECT id::text AS id FROM moderation_cases
         WHERE kind = 'report' AND subject_user_id = ${reportedUserId}::uuid
           AND status IN ('queued', 'claimed', 'awaiting_member')
         ORDER BY created_at, id LIMIT 1 FOR UPDATE`);
      let caseId: string;
      if (open) {
        caseId = open.id;
        await tx.execute(sql`
          UPDATE moderation_cases
             SET priority = GREATEST(priority, ${severity}::smallint),
                 sla_due_at = LEAST(sla_due_at, ${slaDueAt.toISOString()}::timestamptz)
           WHERE id = ${caseId}::uuid`);
      } else {
        const opened = await one<{ id: string }>(sql`
          INSERT INTO moderation_cases (kind, subject_user_id, source_table, source_id, priority,
                                        country, status, sla_due_at)
          VALUES ('report', ${reportedUserId}::uuid, 'reports', ${id}::uuid, ${severity},
                  (SELECT country FROM users WHERE id = ${reportedUserId}::uuid), 'queued',
                  ${slaDueAt.toISOString()}::timestamptz)
          RETURNING id::text AS id`);
        caseId = opened!.id;
      }
      await tx.execute(sql`UPDATE reports SET case_id = ${caseId}::uuid WHERE id = ${id}::uuid`);
      return caseId;
    },

    async firstMoneyReportFrom(reportId, reportedUserId) {
      const row = await one<{ earlier: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM reports
                        WHERE reporter_id = ${memberId}::uuid
                          AND reported_user_id = ${reportedUserId}::uuid
                          AND reason_key = ANY (${pgArray(MONEY_REASONS)}::text[])
                          AND id <> ${reportId}::uuid) AS earlier`);
      return row?.earlier === false;
    },

    async recordMoneySignal(reportId, reportedUserId) {
      await recordTrustSignal(tx, {
        userId: reportedUserId,
        signal: 'money_report',
        sourceRef: reportId,
      });
    },

    async block(reportedUserId, surface) {
      // As MOD-09-API-03's block store: the block, then each conversation a new block reaches
      // through the one close path, in this transaction. A repeat leaves the live block alone.
      const result = await blockMember(tx, {
        actorId: memberId,
        targetId: reportedUserId,
        surface,
        undoSeconds: await deps.undoSeconds(),
      });
      if (!result.ok) throw new Error(`block_member refused: ${result.refusal}`);
      const closed: ClosedConversation[] = [];
      if (result.created) {
        for (const conversationId of result.conversationIds) {
          const close = await closeConversation(tx, {
            conversationId,
            reason: 'blocked',
            actorId: memberId,
          });
          if (!close.ok) throw new Error(`closeConversation refused: ${close.refusal}`);
          if (close.closed)
            closed.push({ id: conversationId, userA: close.userA, userB: close.userB });
        }
      }
      return closed;
    },
  };
};

export const postgresReportStore = (
  database: Database,
  deps: { undoSeconds: () => number | Promise<number> },
): ReportStore => ({
  // P-1411 (TRX-1186): `block.undo_seconds` is read before the member transaction opens (a cache
  // miss reads the pool), so `also_block` never needs a second connection while it holds one.
  transaction: async (memberId, run) => {
    const undoSeconds = await deps.undoSeconds();
    return withMemberTx(database, memberId, (tx) =>
      run(reportTx(tx, memberId, { undoSeconds: () => undoSeconds })),
    );
  },

  async listMine(memberId, query) {
    const page = myReports.plan({ ...query, sort: 'newest' });
    const rows = await withMemberTx(database, memberId, (tx) =>
      tx.execute<{
        id: string;
        public_ref: string;
        reason_key: string;
        reason_label_key: string;
        status: MyReportRow['status'];
        created_at: string;
        resolved_at: string | null;
        cursor_key: string;
      }>(sql`
        SELECT reports.id::text AS id, reports.public_ref, reports.reason_key,
               rr.label_key AS reason_label_key, reports.status::text AS status,
               ${iso(sql`reports.created_at`)} AS created_at,
               CASE WHEN reports.resolved_at IS NULL THEN NULL
                    ELSE ${iso(sql`reports.resolved_at`)} END AS resolved_at,
               ${page.key} AS cursor_key
          FROM reports
          JOIN report_reasons rr ON rr.key = reports.reason_key
         WHERE reports.reporter_id = ${memberId}::uuid
           ${page.where ? sql`AND ${page.where}` : sql``}
         ORDER BY ${sql.join(page.orderBy, sql`, `)}
         LIMIT ${page.fetch}`),
    );
    // Rule 1: never the reported member.
    const { items, next_cursor, prev_cursor, has_more } = page.toResponse([...rows], (row) => ({
      public_ref: row.public_ref,
      reason_key: row.reason_key,
      reason_label_key: row.reason_label_key,
      status: row.status,
      created_at: row.created_at,
      resolved_at: row.resolved_at,
    }));
    return { items, next_cursor, prev_cursor, has_more };
  },
});
