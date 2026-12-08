import { and, eq, gte, isNotNull, isNull, like, lte, sql, type SQL } from 'drizzle-orm';
import { adminAuditLog } from './schema/admin';

// What the audit search (`GET /admin/v1/audit`, MOD-01-API-10) and the audit export
// (`exports.admin.build`, MOD-01-WRK-02) share, so a file holds exactly the rows the same search
// would list (TRX-117, TRX-118).

/** The filters of an audit search or export: every value an exact match except `action` and `q`. */
export interface AuditLogFilters {
  admin_id?: string;
  actor_kind?: 'system' | 'member' | 'admin';
  /** A prefix of at least 2 characters (`member.`); `LIKE` characters are taken literally. */
  action?: string;
  target_type?: string;
  target_id?: string;
  permission_key?: string;
  approval_id?: string;
  has_reason?: 'true' | 'false';
  /** An exact `request_id`. */
  q?: string;
}

/** `LIKE` metacharacters taken literally, so `member_` is a prefix and not a pattern. */
export const likePrefix = (prefix: string): string => `${prefix.replace(/[\\%_]/g, '\\$&')}%`;

/** The conditions of an audit search over `[from, to]`, both ends included. */
export const auditLogConditions = (
  range: { from: Date; to: Date },
  filters: AuditLogFilters,
): SQL[] => {
  const conditions: (SQL | undefined)[] = [
    gte(adminAuditLog.createdAt, range.from),
    lte(adminAuditLog.createdAt, range.to),
    filters.admin_id ? eq(adminAuditLog.adminId, filters.admin_id) : undefined,
    filters.actor_kind ? eq(adminAuditLog.actorKind, filters.actor_kind) : undefined,
    filters.action ? like(adminAuditLog.action, likePrefix(filters.action)) : undefined,
    filters.target_type ? eq(adminAuditLog.targetType, filters.target_type) : undefined,
    filters.target_id ? eq(adminAuditLog.targetId, filters.target_id) : undefined,
    filters.permission_key ? eq(adminAuditLog.permissionKey, filters.permission_key) : undefined,
    filters.approval_id ? eq(adminAuditLog.approvalId, filters.approval_id) : undefined,
    filters.has_reason === 'true' ? isNotNull(adminAuditLog.reason) : undefined,
    filters.has_reason === 'false' ? isNull(adminAuditLog.reason) : undefined,
    filters.q ? eq(adminAuditLog.requestId, filters.q) : undefined,
  ];
  return conditions.filter((condition): condition is SQL => condition !== undefined);
};

/** The search conditions joined, for callers that pass one condition. */
export const auditLogWhere = (range: { from: Date; to: Date }, filters: AuditLogFilters) =>
  and(...auditLogConditions(range, filters));

/**
 * The exact text `admin_audit_row_hash()` hashes for a row (formula v2, migration 0001), so an
 * export can carry it and be re-verified without PostgreSQL: row_hash = sha256(prev_hash, or one
 * zero byte when there is none, followed by this text as UTF-8). It must stay the same expression
 * as the function; the export test checks every exported row against `row_hash`.
 */
export const auditHashInput = sql<string>`(jsonb_build_array('v2',
  to_jsonb(${adminAuditLog}) -> 'chain_seq', to_jsonb(${adminAuditLog}) -> 'id',
  to_char(${adminAuditLog.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  to_jsonb(${adminAuditLog}) -> 'actor_kind', to_jsonb(${adminAuditLog}) -> 'admin_id',
  to_jsonb(${adminAuditLog}) -> 'session_id', to_jsonb(${adminAuditLog}) -> 'permission_key',
  to_jsonb(${adminAuditLog}) -> 'action', to_jsonb(${adminAuditLog}) -> 'target_type',
  to_jsonb(${adminAuditLog}) -> 'target_id', to_jsonb(${adminAuditLog}) -> 'reason',
  to_jsonb(${adminAuditLog}) -> 'approval_id', to_jsonb(${adminAuditLog}) -> 'before',
  to_jsonb(${adminAuditLog}) -> 'after', to_jsonb(${adminAuditLog}) -> 'ip',
  to_jsonb(${adminAuditLog}) -> 'user_agent', to_jsonb(${adminAuditLog}) -> 'request_id'))::text`;
