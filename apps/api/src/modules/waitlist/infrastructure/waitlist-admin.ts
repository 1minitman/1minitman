import {
  AdminWaitlistFiltersSchema,
  WAITLIST_NOTIFY_LAUNCH_JOB,
  type AdminWaitlistFilters,
} from '@1minitman/contracts';
import { waitlistEntriesWhere, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ProblemError } from '../../../platform/errors';
import {
  withAuditedAdminTx,
  type ApprovalExecutor,
  type ApprovalRegistry,
  type AuditContext,
} from '../../admin-access';

// The waitlist in the admin console (MOD-15-API-08b, P-0645; TRX-428; MOD-15 plan §4.2, rule 19;
// [ADM A29]; api-coordinator 16 Dec 2026), on the admin API's login, which holds the CMS tables.
// Lists and counts never carry an address. A beta invite stores its code only as a hash and sends
// nothing until W09 is seeded (GAP-MOD15-15); without `waitlist.invite_valid_days` (GAP-MOD15-11,
// TRX-101) it is refused with 503. The export and the launch message go through MOD-01's approval
// engine: the export's approval queues the file; the launch message's approval files one
// `waitlist.notify_launch` run, which the worker carries out only for that approved city.

export const INVITE_DAYS_KEY = 'waitlist.invite_valid_days';
export const WAITLIST_EXPORT_ACTION = 'waitlist.export';
export const WAITLIST_LAUNCH_ACTION = 'waitlist.launch_notify';
/** The export's page and kind in `admin_exports` (the download's audit is `waitlist.export.download`). */
export const WAITLIST_EXPORT_MODULE = 'A29';
export const WAITLIST_EXPORT_KIND = 'waitlist';

type Row = Record<string, unknown>;
const rows = async (tx: Pick<Tx, 'execute'>, query: SQL) =>
  (await tx.execute(query)) as unknown as Row[];
const iso = (value: unknown) => (value === null ? null : new Date(value as string).toISOString());

/** A cursor over entry ids (uuid v7, so newest first by id), as the other lists encode theirs. */
export class BadWaitlistCursorError extends Error {
  constructor() {
    super('The cursor does not belong to this list');
    this.name = 'BadWaitlistCursorError';
  }
}
const encodeCursor = (id: string) =>
  Buffer.from(JSON.stringify({ k: 'waitlist', id }), 'utf8').toString('base64url');
const decodeCursor = (cursor: string): string => {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      k?: unknown;
      id?: unknown;
    };
    if (
      parsed.k === 'waitlist' &&
      typeof parsed.id === 'string' &&
      z.uuid().safeParse(parsed.id).success
    ) {
      return parsed.id;
    }
  } catch {
    // falls through
  }
  throw new BadWaitlistCursorError();
};

/** The filters as SQL over `waitlist_entries e` (shared with the worker's export). */
export const waitlistWhere = (filters: AdminWaitlistFilters): SQL => waitlistEntriesWhere(filters);

const ENTRY_COLUMNS = sql`
  e.id::text AS id, e.channel, e.city_id, e.city_text, e.country::text AS country, e.status,
  e.marketing_opt_in, e.campaign_code, e.src, e.created_at, e.confirmed_at, e.invited_at,
  e.notified_at, e.unsubscribed_at`;
const entryOf = (row: Row) => ({
  id: row.id as string,
  channel: row.channel as 'email' | 'sms' | 'whatsapp',
  city_id: (row.city_id as number | null) ?? null,
  city_text: (row.city_text as string | null) ?? null,
  country: row.country as string,
  status: row.status as 'pending' | 'confirmed' | 'invited' | 'notified' | 'deleted',
  marketing_opt_in: row.marketing_opt_in as boolean,
  campaign_code: (row.campaign_code as string | null) ?? null,
  src: (row.src as string | null) ?? null,
  created_at: iso(row.created_at)!,
  confirmed_at: iso(row.confirmed_at),
  invited_at: iso(row.invited_at),
  notified_at: iso(row.notified_at),
  unsubscribed_at: iso(row.unsubscribed_at ?? null),
});

const INVITE_COLUMNS = sql`
  i.id::text AS id, i.waitlist_entry_id::text AS waitlist_entry_id, i.city_id, i.status,
  i.expires_at, i.created_at`;
const inviteOf = (row: Row) => ({
  id: row.id as string,
  waitlist_entry_id: (row.waitlist_entry_id as string | null) ?? null,
  city_id: (row.city_id as number | null) ?? null,
  status: row.status as 'sent' | 'redeemed' | 'expired' | 'revoked',
  expires_at: iso(row.expires_at)!,
  created_at: iso(row.created_at)!,
});
export type BetaInvite = ReturnType<typeof inviteOf>;

const illegal = (detail: string) => new ProblemError('illegal_state', { detail });

export interface WaitlistAdminStore {
  list(query: AdminWaitlistFilters & { cursor?: string | undefined; limit: number }): Promise<{
    items: ReturnType<typeof entryOf>[];
    next_cursor: string | null;
    prev_cursor: null;
    has_more: boolean;
  }>;
  counts(query: { country?: string | undefined; weeks: number }): Promise<{ items: Row[] }>;
  invite(context: AuditContext, entryId: string, adminId: string): Promise<BetaInvite>;
  revoke(context: AuditContext, inviteId: string): Promise<BetaInvite>;
}

export const createWaitlistAdminStore = (database: Database): WaitlistAdminStore => ({
  async list({ cursor, limit, ...filters }) {
    const after = cursor === undefined ? null : decodeCursor(cursor);
    const found = await rows(
      database.db,
      sql`SELECT ${ENTRY_COLUMNS} FROM waitlist_entries e
           WHERE ${waitlistWhere(filters)} ${after === null ? sql`` : sql`AND e.id < ${after}::uuid`}
           ORDER BY e.id DESC LIMIT ${limit + 1}`,
    );
    const page = found.slice(0, limit).map(entryOf);
    const hasMore = found.length > limit;
    return {
      items: page,
      next_cursor: hasMore ? encodeCursor(page.at(-1)!.id) : null,
      prev_cursor: null,
      has_more: hasMore,
    };
  },

  async counts({ country, weeks }) {
    const found = await rows(
      database.db,
      sql`SELECT e.city_id, coalesce(c.name, e.city_text) AS city, e.country::text AS country,
                 date_trunc('week', e.created_at)::date::text AS week,
                 count(*) FILTER (WHERE e.status = 'pending')::int AS pending,
                 count(*) FILTER (WHERE e.status = 'confirmed')::int AS confirmed,
                 count(*) FILTER (WHERE e.status = 'invited')::int AS invited,
                 count(*) FILTER (WHERE e.status = 'notified')::int AS notified
            FROM waitlist_entries e LEFT JOIN cities c ON c.id = e.city_id
           WHERE e.status <> 'deleted'
             AND e.created_at >= date_trunc('week', now()) - make_interval(weeks => ${weeks - 1})
             ${country === undefined ? sql`` : sql`AND e.country = ${country}`}
           GROUP BY 1, 2, 3, 4
           ORDER BY week DESC, country, city`,
    );
    return { items: found };
  },

  invite: (context, entryId, adminId) =>
    withAuditedAdminTx(database, context, async (tx, audit) => {
      const [setting] = await rows(
        tx,
        sql`SELECT value FROM remote_config WHERE key = ${INVITE_DAYS_KEY}`,
      );
      const days = setting ? Number(setting.value) : Number.NaN;
      if (!Number.isInteger(days) || days < 1) {
        throw new ProblemError(
          'dependency_unavailable',
          {
            detail: 'Invites are off until the invite life is set (waitlist.invite_valid_days).',
          },
          { expected: true },
        );
      }
      const [entry] = await rows(
        tx,
        sql`SELECT e.status, e.city_id, e.identifier_hash, c.market_status,
                   e.unsubscribed_at IS NOT NULL AS left_list
              FROM waitlist_entries e LEFT JOIN cities c ON c.id = e.city_id
             WHERE e.id = ${entryId}::uuid FOR UPDATE OF e`,
      );
      if (!entry) throw new ProblemError('not_found');
      if (entry.status !== 'confirmed') throw illegal(`The entry is ${String(entry.status)}.`);
      // P-1178 (TRX-952): an entry that left the list is never invited.
      if (entry.left_list === true) throw illegal('The entry left the waitlist.');
      if (entry.market_status !== 'beta') throw illegal('The entry’s city is not in beta.');
      // Rule 19: single-use, stored only as its hash. Nothing carries the code until W09 exists.
      const codeHash = createHash('sha256').update(randomBytes(32)).digest();
      const [made] = await rows(
        tx,
        sql`INSERT INTO beta_invites AS i
              (waitlist_entry_id, identifier_hash, city_id, code_hash, expires_at, created_by)
            VALUES (${entryId}::uuid, ${entry.identifier_hash}, ${entry.city_id}, ${codeHash},
                    now() + make_interval(days => ${days}), ${adminId}::uuid)
            RETURNING ${INVITE_COLUMNS}`,
      );
      await tx.execute(sql`
        UPDATE waitlist_entries SET status = 'invited', invited_at = now()
         WHERE id = ${entryId}::uuid`);
      const invite = inviteOf(made!);
      await audit({
        action: 'waitlist.invite.send',
        targetType: 'waitlist_entries',
        targetId: entryId,
        before: { status: 'confirmed' },
        after: { status: 'invited', invite_id: invite.id, expires_at: invite.expires_at },
        plain: ['status', 'invite_id', 'expires_at'],
      });
      return invite;
    }),

  revoke: (context, inviteId) =>
    withAuditedAdminTx(database, context, async (tx, audit) => {
      const [found] = await rows(
        tx,
        sql`SELECT i.status, i.waitlist_entry_id::text AS entry FROM beta_invites i
             WHERE i.id = ${inviteId}::uuid FOR UPDATE`,
      );
      if (!found) throw new ProblemError('not_found');
      if (found.status !== 'sent') throw illegal(`The invite is ${String(found.status)}.`);
      const [done] = await rows(
        tx,
        sql`UPDATE beta_invites i SET status = 'revoked' WHERE i.id = ${inviteId}::uuid
            RETURNING ${INVITE_COLUMNS}`,
      );
      // Its entry may be invited again (coordinator): back to `confirmed`.
      if (found.entry !== null) {
        await tx.execute(sql`
          UPDATE waitlist_entries SET status = 'confirmed'
           WHERE id = ${found.entry as string}::uuid AND status = 'invited'`);
      }
      await audit({
        action: 'waitlist.invite.revoke',
        targetType: 'beta_invites',
        targetId: inviteId,
        before: { status: 'sent' },
        after: { status: 'revoked', entry_status: found.entry === null ? null : 'confirmed' },
        plain: ['status', 'entry_status'],
      });
      return inviteOf(done!);
    }),
});

// ---- Approvals ----------------------------------------------------------------------------------

/** Refuses a second request while the same admin's (or city's) earlier one waits (409). */
const refuseIfWaiting = async (
  tx: Tx,
  action: string,
  approvalId: string,
  target: { targetId: string | null; requestedBy: string },
) => {
  const [waiting] = await rows(
    tx,
    sql`SELECT 1 FROM admin_approvals
         WHERE action = ${action} AND status = 'pending' AND id <> ${approvalId}::uuid
           AND ${
             target.targetId === null
               ? sql`target_id IS NULL AND requested_by = ${target.requestedBy}::uuid`
               : sql`target_id = ${target.targetId}`
           }
         LIMIT 1`,
  );
  if (waiting) {
    throw new ProblemError('duplicate', { detail: 'An earlier request still waits for approval.' });
  }
};

const exportChange = z
  .object({
    filters: AdminWaitlistFiltersSchema.strict(),
    format: z.literal('csv'),
    // P-1178 (TRX-952): absent in approvals requested before it, which therefore leave them out.
    include_unsubscribed: z.boolean().optional(),
  })
  .strict();
export type WaitlistExportChange = z.infer<typeof exportChange>;

/**
 * The filters the worker applies (P-1178; TRX-952; coordinator, 28 Dec 2026): entries that left the
 * list are left out unless the request asked for them, with its reason, as `include_unsubscribed`.
 */
export const exportFilters = (change: WaitlistExportChange): AdminWaitlistFilters =>
  change.include_unsubscribed === true
    ? change.filters
    : { ...change.filters, unsubscribed: 'false' };

/**
 * The export ([ADM A29], AD-06: `newsletter.export` needs a second admin). The approval queues the
 * file in `admin_exports`; the worker builds it, opening addresses only of opted-in entries that
 * are confirmed, invited or notified (coordinator).
 */
export const waitlistExportExecutor: ApprovalExecutor<WaitlistExportChange> = {
  action: WAITLIST_EXPORT_ACTION,
  permissionKey: 'newsletter.export',
  targetType: 'admin_exports',
  parse: (value) => exportChange.safeParse(value).data ?? null,
  current: async () => ({}),
  async afterRequest(tx, { approvalId, targetId, requestedBy }) {
    await refuseIfWaiting(tx, WAITLIST_EXPORT_ACTION, approvalId, { targetId, requestedBy });
  },
  async execute(tx, { change, requestedBy }) {
    const filters = exportFilters(change);
    const [made] = await rows(
      tx,
      sql`INSERT INTO admin_exports (requested_by, permission_key, module, kind, filters, format)
          VALUES (${requestedBy}::uuid, 'newsletter.export', ${WAITLIST_EXPORT_MODULE},
                  ${WAITLIST_EXPORT_KIND}, ${JSON.stringify(filters)}::jsonb, 'csv')
          RETURNING id::text AS id`,
    );
    return {
      before: null,
      after: {
        export_id: made!.id as string,
        filters: Object.keys(change.filters).sort(),
        include_unsubscribed: change.include_unsubscribed === true,
      },
      plain: ['export_id', 'filters', 'include_unsubscribed'],
      createdId: made!.id as string,
    };
  },
};

const launchChange = z.object({ city_id: z.number().int().positive() }).strict();
export type WaitlistLaunchChange = z.infer<typeof launchChange>;

const lockCity = async (tx: Tx, id: string | null) =>
  id === null
    ? undefined
    : (
        await rows(
          tx,
          sql`SELECT c.name, c.market_status,
                     (SELECT count(*)::int FROM waitlist_entries e
                       WHERE e.city_id = c.id AND e.status = 'confirmed') AS confirmed_entries
                FROM cities c WHERE c.id = ${Number(id)} FOR UPDATE OF c`,
        )
      )[0];

/**
 * The launch message (MOD-15 plan §4.2: "approval as a broadcast"; TR §11): approved, it files one
 * `waitlist.notify_launch` run for the city. The worker sends only under an approved, executed
 * `waitlist.launch_notify` approval for that same city, still live (coordinator), so a forged run
 * request sends nothing; a repeated one reaches only entries confirmed since the first.
 */
export const waitlistLaunchExecutor: ApprovalExecutor<WaitlistLaunchChange> = {
  action: WAITLIST_LAUNCH_ACTION,
  permissionKey: 'notifications.broadcast',
  targetType: 'cities',
  parse: (value) => launchChange.safeParse(value).data ?? null,
  async current(tx, id) {
    const city = await lockCity(tx, id);
    return city
      ? {
          name: city.name,
          market_status: city.market_status,
          confirmed_entries: city.confirmed_entries,
        }
      : null;
  },
  async check(tx, id, wanted) {
    const city = await lockCity(tx, id);
    if (!city) return null;
    if (String(wanted.city_id) !== id) {
      return {
        code: 'validation',
        details: {
          errors: [{ path: 'city_id', code: 'invalid_format', message: 'Not this city' }],
        },
      };
    }
    return city.market_status === 'live'
      ? null
      : { code: 'illegal_state', details: { detail: 'The city is not live.' } };
  },
  async afterRequest(tx, { approvalId, targetId, requestedBy }) {
    await refuseIfWaiting(tx, WAITLIST_LAUNCH_ACTION, approvalId, { targetId, requestedBy });
  },
  async execute(tx, { approvalId, change, requestedBy }) {
    const params = { city_id: change.city_id, approval_id: approvalId };
    // One waiting run per job (0020's partial unique index): approving a second city before the
    // first run has started is refused, and the approval can be decided again a moment later.
    const [filed] = await rows(
      tx,
      sql`INSERT INTO job_run_requests (job_name, kind, requested_by, params)
          VALUES (${WAITLIST_NOTIFY_LAUNCH_JOB}, 'run', ${requestedBy}::uuid,
                  ${JSON.stringify(params)}::jsonb)
          ON CONFLICT DO NOTHING
          RETURNING id::text AS id`,
    );
    if (!filed)
      throw illegal('Another launch message is still waiting to start; try again shortly.');
    return {
      before: { market_status: 'live' },
      after: { city_id: change.city_id, run_request_id: filed.id as string },
      plain: ['market_status', 'city_id', 'run_request_id'],
    };
  },
};

/** Registers both executors with the MOD-01 engine; called once at start-up. */
export const registerWaitlistExecutors = (registry: ApprovalRegistry): void => {
  registry.register(waitlistExportExecutor);
  registry.register(waitlistLaunchExecutor);
};
