import type { Database, Tx } from '@1minitman/db';
import { pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { LEGAL_HOLD_SCOPES } from '@1minitman/contracts';
import { ProblemError, type ProblemDetails } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import type { AdminLegalHold, AdminLegalHoldReads } from '../application/ports';
import { LEGAL_HOLDS_PERMISSION } from '../domain/deletions';

// A36 legal holds (MOD-16-API-05a, P-0702; TRX-480; MOD-16 plan §4.1, rules 19, 20 and 27;
// [ADM A36]; 1MM-DB-06 §7; coordinator rulings of 20 Dec 2026).
//
// - Placing (`privacy.legal_hold.place`): an approval request under `privacy.legal_holds`. The
//   route chooses the hold's id; `afterRequest` writes the row `pending_approval` in the request's
//   own transaction, so it protects its subject at once (has_legal_hold() counts a pending hold,
//   [SQL] v3.4 B46). Approval makes it `live`; a rejection or cancellation (`onClosed`) makes it
//   `rejected`. One protecting hold per subject (uq_legal_hold_live, rebuilt by 0211).
// - Releasing (`privacy.legal_hold.release`): an approval request on a `live` hold, or on a
//   `pending_approval` hold whose placement request expired undecided (an abandoned request must
//   not keep a member's data forever; it is never dropped silently). Approval makes it `released`,
//   `released_by` the requester, the note as `release_note`. The hold protects until then.
// - Changing the review date (`privacy.legal_hold.review_update`, P-1322; TRX-1096; GAP-MOD16-52):
//   the same approval path as placing, on a `live` hold, the new `review_at` in the future at the
//   request and again when it runs. `approval_id` stays the placing approval (coordinator, 30 Dec
//   2026); the change's own approval is in its audit rows. `holds.review` reads `review_at` live
//   and its notice key carries the date, so the new date is reminded of again.
// - An expired placement request runs no hook: the hold stays `pending_approval` and protecting
//   (fail-safe); the list marks it `approval_expired`.

export const LEGAL_HOLD_PLACE_ACTION = 'privacy.legal_hold.place';
export const LEGAL_HOLD_RELEASE_ACTION = 'privacy.legal_hold.release';
export const LEGAL_HOLD_REVIEW_UPDATE_ACTION = 'privacy.legal_hold.review_update';
export const LEGAL_HOLD_TARGET = 'legal_holds';

type Row = Record<string, unknown>;
type ApprovalCheckRefusal = NonNullable<
  Awaited<ReturnType<NonNullable<ApprovalExecutor['check']>>>
>;

const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null ? null : iso(value));

/** An approval still open for a decision (as the trusted-device flow reads it). */
const approvalOpen = (approvalId: SQL) => sql`EXISTS (
  SELECT 1 FROM admin_approvals a
   WHERE a.id = ${approvalId} AND a.status = 'pending' AND a.expires_at > now())`;

/** A placement request that expired undecided: `expired`, or still `pending` past its time. */
const approvalExpired = (approvalId: SQL) => sql`EXISTS (
  SELECT 1 FROM admin_approvals a
   WHERE a.id = ${approvalId}
     AND (a.status = 'expired' OR (a.status = 'pending' AND a.expires_at <= now())))`;

// ---- the subject -------------------------------------------------------------------------------

/**
 * Whether the subject exists: a member (not erased), a report, a conversation, a submission, a job
 * application (P-1058), a security incident (P-1325).
 */
const subjectExists = async (tx: Tx, kind: string, id: string) => {
  const table: Record<string, SQL> = {
    user: sql`SELECT 1 FROM users WHERE id = ${id}::uuid AND deleted_at IS NULL`,
    report: sql`SELECT 1 FROM reports WHERE id = ${id}::uuid`,
    conversation: sql`SELECT 1 FROM conversations WHERE id = ${id}::uuid`,
    contact_submission: sql`SELECT 1 FROM contact_submissions WHERE id = ${id}::uuid`,
    job_application: sql`SELECT 1 FROM job_applications WHERE id = ${id}::uuid`,
    // P-1325 (TRX-1099): an incident on MOD-17's register.
    security_incident: sql`SELECT 1 FROM security_incidents WHERE id = ${id}::uuid`,
  };
  const query = table[kind];
  if (!query) return false;
  return ((await tx.execute(query)) as unknown as unknown[]).length > 0;
};

/** A hold already protecting the subject (pending or live), other than `except`. */
const protecting = async (tx: Tx, kind: string, id: string, except: string | null) =>
  (
    (await tx.execute(sql`
      SELECT 1 FROM legal_holds
       WHERE scope_kind = ${kind} AND scope_id = ${id}::uuid
         AND status IN ('pending_approval', 'live')
         AND (${except}::uuid IS NULL OR id <> ${except}::uuid)
       LIMIT 1`)) as unknown as unknown[]
  ).length > 0;

interface LockedHold {
  status: string;
  approval_id: string | null;
  approval_expired: boolean;
  approval_open: boolean;
}

const lockHold = async (tx: Tx, id: string): Promise<LockedHold | undefined> => {
  const rows = (await tx.execute(sql`
    SELECT h.status, h.approval_id::text AS approval_id,
           ${approvalExpired(sql`h.approval_id`)} AS approval_expired,
           ${approvalOpen(sql`h.approval_id`)} AS approval_open
      FROM legal_holds h WHERE h.id = ${id}::uuid
     FOR UPDATE OF h`)) as unknown as LockedHold[];
  return rows[0];
};

// ---- placing -----------------------------------------------------------------------------------

const placeChange = z
  .object({
    scope_kind: z.enum(LEGAL_HOLD_SCOPES),
    scope_id: z.uuid(),
    reason: z.string().min(5).max(2000),
    reference: z.string().min(1).max(200).nullable(),
    review_at: z.iso.datetime({ offset: true }),
  })
  .strict();
export type LegalHoldPlaceChange = z.infer<typeof placeChange>;

const placeRefusal = async (
  tx: Tx,
  holdId: string | null,
  change: LegalHoldPlaceChange,
): Promise<ApprovalCheckRefusal | null> => {
  if (!(await subjectExists(tx, change.scope_kind, change.scope_id))) {
    return { code: 'illegal_state', details: { detail: 'There is no such subject to hold.' } };
  }
  if (await protecting(tx, change.scope_kind, change.scope_id, holdId)) {
    return { code: 'illegal_state', details: { detail: 'A hold already protects this subject.' } };
  }
  return null;
};

export const createLegalHoldPlaceExecutor = (): ApprovalExecutor<LegalHoldPlaceChange> => ({
  action: LEGAL_HOLD_PLACE_ACTION,
  permissionKey: LEGAL_HOLDS_PERMISSION,
  targetType: LEGAL_HOLD_TARGET,
  parse: (value) => placeChange.safeParse(value).data ?? null,

  // The hold's id is chosen by the request and written pending with it; while it waits only its
  // decision may change it. Any other state (decided) is not found.
  async current(tx, targetId) {
    if (!targetId) return null;
    const hold = await lockHold(tx, targetId);
    if (!hold) return {};
    return hold.status === 'pending_approval' ? {} : null;
  },

  check: (tx, targetId, change) => placeRefusal(tx, targetId, change),

  async afterRequest(tx, { approvalId, targetId, change, requestedBy }) {
    if (!targetId) throw new Error('a legal hold request needs its id');
    await tx.execute(sql`
      INSERT INTO legal_holds (id, scope_kind, scope_id, reason, reference, requested_by,
                               approval_id, review_at, status)
      VALUES (${targetId}::uuid, ${change.scope_kind}, ${change.scope_id}::uuid, ${change.reason},
              ${change.reference}, ${requestedBy}::uuid, ${approvalId}::uuid,
              ${change.review_at}::timestamptz, 'pending_approval')`);
  },

  async execute(tx, { approvalId, targetId, change }) {
    if (!targetId) throw new Error('a legal hold approval needs its id');
    const refused = await placeRefusal(tx, targetId, change);
    if (refused) {
      throw new ProblemError(refused.code, refused.details as ProblemDetails | undefined);
    }
    const placed = (await tx.execute(sql`
      UPDATE legal_holds SET status = 'live', approval_id = ${approvalId}::uuid
       WHERE id = ${targetId}::uuid AND status = 'pending_approval'
       RETURNING public_ref`)) as unknown as { public_ref: string }[];
    if (placed.length === 0) throw new Error(`legal hold ${targetId} is no longer pending`);
    return {
      before: { status: 'pending_approval' },
      after: {
        status: 'live',
        public_ref: placed[0]!.public_ref,
        scope_kind: change.scope_kind,
        scope_id: change.scope_id,
      },
      plain: ['status', 'public_ref', 'scope_kind', 'scope_id'],
    };
  },

  async onClosed(tx, { targetId }) {
    if (!targetId) return;
    await tx.execute(sql`
      UPDATE legal_holds SET status = 'rejected'
       WHERE id = ${targetId}::uuid AND status = 'pending_approval'`);
  },
});

// ---- releasing ---------------------------------------------------------------------------------

const releaseChange = z
  .object({ status: z.literal('released'), release_note: z.string().min(5).max(2000) })
  .strict();
export type LegalHoldReleaseChange = z.infer<typeof releaseChange>;

/** A live hold, or a pending one whose placement expired undecided; else a refusal. */
const releaseRefusal = (hold: LockedHold): ApprovalCheckRefusal | null => {
  if (hold.status === 'live') return null;
  if (hold.status === 'pending_approval' && hold.approval_expired && !hold.approval_open) {
    return null;
  }
  return {
    code: 'illegal_state',
    details: {
      detail:
        hold.status === 'pending_approval'
          ? 'The placement still waits for a decision: reject or cancel it instead.'
          : 'This hold no longer protects anything.',
    },
  };
};

export const createLegalHoldReleaseExecutor = (): ApprovalExecutor<LegalHoldReleaseChange> => ({
  action: LEGAL_HOLD_RELEASE_ACTION,
  permissionKey: LEGAL_HOLDS_PERMISSION,
  targetType: LEGAL_HOLD_TARGET,
  parse: (value) => releaseChange.safeParse(value).data ?? null,

  async current(tx, targetId) {
    if (!targetId) return null;
    const hold = await lockHold(tx, targetId);
    return hold ? { status: hold.status } : null;
  },

  async check(tx, targetId) {
    if (!targetId) return null;
    const hold = await lockHold(tx, targetId);
    return hold ? releaseRefusal(hold) : null;
  },

  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    if (!targetId) throw new Error('a legal hold release needs its id');
    const hold = await lockHold(tx, targetId);
    if (!hold) throw new Error(`legal hold ${targetId} is gone`);
    const refused = releaseRefusal(hold);
    if (refused) {
      throw new ProblemError(refused.code, refused.details as ProblemDetails | undefined);
    }
    const [released] = (await tx.execute(sql`
      UPDATE legal_holds
         SET status = 'released', released_at = now(), released_by = ${requestedBy}::uuid,
             release_note = ${change.release_note}, approval_id = ${approvalId}::uuid
       WHERE id = ${targetId}::uuid
       RETURNING public_ref, scope_kind, scope_id::text AS scope_id`)) as unknown as {
      public_ref: string;
      scope_kind: string;
      scope_id: string;
    }[];
    return {
      before: { status: hold.status },
      after: {
        status: 'released',
        public_ref: released!.public_ref,
        scope_kind: released!.scope_kind,
        scope_id: released!.scope_id,
      },
      plain: ['status', 'public_ref', 'scope_kind', 'scope_id'],
    };
  },
});

// ---- changing the review date -----------------------------------------------------------------

const reviewUpdateChange = z.object({ review_at: z.iso.datetime({ offset: true }) }).strict();
export type LegalHoldReviewUpdateChange = z.infer<typeof reviewUpdateChange>;

/** A live hold and a review date still in the future; else a refusal. */
const reviewUpdateRefusal = (
  hold: LockedHold,
  change: LegalHoldReviewUpdateChange,
): ApprovalCheckRefusal | null => {
  if (hold.status !== 'live') {
    return {
      code: 'illegal_state',
      details: {
        detail:
          hold.status === 'pending_approval'
            ? 'The placement still waits for a decision: its review date is set with it.'
            : 'This hold no longer protects anything.',
      },
    };
  }
  if (Date.parse(change.review_at) <= Date.now()) {
    return {
      code: 'validation',
      details: {
        errors: [{ path: 'review_at', code: 'out_of_range', message: 'Must be in the future' }],
      },
    };
  }
  return null;
};

export const createLegalHoldReviewUpdateExecutor =
  (): ApprovalExecutor<LegalHoldReviewUpdateChange> => ({
    action: LEGAL_HOLD_REVIEW_UPDATE_ACTION,
    permissionKey: LEGAL_HOLDS_PERMISSION,
    targetType: LEGAL_HOLD_TARGET,
    parse: (value) => reviewUpdateChange.safeParse(value).data ?? null,

    async current(tx, targetId) {
      if (!targetId) return null;
      const rows = (await tx.execute(sql`
        SELECT review_at FROM legal_holds WHERE id = ${targetId}::uuid FOR UPDATE`)) as unknown as {
        review_at: string | Date;
      }[];
      return rows[0] ? { review_at: iso(rows[0].review_at) } : null;
    },

    async check(tx, targetId, change) {
      if (!targetId) return null;
      const hold = await lockHold(tx, targetId);
      return hold ? reviewUpdateRefusal(hold, change) : null;
    },

    async execute(tx, { targetId, change }) {
      if (!targetId) throw new Error('a legal hold review update needs its id');
      const hold = await lockHold(tx, targetId);
      if (!hold) throw new Error(`legal hold ${targetId} is gone`);
      const refused = reviewUpdateRefusal(hold, change);
      if (refused) {
        throw new ProblemError(refused.code, refused.details as ProblemDetails | undefined);
      }
      const [before] = (await tx.execute(sql`
        SELECT review_at FROM legal_holds WHERE id = ${targetId}::uuid`)) as unknown as {
        review_at: string | Date;
      }[];
      const [updated] = (await tx.execute(sql`
        UPDATE legal_holds SET review_at = ${change.review_at}::timestamptz
         WHERE id = ${targetId}::uuid
         RETURNING public_ref, review_at`)) as unknown as {
        public_ref: string;
        review_at: string | Date;
      }[];
      return {
        before: { review_at: iso(before!.review_at) },
        after: { review_at: iso(updated!.review_at), public_ref: updated!.public_ref },
        plain: ['review_at', 'public_ref'],
      };
    },
  });

/** Registers the three executors with the MOD-01 engine; called once at start-up. */
export const registerLegalHoldExecutors = (registry: ApprovalRegistry): void => {
  registry.register(createLegalHoldPlaceExecutor());
  registry.register(createLegalHoldReleaseExecutor());
  registry.register(createLegalHoldReviewUpdateExecutor());
};

// ---- the reads ---------------------------------------------------------------------------------

/** The two columns the list's keyset needs (no drizzle model of the table exists). */
const holds = pgTable('legal_holds', {
  id: uuid('id').notNull(),
  placedAt: timestamp('placed_at', { withTimezone: true }).notNull(),
});

/** A36 legal holds: newest first, the id breaking ties. */
export const adminLegalHoldList = defineKeysetList({
  list: 'admin.privacy.legal_holds',
  sorts: {
    'placed_at:desc': { column: holds.placedAt, kind: 'timestamp', direction: 'desc' },
  },
  id: holds.id,
});

const COLUMNS = sql`legal_holds.id::text AS id, legal_holds.public_ref, legal_holds.scope_kind,
  legal_holds.scope_id::text AS scope_id, legal_holds.status,
  (legal_holds.status = 'pending_approval' AND ${approvalExpired(sql`legal_holds.approval_id`)}) AS approval_expired,
  legal_holds.reason, legal_holds.reference, legal_holds.requested_by::text AS requested_by,
  legal_holds.approval_id::text AS approval_id, legal_holds.placed_at, legal_holds.review_at,
  legal_holds.released_at, legal_holds.released_by::text AS released_by, legal_holds.release_note`;

const toHold = (row: Row): AdminLegalHold => ({
  id: row.id as string,
  public_ref: row.public_ref as string,
  scope_kind: row.scope_kind as AdminLegalHold['scope_kind'],
  scope_id: row.scope_id as string,
  status: row.status as AdminLegalHold['status'],
  approval_expired: row.approval_expired === true,
  reason: row.reason as string,
  reference: (row.reference as string | null) ?? null,
  requested_by: row.requested_by as string,
  approval_id: (row.approval_id as string | null) ?? null,
  placed_at: iso(row.placed_at),
  review_at: iso(row.review_at),
  released_at: isoOrNull(row.released_at),
  released_by: (row.released_by as string | null) ?? null,
  release_note: (row.release_note as string | null) ?? null,
});

export const createAdminLegalHoldReads = (database: Database): AdminLegalHoldReads => ({
  async list({ status, scopeKind, scopeId, reviewDue, limit, cursor }) {
    const page = adminLegalHoldList.plan({
      limit,
      sort: 'placed_at:desc',
      ...(cursor ? { cursor } : {}),
    });
    const found = (await database.db.execute(sql`
      SELECT ${COLUMNS}, ${page.key} AS cursor_key
        FROM legal_holds
       WHERE true
         ${status ? sql`AND legal_holds.status = ${status}` : sql``}
         ${scopeKind ? sql`AND legal_holds.scope_kind = ${scopeKind}` : sql``}
         ${scopeId ? sql`AND legal_holds.scope_id = ${scopeId}::uuid` : sql``}
         ${
           reviewDue === true
             ? sql`AND legal_holds.status IN ('pending_approval', 'live') AND legal_holds.review_at <= now()`
             : reviewDue === false
               ? sql`AND NOT (legal_holds.status IN ('pending_approval', 'live') AND legal_holds.review_at <= now())`
               : sql``
         }
         ${page.where ? sql`AND ${page.where}` : sql``}
       ORDER BY ${sql.join(page.orderBy, sql`, `)} LIMIT ${page.fetch}`)) as unknown as (Row & {
      cursor_key: string;
      id: string;
    })[];
    return page.toResponse(found, toHold);
  },

  async get(id) {
    const [row] = (await database.db.execute(sql`
      SELECT ${COLUMNS} FROM legal_holds WHERE legal_holds.id = ${id}::uuid`)) as unknown as Row[];
    return row ? toHold(row) : null;
  },
});
