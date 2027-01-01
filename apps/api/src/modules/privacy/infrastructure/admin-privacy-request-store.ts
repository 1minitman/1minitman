import { enqueueNotification, type Database, type Tx } from '@1minitman/db';
import { maskEmail } from '@1minitman/contracts';
import { formatMediumDate } from '@1minitman/i18n';
import { sql, type SQL } from 'drizzle-orm';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';
import { denyAfterCommit } from '../../../platform/auth/deny-after-commit';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';
import { REVEAL_SECONDS_KEY, revealSeconds } from '../../member-administration';
import type {
  AdminPrivacyRequest,
  AdminPrivacyRequestStore,
  AdminPrivacyRequestWrite,
} from '../application/ports';
import { endSessions, type EraseNowSessions } from './erase-now-executor';

// A36 privacy request register on PostgreSQL as the admin API login (MOD-16-API-05b, P-0703;
// TRX-481; plan §4.1, rules 21, 22 and 28–30; [ADM A36]; GAP-MOD16-39; coordinator rulings of
// 20 Dec 2026). Reads write no audit row; each write is one audited transaction on the request row
// it holds locked. The requester's address is always masked (coordinator, 20 Dec 2026, replacing
// ruling a); a full address is an audited reveal (GAP-MOD16-55). `erase_sensitive` requests are closed by `sensitive.erase`, never here (ruling c).
// Rectification is recorded only; the edit is MOD-05's (ruling d).

type Row = Record<string, unknown>;

export const REQUEST_CREATE_ACTION = 'privacy.request.create';
export const REQUEST_UPDATE_ACTION = 'privacy.request.update';
export const REQUEST_COMPLETE_ACTION = 'privacy.request.complete';
export const REQUEST_REJECT_ACTION = 'privacy.request.reject';
/** P-0758 (GAP-MOD16-45): the requester withdrew the request. */
export const REQUEST_WITHDRAW_ACTION = 'privacy.request.withdraw';
/** P-0713 (GAP-MOD16-55): the audited reveal of a requester's address, and its refusal. */
export const REQUEST_REVEAL_ACTION = 'privacy.request.reveal';
export const REQUEST_REVEAL_DENIED_ACTION = 'privacy.request.reveal.denied';
const TARGET = 'privacy_requests';
/**
 * The grace of rule 30: `deletion.grace_days` (P-1000; never read before), which its bounds pin to
 * 14, as `ck_deletion_schedule` [SQL] fixes it for this source; 14 when the key is unset.
 */
const GRACE = sql`make_interval(days => COALESCE((
     SELECT (rc.value)::int FROM remote_config rc
      WHERE rc.key = 'deletion.grace_days' AND jsonb_typeof(rc.value) = 'number'
        AND (rc.value)::numeric = trunc((rc.value)::numeric)), 14))`;

/** The audited fields that are plain (no personal data): states, kinds, ids and dates. */
const PLAIN = [
  'status',
  'kind',
  'source',
  'identity_verified_at',
  'completed_at',
  'deletion_id',
  'deletion_scheduled',
  'exports_released',
  'exports_dropped',
  'evidence_media_ids',
] as const;

const requests = pgTable('privacy_requests', {
  id: uuid('id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

/** A36 privacy requests: newest first, the id breaking ties. */
export const adminPrivacyRequestList = defineKeysetList({
  list: 'admin.privacy.requests',
  sorts: {
    'created_at:desc': { column: requests.createdAt, kind: 'timestamp', direction: 'desc' },
  },
  id: requests.id,
});

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null ? null : iso(value));
const rows = async (tx: Pick<Tx, 'execute'>, query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];

const COLUMNS = sql`privacy_requests.id::text AS id, privacy_requests.public_ref,
  privacy_requests.kind::text AS kind, privacy_requests.field, privacy_requests.status,
  privacy_requests.source, privacy_requests.user_id::text AS user_id,
  privacy_requests.contact_email::text AS contact_email,
  privacy_requests.contact_submission_id::text AS contact_submission_id,
  privacy_requests.identity_verified_at, privacy_requests.due_at, privacy_requests.created_at,
  privacy_requests.completed_at, privacy_requests.handled_by::text AS handled_by,
  privacy_requests.notes, privacy_requests.rejection_reason,
  cardinality(privacy_requests.evidence_media_ids) AS evidence_count,
  privacy_requests.deletion_id::text AS deletion_id`;

const toRequest = (row: Row): AdminPrivacyRequest => {
  const email = (row.contact_email as string | null) ?? null;
  return {
    id: row.id as string,
    public_ref: row.public_ref as string,
    kind: row.kind as AdminPrivacyRequest['kind'],
    field: (row.field as string | null) ?? null,
    status: row.status as AdminPrivacyRequest['status'],
    source: row.source as AdminPrivacyRequest['source'],
    user_id: (row.user_id as string | null) ?? null,
    // Always masked (coordinator, 20 Dec 2026, replacing ruling a): a full address is a reveal,
    // which is audited (1MM-DB-06 §9; GAP-MOD16-55).
    contact_email: email === null ? null : maskEmail(email),
    contact_email_masked: email !== null,
    contact_submission_id: (row.contact_submission_id as string | null) ?? null,
    identity_verified_at: isoOrNull(row.identity_verified_at),
    due_at: iso(row.due_at),
    created_at: iso(row.created_at),
    completed_at: isoOrNull(row.completed_at),
    handled_by: (row.handled_by as string | null) ?? null,
    notes: (row.notes as string | null) ?? null,
    rejection_reason: (row.rejection_reason as string | null) ?? null,
    evidence_count: Number(row.evidence_count ?? 0),
    deletion_id: (row.deletion_id as string | null) ?? null,
  };
};

/** Ends a write transaction with a refusal; nothing is written or audited. */
class Stop extends Error {
  constructor(readonly refusal: Extract<AdminPrivacyRequestWrite, { ok: false }>) {
    super(refusal.code);
  }
}
const stop = (
  code: 'not_found' | 'illegal_state' | 'validation',
  detail?: string,
  path?: string,
): never => {
  throw new Stop({ ok: false, code, ...(detail ? { detail } : {}), ...(path ? { path } : {}) });
};

/**
 * P-0759: the request's evidence list as asked, checked before 0222's trigger would refuse it.
 * Each id once; an id already listed may stay (its file may since be purged); an id being added
 * must be a processed file of this request.
 */
const checkEvidenceList = async (tx: Tx, requestId: string, listed: string[], asked: string[]) => {
  if (new Set(asked).size !== asked.length) {
    stop('validation', 'A file is listed twice', 'evidence_media_ids');
  }
  const added = asked.filter((id) => !listed.includes(id));
  if (added.length === 0) return;
  const found = await rows(
    tx,
    sql`SELECT id::text AS id FROM privacy_evidence
         WHERE request_id = ${requestId}::uuid AND status = 'active'
           AND id = ANY (${`{${added.join(',')}}`}::uuid[])`,
  );
  if (found.length !== added.length) {
    stop('validation', 'Only this request’s processed files can be listed', 'evidence_media_ids');
  }
};

/** The request row, locked. */
const lockRequest = async (tx: Tx, id: string) => {
  const [row] = await rows(
    tx,
    sql`SELECT ${COLUMNS} FROM privacy_requests WHERE privacy_requests.id = ${id}::uuid
          FOR UPDATE OF privacy_requests`,
  );
  return row;
};

const OPEN = new Set(['open', 'in_progress']);

/** The request's evidence list as stored (ids only). */
const evidenceIdsOf = async (tx: Tx, id: string): Promise<string[]> => {
  const [row] = await rows(
    tx,
    sql`SELECT evidence_media_ids::text[] AS ids FROM privacy_requests WHERE id = ${id}::uuid`,
  );
  return (row?.ids as string[] | undefined) ?? [];
};

/**
 * Rule 30 (ruling b): the member's deletion, scheduled in this transaction, or the one already
 * scheduled, which the request is linked to. As the member path does it (rules 14 and 15): the
 * account becomes `deletion_pending` with a 14-day grace, the profile is hidden unless hidden for
 * another reason, every session is ended and deny-listed, and N20 is queued with the date. Any
 * account but one still in onboarding or already erased: a suspended or banned member asks through
 * a privacy request, so the request is the route (MOD-16-API-04's AS3 note). Holds are checked
 * when `erasure.run` runs, as for every deletion.
 */
const scheduleDeletion = async (
  tx: Tx,
  memberId: string,
  adminId: string,
  sessions: EraseNowSessions,
): Promise<{ id: string; scheduled: boolean; ended?: string[] }> => {
  const [member] = await rows(
    tx,
    sql`SELECT status::text AS status, locale::text AS locale FROM users
         WHERE id = ${memberId}::uuid AND deleted_at IS NULL FOR UPDATE`,
  );
  if (!member) return stop('illegal_state', 'The member is already erased.');
  const [existing] = await rows(
    tx,
    sql`SELECT id::text AS id FROM account_deletions
         WHERE user_id = ${memberId}::uuid AND status = 'scheduled' FOR UPDATE`,
  );
  if (existing) return { id: existing.id as string, scheduled: false };
  const status = member.status as string;
  if (status === 'onboarding' || status === 'deleted' || status === 'deletion_pending') {
    return stop('illegal_state', 'This account cannot be scheduled for deletion.');
  }
  const [made] = await rows(
    tx,
    // GAP-MOD16-62 (P-0797): an account under a live ban keeps its one-way face fingerprint.
    sql`INSERT INTO account_deletions (user_id, reauth_method, status, requested_at, scheduled_for,
                                       source, requested_by_admin, previous_status,
                                       keep_face_fingerprint)
        VALUES (${memberId}::uuid, NULL, 'scheduled', now(), now() + ${GRACE}, 'privacy_request',
                ${adminId}::uuid, ${status}::account_status_t,
                EXISTS (SELECT 1 FROM account_restrictions r
                        WHERE r.user_id = ${memberId}::uuid AND r.kind = 'banned' AND r.lifted_at IS NULL))
        RETURNING id::text AS id, scheduled_for`,
  );
  await tx.execute(sql`
    UPDATE users SET status = 'deletion_pending', deletion_scheduled_for = now() + ${GRACE}
     WHERE id = ${memberId}::uuid`);
  await tx.execute(sql`
    UPDATE profiles SET is_hidden = true, hidden_reason = 'deletion_pending'
     WHERE user_id = ${memberId}::uuid AND NOT is_hidden`);
  const ended = await endSessions(tx, memberId, sessions);
  const scheduledFor = new Date(made!.scheduled_for as string | Date);
  // N20 "Deletion requested", as the member path queues it (rule 15): its one argument is the date,
  // a medium date in the member's locale and zone (1MM-STD-17 §6; P-1083).
  const [zone] = await rows(
    tx,
    sql`SELECT coalesce((SELECT timezone FROM profiles WHERE user_id = ${memberId}::uuid),
                        'Africa/Lagos') AS tz`,
  );
  await enqueueNotification(tx, {
    templateCode: 'N20',
    recipient: { kind: 'member', userId: memberId },
    params: { date: formatMediumDate(scheduledFor, member.locale as string, zone!.tz as string) },
    dedupeKey: `n20:${memberId}:${scheduledFor.getTime()}`,
  });
  return { id: made!.id as string, scheduled: true, ended };
};

export const createAdminPrivacyRequestStore = (
  database: Database,
  deps: { sessions?: EraseNowSessions } = {},
): AdminPrivacyRequestStore => {
  const write = async (
    context: AuditContext,
    fn: (tx: Tx, audit: Parameters<Parameters<typeof withAuditedAdminTx>[2]>[1]) => Promise<string>,
  ): Promise<AdminPrivacyRequestWrite> => {
    try {
      const id = await withAuditedAdminTx(database, context, fn);
      const [row] = await rows(
        database.db,
        sql`SELECT ${COLUMNS} FROM privacy_requests WHERE privacy_requests.id = ${id}::uuid`,
      );
      return { ok: true, value: toRequest(row!) };
    } catch (error) {
      if (error instanceof Stop) return error.refusal;
      throw error;
    }
  };
  const adminOf = (context: AuditContext) => {
    if (context.actorKind !== 'admin') throw new Error('an A36 write needs an admin');
    return context.adminId;
  };

  return {
    async list({ status, kind, source, userId, overdue, limit, cursor }) {
      const page = adminPrivacyRequestList.plan({
        limit,
        sort: 'created_at:desc',
        ...(cursor ? { cursor } : {}),
      });
      const filters: SQL[] = [sql`true`];
      if (status) filters.push(sql`privacy_requests.status = ${status}`);
      if (kind) filters.push(sql`privacy_requests.kind = ${kind}::privacy_request_t`);
      if (source) filters.push(sql`privacy_requests.source = ${source}`);
      if (userId) filters.push(sql`privacy_requests.user_id = ${userId}::uuid`);
      const late = sql`(privacy_requests.status IN ('open', 'in_progress') AND privacy_requests.due_at < now())`;
      if (overdue === true) filters.push(late);
      if (overdue === false) filters.push(sql`NOT ${late}`);
      if (page.where) filters.push(page.where);
      const found = await rows(
        database.db,
        sql`SELECT ${COLUMNS}, ${page.key} AS cursor_key FROM privacy_requests
             WHERE ${sql.join(filters, sql` AND `)}
             ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`,
      );
      return page.toResponse(found as (Row & { cursor_key: string; id: string })[], toRequest);
    },

    async get(_adminId, id) {
      const [row] = await rows(
        database.db,
        sql`SELECT ${COLUMNS} FROM privacy_requests WHERE privacy_requests.id = ${id}::uuid`,
      );
      return row ? toRequest(row) : null;
    },

    create: (context, input) =>
      write(context, async (tx, audit) => {
        if (input.userId) {
          const [member] = await rows(
            tx,
            sql`SELECT 1 AS one FROM users WHERE id = ${input.userId}::uuid AND deleted_at IS NULL`,
          );
          if (!member) stop('validation', 'There is no such member.');
        }
        // Rule 21: the SLA key of the kind, read at creation.
        const [sla] = await rows(
          tx,
          sql`SELECT value::text AS value FROM remote_config
               WHERE key = ${`privacy.sla_days.${input.kind}`}`,
        );
        const days = Number(sla?.value);
        if (!Number.isInteger(days) || days < 1) {
          throw new ProblemError(
            'dependency_unavailable',
            {
              detail: `privacy.sla_days.${input.kind} is not set`,
            },
            { expected: true },
          );
        }
        const [made] = await rows(
          tx,
          sql`INSERT INTO privacy_requests (user_id, contact_email, kind, field, due_at, notes,
                                            source, handled_by)
              VALUES (${input.userId ?? null}::uuid, ${input.contactEmail ?? null}, ${input.kind}::privacy_request_t,
                      ${input.field ?? null}, now() + make_interval(days => ${days}::int),
                      ${input.notes ?? null}, ${input.source}, ${adminOf(context)}::uuid)
              RETURNING id::text AS id`,
        );
        const id = made!.id as string;
        await audit({
          action: REQUEST_CREATE_ACTION,
          targetType: TARGET,
          targetId: id,
          before: null,
          after: { status: 'open', kind: input.kind, source: input.source },
          plain: PLAIN,
        });
        return id;
      }),

    update: (context, id, input) =>
      write(context, async (tx, audit) => {
        const row = await lockRequest(tx, id);
        if (!row) return stop('not_found');
        if (!OPEN.has(row.status as string)) {
          return stop('illegal_state', 'This request is closed.');
        }
        const status = input.status ?? (row.status as string);
        const verify = input.identityVerified === true && row.identity_verified_at === null;
        const listed = await evidenceIdsOf(tx, id);
        const evidence = input.evidenceIds?.map((x) => x.toLowerCase());
        if (evidence) await checkEvidenceList(tx, id, listed, evidence);
        await tx.execute(sql`
          UPDATE privacy_requests
             SET status = ${status}, handled_by = ${adminOf(context)}::uuid,
                 notes = ${input.notes === undefined ? sql`notes` : sql`${input.notes}`},
                 identity_verified_at = ${verify ? sql`now()` : sql`identity_verified_at`},
                 evidence_media_ids = ${
                   evidence ? sql`${`{${evidence.join(',')}}`}::uuid[]` : sql`evidence_media_ids`
                 }
           WHERE id = ${id}::uuid`);
        // GAP-MOD16-39 (export rulings, 16 Dec 2026): identity confirmed releases the request's
        // held exports to `export.build`, in this transaction.
        const released = verify
          ? await rows(
              tx,
              sql`UPDATE data_export_requests SET status = 'requested'
                   WHERE privacy_request_id = ${id}::uuid AND status = 'held'
                  RETURNING id::text AS id`,
            )
          : [];
        await audit({
          action: REQUEST_UPDATE_ACTION,
          targetType: TARGET,
          targetId: id,
          before: {
            status: row.status,
            identity_verified_at: isoOrNull(row.identity_verified_at),
            ...(evidence ? { evidence_media_ids: listed } : {}),
          },
          after: {
            status,
            identity_verified_at: verify ? 'now' : isoOrNull(row.identity_verified_at),
            exports_released: released.map((r) => r.id as string),
            ...(evidence ? { evidence_media_ids: evidence } : {}),
          },
          plain: PLAIN,
        });
        return id;
      }),

    complete: async (context, id, note) => {
      let ended: string[] = [];
      const done = await write(context, async (tx, audit) => {
        ended = [];
        const row = await lockRequest(tx, id);
        if (!row) return stop('not_found');
        if (!OPEN.has(row.status as string))
          return stop('illegal_state', 'This request is closed.');
        if (row.kind === 'erase_sensitive') {
          return stop('illegal_state', 'sensitive.erase completes this request.');
        }
        // Rule 22: a request not made in the app needs the requester's identity first.
        if (row.source !== 'app' && row.identity_verified_at === null) {
          return stop('illegal_state', 'Record the requester’s identity first.');
        }
        let deletion: { id: string; scheduled: boolean } | null = null;
        if (row.kind === 'erase_account' && row.user_id !== null) {
          if (!deps.sessions) throw new ProblemError('dependency_unavailable');
          const scheduled = await scheduleDeletion(
            tx,
            row.user_id as string,
            adminOf(context),
            deps.sessions,
          );
          deletion = scheduled;
          ended = scheduled.ended ?? [];
        }
        await tx.execute(sql`
          UPDATE privacy_requests
             SET status = 'completed', completed_at = now(), notes = ${note},
                 handled_by = ${adminOf(context)}::uuid,
                 deletion_id = ${deletion ? sql`${deletion.id}::uuid` : sql`deletion_id`}
           WHERE id = ${id}::uuid`);
        await audit({
          action: REQUEST_COMPLETE_ACTION,
          targetType: TARGET,
          targetId: id,
          before: { status: row.status },
          after: {
            status: 'completed',
            completed_at: 'now',
            ...(deletion
              ? { deletion_id: deletion.id, deletion_scheduled: deletion.scheduled }
              : {}),
          },
          plain: PLAIN,
        });
        return id;
      });
      // P-1399 (TRX-1174): after the commit, retried; the revoke already refuses the sessions.
      if (done.ok && deps.sessions) {
        await denyAfterCommit(deps.sessions.deny, ended, deps.sessions.logger, 'a privacy request');
      }
      return done;
    },

    async holdsRequests(adminId) {
      const [who] = await rows(
        database.db,
        sql`SELECT EXISTS (SELECT 1 FROM v_admin_effective_permissions
                            WHERE admin_id = ${adminId}::uuid AND permission_key = 'privacy.requests'
                              AND scope_kind = 'global') AS holds`,
      );
      return who?.holds === true;
    },

    // P-0713 (GAP-MOD16-55), as MOD-05's reveal: one row naming the field, never its value, in the
    // transaction that reads it; an unknown request writes the `.denied` row in its own.
    async reveal(context, id) {
      // An unknown request ends the reveal's transaction before any audit row (the audited
      // transaction refuses one that writes none); the denied row is then written in its own.
      class Unknown extends Error {}
      try {
        return await withAuditedAdminTx(database, context, async (tx, audit) => {
          const [row] = await rows(
            tx,
            sql`SELECT contact_email::text AS contact_email FROM privacy_requests
               WHERE id = ${id}::uuid`,
          );
          if (!row) throw new Unknown();
          await audit({
            action: REQUEST_REVEAL_ACTION,
            targetType: TARGET,
            targetId: id,
            revealed: ['contact_email'],
          });
          const [window] = await rows(
            tx,
            sql`SELECT value, min_value AS min, max_value AS max FROM remote_config
               WHERE key = ${REVEAL_SECONDS_KEY}`,
          );
          const seconds = revealSeconds(
            window ? { value: window.value, min: window.min, max: window.max } : null,
          );
          return {
            request_id: id,
            contact_email: (row.contact_email as string | null) ?? null,
            reveal_until: new Date(Date.now() + seconds * 1000).toISOString(),
          };
        });
      } catch (error) {
        if (!(error instanceof Unknown)) throw error;
      }
      await withAuditedAdminTx(database, context, (_tx, audit) =>
        audit({
          action: REQUEST_REVEAL_DENIED_ACTION,
          targetType: TARGET,
          targetId: id,
          before: null,
          after: { requested: ['contact_email'], cause: 'not_found' },
          plain: ['requested', 'cause'],
        }),
      );
      return null;
    },

    reject: (context, id, reason) =>
      write(context, async (tx, audit) => {
        const row = await lockRequest(tx, id);
        if (!row) return stop('not_found');
        if (!OPEN.has(row.status as string))
          return stop('illegal_state', 'This request is closed.');
        if (row.kind === 'erase_sensitive') {
          return stop('illegal_state', 'sensitive.erase completes this request.');
        }
        await tx.execute(sql`
          UPDATE privacy_requests
             SET status = 'rejected', completed_at = now(), rejection_reason = ${reason},
                 handled_by = ${adminOf(context)}::uuid
           WHERE id = ${id}::uuid`);
        await audit({
          action: REQUEST_REJECT_ACTION,
          targetType: TARGET,
          targetId: id,
          before: { status: row.status },
          after: { status: 'rejected', completed_at: 'now' },
          plain: PLAIN,
        });
        return id;
      }),

    // P-0758 (GAP-MOD16-45, TRX-535; coordinator, 21 Dec 2026): the DPO records the requester's
    // withdrawal. Only a live request; its exports not yet built go with it, and one being built
    // refuses until the build ends (its archive would otherwise outlive the request's purpose).
    withdraw: (context, id, reason) =>
      write(context, async (tx, audit) => {
        const row = await lockRequest(tx, id);
        if (!row) return stop('not_found');
        if (!OPEN.has(row.status as string))
          return stop('illegal_state', 'This request is closed.');
        // Rule 10: withdrawing genotype or faith consent in the app opens this request, and the
        // answers are erased within 30 days. The erasure follows the consent, not the request, so
        // it cannot be withdrawn here; granting the consent again is the member's way back.
        if (row.kind === 'erase_sensitive' && row.source === 'app') {
          return stop('illegal_state', 'This erasure follows a consent withdrawal in the app.');
        }
        const exports = await rows(
          tx,
          sql`SELECT id::text AS id, status::text AS status FROM data_export_requests
               WHERE privacy_request_id = ${id}::uuid FOR UPDATE`,
        );
        if (exports.some((e) => e.status === 'building')) {
          return stop(
            'illegal_state',
            'An export of this request is being built; try once it ends.',
          );
        }
        const dropped = exports
          .filter((e) => e.status === 'requested' || e.status === 'held')
          .map((e) => e.id as string);
        if (dropped.length > 0) {
          await tx.execute(sql`
            DELETE FROM data_export_requests WHERE id = ANY(${`{${dropped.join(',')}}`}::uuid[])`);
        }
        await tx.execute(sql`
          UPDATE privacy_requests
             SET status = 'withdrawn', completed_at = now(),
                 notes = concat_ws(E'\n', notes, ${`Withdrawn by the requester: ${reason}`}::text),
                 handled_by = ${adminOf(context)}::uuid
           WHERE id = ${id}::uuid`);
        await audit({
          action: REQUEST_WITHDRAW_ACTION,
          targetType: TARGET,
          targetId: id,
          before: { status: row.status },
          after: { status: 'withdrawn', completed_at: 'now', exports_dropped: dropped },
          plain: PLAIN,
        });
        return id;
      }),
  };
};
