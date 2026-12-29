import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import {
  ESCALATION_ROW_SELECT as SELECT_ROW,
  isoTime as iso,
  isoTimeOrNull as isoOrNull,
  readEscalationRow,
  toEscalationRow,
  type Database,
  type EscalationRowRaw as Row,
  type Tx,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { scopeAllows, withAuditedAdminTx } from '../../admin-access';
import { recordMemberView } from '../../member-administration';
import type {
  AdminEscalation,
  AdminEscalationDetail,
  EscalationActor,
  EscalationsStore,
  EscalationWritten,
} from '../application/escalation-ports';
import {
  CLOSED_STATUSES,
  decodeQueueCursor,
  encodeQueueCursor,
  ESCALATION_PERMISSION,
  escalationInScope,
  isClosed,
  statusAfterStep,
  URGENT_KINDS,
} from '../domain/escalations';
import { escalationCoveredBy, escalationScopeCondition } from './escalation-scope';

// A15 on PostgreSQL (MOD-13-API-09, P-0587): `app_admin_api` (BYPASSRLS), so every read and
// write matches the escalation against the admin's scopes itself: a list in SQL, one row in
// `scopeAllows` (outside every scope: 404, never 403). Each write runs in an audited
// transaction and appends one immutable `safety_escalation_updates` row (rule 23).
// `safety_escalations.notes` is never written (TRX-026). No phone number, contact name or place
// is selected for the queue row; the detail adds the desk's cards (coordinator, 15 Dec 2026).

const PAGE = 50;
/** P-1007 (TRX-783): the queue's default page, admin-managed within the contract's 1..100. */
export const ESCALATIONS_PAGE_SETTINGS = {
  'meetup.escalations_page_size': { fallback: PAGE, min: 1, max: 100 },
} as const;
/** `admin_notifications.type` of a new escalation, as the worker's `checkin.escalate` writes it. */
export const ESCALATION_NOTICE_TYPE = 'safety.escalation_created';
const NOTICE_LABELS: Record<string, string> = {
  missed_checkin: 'Missed check-in',
  need_help: 'Needs help',
  emergency_call: 'Emergency call',
  urgent_report: 'Urgent report',
  money_scam_pattern: 'Money scam pattern',
};
const inList = (values: readonly string[]) =>
  sql`(${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )})`;
const CLOSED = inList(CLOSED_STATUSES);
const URGENT = inList(URGENT_KINDS);

/** The contract's row: the shared reader's, typed by the admin contract's enums. */
const toEscalation = (row: Row): AdminEscalation => toEscalationRow(row) as AdminEscalation;

const scopeColumns = {
  country: sql`u.country::text`,
  cityId: sql`p.city_id`,
  assignedAdminId: sql`e.assigned_admin_id`,
};

/** The row, if the admin's scopes cover it; else 404 (rule 2: scope cannot be probed). */
const loadRow = async (tx: Tx, actor: EscalationActor, id: string, lock: boolean): Promise<Row> => {
  const rows = (await tx.execute(sql`
    ${SELECT_ROW}
     WHERE e.id = ${id}::uuid
     ${lock ? sql`FOR UPDATE OF e` : sql``}`)) as unknown as Row[];
  const row = rows[0];
  if (
    !row ||
    !escalationInScope(
      actor.scopes,
      {
        country: row.country,
        city: row.city_id === null ? null : String(row.city_id),
        assignedAdminId: row.assigned_admin_id,
      },
      actor.adminId,
    )
  ) {
    throw new ProblemError('not_found');
  }
  return row;
};

const written = async (tx: Tx, actor: EscalationActor, id: string): Promise<EscalationWritten> => {
  const row = await loadRow(tx, actor, id, false);
  return {
    row: toEscalation(row),
    country: row.country,
    city: row.city_id === null ? null : String(row.city_id),
    assignedAdminId: row.assigned_admin_id,
  };
};

const refuseClosed = (row: Row) => {
  if (isClosed(row.status)) {
    throw new ProblemError('illegal_state', {
      detail: 'The escalation is resolved or a false alarm: nothing more is written',
    });
  }
};

/** Audit fields that hold no personal data (the timeline's free text is masked by default). */
const PLAIN = ['status', 'kind', 'outcome', 'assigned_admin_id', 'acknowledged_at', 'resolved_at'];

export const postgresEscalationsStore = (
  database: Database,
  /** `meetup.escalations_page_size`, read per list (P-1007); else 50. */
  pageSize: () => number = () => PAGE,
): EscalationsStore => ({
  queue: (actor, query) =>
    database.db.transaction(async (tx) => {
      const limit = query.limit ?? pageSize();
      const where: SQL[] = [escalationScopeCondition(actor.scopes, actor.adminId, scopeColumns)];
      if (query.status) where.push(sql`e.status = ${query.status}`);
      if (query.kind) where.push(sql`e.kind::text = ${query.kind}`);
      if (query.country) where.push(sql`u.country::text = ${query.country}`);
      if (query.cursor) {
        const key = decodeQueueCursor(query.cursor);
        where.push(sql`(CASE WHEN e.status IN ${CLOSED} THEN 1 ELSE 0 END,
                        CASE WHEN e.kind::text IN ${URGENT} THEN 0 ELSE 1 END, e.created_at, e.id)
                     > (${key.closed}::int, ${key.urgent}::int, ${key.createdAt}::timestamptz,
                        ${key.id}::uuid)`);
      }
      const rows = (await tx.execute(sql`
        ${SELECT_ROW}
         WHERE ${sql.join(where, sql` AND `)}
         ORDER BY closed, urgent, e.created_at, e.id
         LIMIT ${limit + 1}`)) as unknown as Row[];
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toEscalation),
        next_cursor:
          rows.length > limit && last
            ? encodeQueueCursor({
                closed: Number(last.closed),
                urgent: Number(last.urgent),
                createdAt: last.created_key,
                id: last.id,
              })
            : null,
      };
    }),

  // P-1042 (TRX-818; P-1040 R1, STD-11 THR-55): the detail shows the member, the other member
  // of a date and the member's trusted contacts, so each open writes `member.view` for the member
  // and for the other member, in the read's transaction, as the case detail does.
  detail: (actor, id) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const row = await loadRow(tx, actor, id, false);
      const timeline = (await tx.execute(sql`
        SELECT id::text AS id, admin_id::text AS admin_id, kind, contact_method, authority_name,
               contacted_at, authority_reference, outcome, note, created_at
          FROM safety_escalation_updates
         WHERE escalation_id = ${id}::uuid
         ORDER BY created_at, id`)) as unknown as {
        id: string;
        admin_id: string | null;
        kind: string;
        contact_method: string | null;
        authority_name: string | null;
        contacted_at: string | null;
        authority_reference: string | null;
        outcome: string | null;
        note: string | null;
        created_at: string;
      }[];
      const [cards] = (await tx.execute(sql`
        SELECT o.id::text AS other_id, o.first_name AS other_first_name,
               o.is_verified AS other_verified,
               co.emergency_number, co.emergency_number_verified_at IS NOT NULL AS emergency_verified,
               CASE WHEN c.status::text IN ('alerted', 'escalated') THEN right(ph.e164::text, 4) END
                 AS member_phone_last4,
               c.last_coarse_location IS NOT NULL AS location_available
          FROM safety_escalations e
          JOIN users u ON u.id = e.user_id
          LEFT JOIN countries co ON co.iso2 = u.country
          LEFT JOIN meetups m ON m.id = e.meetup_id
          LEFT JOIN conversations cv ON cv.id = m.conversation_id AND m.kind = 'date'
          LEFT JOIN users o
            ON o.id = CASE WHEN cv.user_a = e.user_id THEN cv.user_b ELSE cv.user_a END
          LEFT JOIN safety_checkins c ON c.id = e.checkin_id
          LEFT JOIN LATERAL (
            SELECT p.e164 FROM phone_numbers p
             WHERE p.user_id = e.user_id AND p.verified_at IS NOT NULL AND p.released_at IS NULL
             ORDER BY p.verified_at DESC LIMIT 1) ph ON true
         WHERE e.id = ${id}::uuid`)) as unknown as {
        other_id: string | null;
        other_first_name: string | null;
        other_verified: boolean | null;
        emergency_number: string | null;
        emergency_verified: boolean;
        member_phone_last4: string | null;
        location_available: boolean | null;
      }[];
      const contacts = (await tx.execute(sql`
        SELECT t.id::text AS id, t.name, t.relationship, t.channel::text AS channel,
               t.status::text AS status, right(t.phone::text, 4) AS phone_last4,
               lm.kind AS last_kind, lm.direction AS last_direction,
               lm.status::text AS last_status, lm.created_at AS last_at
          FROM trusted_contacts t
          LEFT JOIN LATERAL (
            SELECT m.kind, m.direction, m.status, m.created_at FROM trusted_contact_messages m
             WHERE m.trusted_contact_id = t.id
             ORDER BY m.created_at DESC, m.id DESC LIMIT 1) lm ON true
         WHERE t.user_id = ${row.user_id}::uuid AND t.removed_at IS NULL
         ORDER BY t.created_at, t.id`)) as unknown as {
        id: string;
        name: string;
        relationship: string | null;
        channel: string;
        status: string;
        phone_last4: string;
        last_kind: string | null;
        last_direction: string | null;
        last_status: string | null;
        last_at: string | null;
      }[];
      const detail: AdminEscalationDetail = {
        ...toEscalation(row),
        timeline: timeline.map((u) => ({
          id: u.id,
          admin_id: u.admin_id,
          kind: u.kind as AdminEscalationDetail['timeline'][number]['kind'],
          contact_method:
            u.contact_method as AdminEscalationDetail['timeline'][number]['contact_method'],
          authority_name: u.authority_name,
          contacted_at: isoOrNull(u.contacted_at),
          authority_reference: u.authority_reference,
          outcome: u.outcome as AdminEscalationDetail['timeline'][number]['outcome'],
          note: u.note,
          created_at: iso(u.created_at),
        })),
        other_member: cards?.other_id
          ? {
              id: cards.other_id,
              first_name: cards.other_first_name,
              verified: cards.other_verified === true,
            }
          : null,
        emergency: cards?.emergency_number
          ? { number: cards.emergency_number, verified: cards.emergency_verified === true }
          : null,
        trusted_contacts: contacts.map((t) => ({
          id: t.id,
          name: t.name,
          relationship: t.relationship,
          channel: t.channel as AdminEscalationDetail['trusted_contacts'][number]['channel'],
          status: t.status as AdminEscalationDetail['trusted_contacts'][number]['status'],
          phone_last4: t.phone_last4,
          last_message:
            t.last_kind !== null && t.last_at !== null
              ? {
                  kind: t.last_kind as NonNullable<
                    AdminEscalationDetail['trusted_contacts'][number]['last_message']
                  >['kind'],
                  direction: t.last_direction as 'outbound' | 'inbound',
                  status: t.last_status as NonNullable<
                    AdminEscalationDetail['trusted_contacts'][number]['last_message']
                  >['status'],
                  at: iso(t.last_at),
                }
              : null,
        })),
        member_phone_last4: cards?.member_phone_last4 ?? null,
        location_available: cards?.location_available === true,
      };
      for (const member of new Set([row.user_id, cards?.other_id ?? null])) {
        if (member) await recordMemberView(audit, member);
      }
      return detail;
    }),

  acknowledge: (actor, id, input) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const row = await loadRow(tx, actor, id, true);
      refuseClosed(row);
      if (row.acknowledged_at !== null) {
        throw new ProblemError('illegal_state', {
          detail: 'The escalation is already acknowledged',
        });
      }
      await tx.execute(sql`
        UPDATE safety_escalations
           SET acknowledged_at = now(),
               status = CASE WHEN status = 'open' THEN 'acknowledged' ELSE status END
         WHERE id = ${id}::uuid`);
      await tx.execute(sql`
        INSERT INTO safety_escalation_updates (escalation_id, admin_id, kind, note)
        VALUES (${id}::uuid, ${actor.adminId}::uuid, 'acknowledged', ${input.note ?? null})`);
      const after = await written(tx, actor, id);
      await audit({
        action: 'escalation.acknowledge',
        targetType: 'safety_escalation',
        targetId: id,
        before: { status: row.status, acknowledged_at: null },
        after: { status: after.row.status, acknowledged_at: after.row.acknowledged_at },
        plain: PLAIN,
      });
      return after;
    }),

  step: (actor, id, input) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const row = await loadRow(tx, actor, id, true);
      refuseClosed(row);
      const status = statusAfterStep(input.kind);
      const outcome =
        input.kind === 'resolved'
          ? (input.outcome ?? null)
          : input.kind === 'false_alarm'
            ? 'false_alarm'
            : null;
      await tx.execute(sql`
        INSERT INTO safety_escalation_updates
          (escalation_id, admin_id, kind, contact_method, authority_name, contacted_at,
           authority_reference, outcome, note)
        VALUES (${id}::uuid, ${actor.adminId}::uuid, ${input.kind}, ${input.contact_method ?? null},
                ${input.authority_name ?? null}, ${input.contacted_at ?? null}::timestamptz,
                ${input.authority_reference ?? null},
                ${input.kind === 'resolved' ? (input.outcome ?? null) : null}, ${input.note ?? null})`);
      if (status !== null) {
        await tx.execute(sql`
          UPDATE safety_escalations
             SET status = ${status},
                 resolved_at = CASE WHEN ${status} IN ${CLOSED} THEN now() ELSE resolved_at END,
                 outcome = coalesce(${outcome}, outcome)
           WHERE id = ${id}::uuid`);
      }
      const after = await written(tx, actor, id);
      await audit({
        action: status === null ? 'escalation.note.add' : 'escalation.status.update',
        targetType: 'safety_escalation',
        targetId: id,
        before: { status: row.status, outcome: row.outcome },
        after: { status: after.row.status, outcome: after.row.outcome, kind: input.kind },
        plain: PLAIN,
      });
      return after;
    }),

  assign: (actor, id, adminId) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const row = await loadRow(tx, actor, id, true);
      refuseClosed(row);
      // Only an active admin who holds the desk's permission through a live role, and whose scope
      // of it covers this escalation (coordinator, 16 Dec 2026, as support tickets do): an admin
      // who could not open the escalation is never assigned it.
      const [assignee] = (await tx.execute(sql`
        SELECT EXISTS (
                 SELECT 1 FROM admin_users a
                   JOIN admin_user_roles ur ON ur.admin_id = a.id AND ur.revoked_at IS NULL
                                           AND (ur.expires_at IS NULL OR ur.expires_at > now())
                   JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
                   JOIN admin_role_permissions rp ON rp.role_id = r.id
                                                 AND rp.permission_key = ${ESCALATION_PERMISSION}
                  WHERE a.id = ${adminId}::uuid AND a.status = 'active') AS holder,
               ${escalationCoveredBy(sql`${adminId}::uuid`, {
                 country: sql`u.country::text`,
                 cityId: sql`p.city_id`,
               })} AS covers
          FROM safety_escalations e
          JOIN users u ON u.id = e.user_id
          LEFT JOIN profiles p ON p.user_id = e.user_id
         WHERE e.id = ${id}::uuid`)) as unknown as { holder: boolean; covers: boolean }[];
      if (!assignee?.holder) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'admin_id',
              code: 'not_allowed',
              message: 'Not an active admin holding safety.escalations',
            },
          ],
        });
      }
      if (!assignee.covers) {
        throw new ProblemError('validation', {
          errors: [
            {
              path: 'admin_id',
              code: 'not_allowed',
              message: 'Out of scope: the admin cannot open this escalation',
            },
          ],
        });
      }
      await tx.execute(sql`
        UPDATE safety_escalations SET assigned_admin_id = ${adminId}::uuid WHERE id = ${id}::uuid`);
      const after = await written(tx, actor, id);
      await audit({
        action: 'escalation.assign',
        targetType: 'safety_escalation',
        targetId: id,
        before: { assigned_admin_id: row.assigned_admin_id },
        after: { assigned_admin_id: adminId },
        plain: PLAIN,
      });
      return after;
    }),

  raised: (id) =>
    database.db.transaction(async (tx) => {
      const found = await readEscalationRow(tx, id);
      if (!found) return null;
      const row = found.row;
      // A system notice, not an admin's write (MOD-01 rule 37 audits an admin's own change): the
      // member's help raised it, so there is no admin actor to audit, as for the worker's notice.
      // As `checkin.escalate` writes its notice (same type and dedupe key), so one escalation
      // gives each desk member one notice whichever path raised it. Title: the kind and SE-n.
      await tx.execute(sql`
        INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
        SELECT DISTINCT u.id, ${ESCALATION_NOTICE_TYPE}, 1,
               ${`${NOTICE_LABELS[row.kind] ?? 'Escalation'} ${row.public_ref}`},
               ${ADMIN_NOTICE_LINKS.escalation(row.id)}, ${`${ESCALATION_NOTICE_TYPE}:${row.id}`}
          FROM admin_users u
          JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                                  AND (ur.expires_at IS NULL OR ur.expires_at > now())
          JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
          JOIN admin_role_permissions rp ON rp.role_id = r.id
                                        AND rp.permission_key = ${ESCALATION_PERMISSION}
         WHERE u.status = 'active'
        ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`);
      return {
        row: row as AdminEscalation,
        country: found.country,
        city: found.cityId,
        assignedAdminId: row.assigned_admin_id,
      };
    }),

  reveal: (actor, id, input) =>
    withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const row = await loadRow(tx, actor, id, true);
      // P-1042 (TRX-818; P-1040 R8): a number needs `users.pii.read` covering the member too (the
      // route's guard ran that permission with its step-up); outside it, 404 as any scope miss.
      if (
        input.kind !== 'coarse_area' &&
        !scopeAllows(
          actor.piiScopes ?? [],
          { country: row.country, city: row.city_id === null ? null : String(row.city_id) },
          actor.adminId,
        )
      ) {
        throw new ProblemError('not_found');
      }
      refuseClosed(row);
      let phone: string | null = null;
      let coarseArea: { latitude: number; longitude: number } | null = null;
      let update: 'reveal_phone' | 'reveal_contact' | 'reveal_location';
      let action: string;
      let field: string;
      if (input.kind === 'member_phone') {
        const [p] = (await tx.execute(sql`
          SELECT e164::text AS e164 FROM phone_numbers
           WHERE user_id = ${row.user_id}::uuid AND verified_at IS NOT NULL AND released_at IS NULL
           ORDER BY verified_at DESC LIMIT 1`)) as unknown as { e164: string }[];
        phone = p?.e164 ?? null;
        [update, action, field] = [
          'reveal_phone',
          'escalation.member_phone.reveal',
          'member_phone',
        ];
      } else if (input.kind === 'contact_phone') {
        // One of the member's own live contacts, else 404 (another member's is never reached).
        const [t] = (await tx.execute(sql`
          SELECT phone::text AS phone FROM trusted_contacts
           WHERE id = ${input.trusted_contact_id ?? null}::uuid AND user_id = ${row.user_id}::uuid
             AND removed_at IS NULL`)) as unknown as { phone: string }[];
        if (!t) throw new ProblemError('not_found');
        phone = t.phone;
        [update, action, field] = ['reveal_contact', 'escalation.contact.reveal', 'contact_phone'];
      } else {
        // The last coarse area of the escalation's check-in, else of the member's check-in for its
        // meet-up; two decimals (about 1 km), never a precise point (rule 20).
        const [a] = (await tx.execute(sql`
          SELECT round(ST_Y(c.last_coarse_location::geometry)::numeric, 2)::float8 AS latitude,
                 round(ST_X(c.last_coarse_location::geometry)::numeric, 2)::float8 AS longitude
            FROM safety_checkins c
           WHERE c.last_coarse_location IS NOT NULL
             AND (c.id = ${row.checkin_id}::uuid
                  OR (${row.checkin_id}::uuid IS NULL AND c.meetup_id = ${row.meetup_id}::uuid
                      AND c.user_id = ${row.user_id}::uuid))
           LIMIT 1`)) as unknown as { latitude: number; longitude: number }[];
        coarseArea = a ? { latitude: Number(a.latitude), longitude: Number(a.longitude) } : null;
        [update, action, field] = ['reveal_location', 'escalation.location.reveal', 'coarse_area'];
      }
      await tx.execute(sql`
        INSERT INTO safety_escalation_updates (escalation_id, admin_id, kind)
        VALUES (${id}::uuid, ${actor.adminId}::uuid, ${update})`);
      // The field's name only, never its value (DEC-054); the reason is the context's.
      await audit({
        action,
        targetType: 'safety_escalation',
        targetId: id,
        revealed: [field],
      });
      return { kind: input.kind, phone, coarse_area: coarseArea };
    }),
});

/**
 * A04's count of the safety desk (P-0893): escalations not resolved or a false alarm, in scope, as
 * the desk lists them. Escalations carry no due time, so there is no overdue count.
 */
export const escalationQueueCounts = async (
  database: Database,
  actor: Pick<EscalationActor, 'adminId' | 'scopes'>,
): Promise<{ open: number; overdue: null }> => {
  const [row] = await database.db.execute<{ open: number }>(sql`
    SELECT count(*)::int AS open
      FROM safety_escalations e
      JOIN users u ON u.id = e.user_id
      LEFT JOIN profiles p ON p.user_id = e.user_id
     WHERE e.status NOT IN ${CLOSED}
       AND ${escalationScopeCondition(actor.scopes, actor.adminId, scopeColumns)}`);
  return { open: row?.open ?? 0, overdue: null };
};
