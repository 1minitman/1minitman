import { MEMBER_EXPORT_MAX } from '@1minitman/contracts';
import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';

// A09 "export selected" (MOD-05-API-02, P-0396; plan §4.1 `POST /members/exports`; TRX-211,
// GAP-MOD05-08). Registered with the MOD-01 engine: the request writes `member.export.request`;
// the approval writes `member.export` and queues an `admin_exports` row (A09, `members`, CSV) that
// MOD-01's `exports.admin.build` builds with the directory's columns, never contact details.

export const MEMBER_EXPORT_ACTION = 'member.export';
export const MEMBER_EXPORT_PERMISSION = 'users.export';
/** `admin_exports.module` and `kind` of a member export (the worker's third plan). */
export const MEMBER_EXPORT_MODULE = 'A09';
export const MEMBER_EXPORT_KIND = 'members';
export const BULK_MAX_KEY = 'admin.bulk_action_max';

const change = z
  .object({ member_ids: z.array(z.uuid()).min(1).max(MEMBER_EXPORT_MAX) })
  .strict()
  .refine((value) => new Set(value.member_ids).size === value.member_ids.length);
export type MemberExportChange = z.infer<typeof change>;

const ids = (value: MemberExportChange) => `{${value.member_ids.join(',')}}`;

/** `admin.bulk_action_max`, never above the ceiling its migration sets (0055). */
const bulkMax = async (tx: Tx): Promise<number> => {
  const [row] = (await tx.execute(sql`
    SELECT (value #>> '{}') AS value FROM remote_config WHERE key = ${BULK_MAX_KEY}`)) as unknown as {
    value: string | null;
  }[];
  const value = Number(row?.value);
  return Number.isInteger(value) && value >= 1
    ? Math.min(value, MEMBER_EXPORT_MAX)
    : MEMBER_EXPORT_MAX;
};

export const memberExportExecutor: ApprovalExecutor<MemberExportChange> = {
  action: MEMBER_EXPORT_ACTION,
  permissionKey: MEMBER_EXPORT_PERMISSION,
  targetType: 'admin_exports',
  parse: (value) => change.safeParse(value).data ?? null,
  /** A new row with no parent: nothing to compare. */
  current: () => Promise.resolve({}),
  /**
   * Asked and approved: at most `admin.bulk_action_max` members, and every one still a member
   * (not erased). A member erased in between refuses the approval, so the file never names fewer
   * people than were approved without anyone knowing.
   */
  async check(tx, _target, wanted) {
    const max = await bulkMax(tx);
    if (wanted.member_ids.length > max) {
      return {
        code: 'validation',
        details: {
          errors: [{ path: 'member_ids', code: 'out_of_range', message: `at most ${max} members` }],
        },
      };
    }
    const [row] = (await tx.execute(sql`
      SELECT count(*)::int AS n FROM users
       WHERE id = ANY(${ids(wanted)}::uuid[]) AND status <> 'deleted' AND deleted_at IS NULL`)) as unknown as {
      n: number;
    }[];
    return Number(row?.n ?? 0) === wanted.member_ids.length ? null : { code: 'not_found' };
  },
  /**
   * The approver's scope (rule 33) covers every selected member: their one country or one city
   * when they share it; otherwise only a global grant may decide.
   */
  async scopeOf(tx, _target, wanted) {
    const places = (await tx.execute(sql`
      SELECT DISTINCT u.country::text AS country, p.city_id::text AS city
        FROM users u LEFT JOIN profiles p ON p.user_id = u.id
       WHERE u.id = ANY(${ids(wanted)}::uuid[])`)) as unknown as {
      country: string | null;
      city: string | null;
    }[];
    const countries = new Set(places.map((place) => place.country));
    const cities = new Set(places.map((place) => place.city));
    return {
      country: countries.size === 1 ? [...countries][0]! : null,
      city: cities.size === 1 ? [...cities][0]! : null,
    };
  },
  /** Idempotent on the approval: a retry finds the row the first run queued. */
  async execute(tx, { approvalId, change: wanted, requestedBy }) {
    const [existing] = (await tx.execute(sql`
      SELECT id::text AS id FROM admin_exports WHERE approval_id = ${approvalId}::uuid`)) as unknown as {
      id: string;
    }[];
    const [row] = existing
      ? [existing]
      : ((await tx.execute(sql`
          INSERT INTO admin_exports (requested_by, permission_key, approval_id, module, kind, filters,
                                     format)
          VALUES (${requestedBy}::uuid, ${MEMBER_EXPORT_PERMISSION}, ${approvalId}::uuid,
                  ${MEMBER_EXPORT_MODULE}, ${MEMBER_EXPORT_KIND},
                  ${JSON.stringify({ member_ids: wanted.member_ids })}::jsonb, 'csv')
          RETURNING id::text AS id`)) as unknown as { id: string }[]);
    return {
      before: null,
      after: {
        id: row!.id,
        module: MEMBER_EXPORT_MODULE,
        kind: MEMBER_EXPORT_KIND,
        format: 'csv',
        member_count: wanted.member_ids.length,
      },
      plain: ['id', 'module', 'kind', 'format', 'member_count'],
      createdId: row!.id,
    };
  },
};

/** Registers the member export executor with the MOD-01 engine; called once at start-up. */
export const registerMemberExportExecutors = (registry: ApprovalRegistry): void => {
  registry.register(memberExportExecutor);
};
