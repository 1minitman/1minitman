import type { Database, Tx } from '@1minitman/db';
import { cities, profiles, users } from '@1minitman/db/schema';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { defineKeysetList, type ListQuery } from '../../../platform/pagination';
import type { ListPage } from '../../../platform/pagination';
import {
  adminScopes,
  withAuditedAdminTx,
  type AuditContext,
  type ExportScopeCheck,
} from '../../admin-access';
import {
  directoryScope,
  searchOf,
  type DirectoryFilters,
  type DirectoryScope,
  type DirectorySearch,
} from '../domain/directory';
import { ageOn, identifierQuery, maskedQuery } from '../domain/masking';

// The member directory on PostgreSQL (MOD-05-API-02, P-0396; TRX-211). The admin API's role is not
// under row-level security, so scope is a WHERE clause here (MOD-01 rule 2), never left out.

/** Report statuses that still need a decision (`idx_reports_queue`). */
const OPEN_REPORTS = sql`('open','triaged','in_review')`;

/** `{a,b}` for `= ANY(…::type[])`: one parameter, whatever the list's length. */
const list = (values: readonly (string | number)[]) => `{${values.join(',')}}`;
/** P-1043 (TRX-819): an export's member ids are checked as UUIDs before they reach `list`. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A nickname sorts case-blind; a member with no profile (so no nickname) sorts after the rest. */
const nicknameKey = sql`lower(${profiles.nickname})`;

/**
 * The directory's sorts (P-1207, GAP-MOD05-16; coordinator's ruling): sign-up, last active and
 * nickname, each either way, the id breaking ties. A never-active member, or one with no nickname,
 * comes last in both directions (`nulls: 'last'`). `last_active_at` is written since P-1159
 * (migration 0337) and read through idx_users_last_active.
 */
export const directoryList = defineKeysetList({
  list: 'admin.members',
  sorts: {
    'created_at:desc': { column: users.createdAt, kind: 'timestamp', direction: 'desc' },
    'created_at:asc': { column: users.createdAt, kind: 'timestamp', direction: 'asc' },
    'last_active_at:desc': {
      column: users.lastActiveAt,
      kind: 'timestamp',
      direction: 'desc',
      nulls: 'last',
    },
    'last_active_at:asc': {
      column: users.lastActiveAt,
      kind: 'timestamp',
      direction: 'asc',
      nulls: 'last',
    },
    'nickname:asc': { column: nicknameKey, kind: 'text', direction: 'asc', nulls: 'last' },
    'nickname:desc': { column: nicknameKey, kind: 'text', direction: 'desc', nulls: 'last' },
  },
  id: users.id,
});

/** The live restrictions of a kind: not lifted, not ended. */
const liveRestriction = (kinds?: readonly string[]) =>
  sql`EXISTS (SELECT 1 FROM account_restrictions r
               WHERE r.user_id = ${users.id} AND r.lifted_at IS NULL
                 AND (r.ends_at IS NULL OR r.ends_at > now())
                 ${kinds ? sql`AND r.kind = ANY(${list(kinds)}::restriction_kind_t[])` : sql``})`;

const openReports = sql`EXISTS (SELECT 1 FROM reports rp
                                 WHERE rp.reported_user_id = ${users.id}
                                   AND rp.status IN ${OPEN_REPORTS})`;

/** The WHERE of one directory query: scope, then search, then the filters. */
export const directoryWhere = (
  filters: DirectoryFilters,
  search: DirectorySearch | null,
  scope: DirectoryScope,
): SQL => {
  const parts: SQL[] = [];
  if (scope.kind === 'none') parts.push(sql`false`);
  if (scope.kind === 'some') {
    const either: SQL[] = [];
    if (scope.countries.length > 0) {
      either.push(sql`${users.country} = ANY(${list(scope.countries)}::char(2)[])`);
    }
    if (scope.cities.length > 0) {
      either.push(sql`${profiles.cityId} = ANY(${list(scope.cities)}::int[])`);
    }
    parts.push(sql`(${sql.join(either, sql` OR `)})`);
  }
  // `deleted_at IS NULL` lets uq_users_email serve it (an erased member keeps no email to find).
  if (search?.kind === 'email') {
    parts.push(sql`${users.email} = ${search.value} AND ${users.deletedAt} IS NULL`);
  }
  if (search?.kind === 'phone') {
    parts.push(sql`${users.id} = (SELECT pn.user_id FROM phone_numbers pn
                                   WHERE pn.e164 = ${search.value}
                                     AND pn.verified_at IS NOT NULL AND pn.released_at IS NULL)`);
  }
  if (search?.kind === 'id') parts.push(sql`right(${users.id}::text, 8) = ${search.value}`);
  if (search?.kind === 'nickname') {
    // Escaped for LIKE, so a typed % or _ is a character, not a pattern (idx_profiles_nick_prefix).
    const prefix = search.value.replace(/[\\%_]/g, (c) => `\\${c}`);
    parts.push(sql`lower(${profiles.nickname}) LIKE ${`${prefix}%`}`);
  }
  const f = filters;
  if (f.status?.length)
    parts.push(sql`${users.status} = ANY(${list(f.status)}::account_status_t[])`);
  if (f.role?.length) parts.push(sql`${users.role} = ANY(${list(f.role)}::member_role_t[])`);
  if (f.plan?.length) parts.push(sql`${users.plan} = ANY(${list(f.plan)}::plan_t[])`);
  if (f.verified !== undefined) parts.push(sql`${users.isVerified} = ${f.verified}`);
  if (f.country?.length) parts.push(sql`${users.country} = ANY(${list(f.country)}::char(2)[])`);
  if (f.city?.length) parts.push(sql`${profiles.cityId} = ANY(${list(f.city)}::int[])`);
  if (f.signupPath?.length) {
    parts.push(sql`${users.signupPath} = ANY(${list(f.signupPath)}::signup_path_t[])`);
  }
  if (f.onboardingStep?.length) {
    parts.push(sql`${users.onboardingStep} = ANY(${list(f.onboardingStep)}::smallint[])`);
  }
  if (f.signedUpFrom)
    parts.push(sql`${users.createdAt} >= ${f.signedUpFrom.toISOString()}::timestamptz`);
  if (f.signedUpTo)
    parts.push(sql`${users.createdAt} < ${f.signedUpTo.toISOString()}::timestamptz`);
  if (f.lastActiveFrom) {
    parts.push(sql`${users.lastActiveAt} >= ${f.lastActiveFrom.toISOString()}::timestamptz`);
  }
  if (f.lastActiveTo) {
    parts.push(sql`${users.lastActiveAt} < ${f.lastActiveTo.toISOString()}::timestamptz`);
  }
  if (f.restriction?.length) parts.push(liveRestriction(f.restriction));
  if (f.openReports !== undefined)
    parts.push(f.openReports ? openReports : sql`NOT ${openReports}`);
  if (f.deletionPending !== undefined) {
    parts.push(
      f.deletionPending
        ? sql`${users.status} = 'deletion_pending'`
        : sql`${users.status} <> 'deletion_pending'`,
    );
  }
  if (f.gender?.length) parts.push(sql`${profiles.gender} = ANY(${list(f.gender)}::gender_t[])`);
  if (f.intention?.length) {
    parts.push(sql`${profiles.intention} = ANY(${list(f.intention)}::intention_t[])`);
  }
  return parts.length > 0 ? sql.join(parts, sql` AND `) : sql`true`;
};

/** One directory row as stored: no contact details are selected (rule 3). */
export interface DirectoryRow {
  id: string;
  cursor_key: string | null;
  nickname: string | null;
  birth_date: string | null;
  has_photo: boolean;
  role: string;
  plan: string;
  status: string;
  verified: boolean;
  country: string | null;
  city: string | null;
  signed_up_at: Date;
  last_active_at: Date | null;
  onboarding_step: number;
  restrictions: string[];
  open_reports: boolean;
  erased_at: Date | null;
}

/** The page query: the directory's columns, filtered, in keyset order. */
export const directoryQuery = (reader: Reader, query: ListQuery, where: SQL) => {
  const page = directoryList.plan(query);
  const builder = reader
    .select({
      id: users.id,
      cursor_key: page.key,
      nickname: profiles.nickname,
      birth_date: profiles.birthDate,
      has_photo: sql<boolean>`EXISTS (SELECT 1 FROM profile_media pm
                                       WHERE pm.user_id = ${users.id} AND pm.is_main)`,
      role: sql<string>`${users.role}::text`,
      plan: sql<string>`${users.plan}::text`,
      status: sql<string>`${users.status}::text`,
      verified: users.isVerified,
      country: users.country,
      city: cities.name,
      signed_up_at: users.createdAt,
      last_active_at: users.lastActiveAt,
      onboarding_step: users.onboardingStep,
      restrictions: sql<string[]>`ARRAY(SELECT r.kind::text FROM account_restrictions r
                                         WHERE r.user_id = ${users.id} AND r.lifted_at IS NULL
                                           AND (r.ends_at IS NULL OR r.ends_at > now())
                                         ORDER BY r.kind)`,
      open_reports: sql<boolean>`${openReports}`,
      // Looked up only for an erased member, so a page never scans the deletions table.
      erased_at: sql<Date | null>`CASE WHEN ${users.status} = 'deleted' THEN
                                    (SELECT d.executed_at FROM account_deletions d
                                      WHERE d.user_id = ${users.id} AND d.executed_at IS NOT NULL
                                      ORDER BY d.executed_at DESC LIMIT 1) END`,
    })
    .from(users)
    .leftJoin(profiles, eq(profiles.userId, users.id))
    .leftJoin(cities, eq(cities.id, profiles.cityId))
    .where(and(page.where, where))
    .orderBy(...page.orderBy)
    .limit(page.fetch);
  return { page, builder };
};

type Reader = Database['db'] | Tx;

/** The search permission of the directory (plan §4.1). */
export const DIRECTORY_PERMISSION = 'users.read';
/** Rule 4: an e-mail or phone search is audited, with the query masked. */
export const IDENTIFIER_SEARCH_ACTION = 'member.search.identifier';

/** One row as the route answers it: age, never the birth date; the id's last 8 beside the id. */
export interface DirectoryItem {
  id: string;
  id_last8: string;
  nickname: string | null;
  age: number | null;
  has_photo: boolean;
  tier: string;
  plan: string;
  status: string;
  verified: boolean;
  country: string | null;
  city: string | null;
  signed_up_at: string;
  last_active_at: string | null;
  onboarding_step: number;
  restrictions: string[];
  open_reports: boolean;
  erased_at: string | null;
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();

export const toItem =
  (today: Date) =>
  (row: DirectoryRow): DirectoryItem => ({
    id: row.id,
    id_last8: row.id.slice(-8),
    nickname: row.nickname,
    age: ageOn(row.birth_date, today),
    has_photo: row.has_photo,
    tier: row.role,
    plan: row.plan,
    status: row.status,
    verified: row.verified,
    country: row.country,
    city: row.city,
    signed_up_at: iso(row.signed_up_at)!,
    last_active_at: iso(row.last_active_at),
    onboarding_step: Number(row.onboarding_step),
    restrictions: row.restrictions,
    open_reports: row.open_reports,
    erased_at: iso(row.erased_at),
  });

export interface DirectoryInput {
  query: ListQuery;
  q?: string;
  filters: DirectoryFilters;
}

export interface MemberDirectory {
  list(
    context: AuditContext,
    adminId: string,
    input: DirectoryInput,
  ): Promise<ListPage & { items: DirectoryItem[] }>;
  /**
   * True when every member is in the admin's scope for `permission` and not erased: one query,
   * the directory's own scope clause (rule 2).
   */
  allInScope(adminId: string, permission: string, ids: readonly string[]): Promise<boolean>;
}

export const createMemberDirectory = (
  database: Database,
  now: () => Date = () => new Date(),
): MemberDirectory => ({
  async list(context, adminId, input) {
    const scope = directoryScope(await adminScopes(database, adminId, DIRECTORY_PERMISSION));
    const search = searchOf(input.q, identifierQuery);
    const where = directoryWhere(input.filters, search, scope);
    const read = async (reader: Reader) => {
      const { page, builder } = directoryQuery(reader, input.query, where);
      const rows = (await builder) as unknown as DirectoryRow[];
      return page.toResponse(rows, toItem(now()));
    };
    if (search?.kind !== 'email' && search?.kind !== 'phone') return read(database.db);
    // Rule 4: the search and its audit row in one transaction; the row holds the masked query,
    // never the identifier. P-1042 (TRX-818): and the members it found, so a lookup of a known
    // person can be traced to them (their A10 Audit tab shows it): every id answered in
    // `after.member_ids`, and the one member as the row's target when exactly one was found.
    return withAuditedAdminTx(database, context, async (tx, audit) => {
      const page = await read(tx);
      const found = page.items.map((item) => item.id);
      await audit({
        action: IDENTIFIER_SEARCH_ACTION,
        targetType: 'users',
        ...(found.length === 1 ? { targetId: found[0] } : {}),
        after: { kind: search.kind, query: maskedQuery(input.q!), member_ids: found },
        plain: ['kind', 'query', 'member_ids'],
      });
      return page;
    });
  },

  async allInScope(adminId, permission, ids) {
    if (ids.length === 0) return false;
    const scope = directoryScope(await adminScopes(database, adminId, permission));
    const [row] = await database.db
      .select({ n: sql<number>`count(*)::int` })
      .from(users)
      .leftJoin(profiles, eq(profiles.userId, users.id))
      .where(
        and(
          directoryWhere({}, null, scope),
          sql`${users.id} = ANY(${list(ids)}::uuid[])`,
          sql`${users.status} <> 'deleted'`,
          sql`${users.deletedAt} IS NULL`,
        ),
      );
    return Number(row?.n ?? 0) === ids.length;
  },
});

/**
 * P-1043 (TRX-819): the A09 members export's scope check for `POST /exports/{id}/download-link`.
 * A holder of `users.export` below global scope gets the link only while every member the export
 * names is inside the caller's scopes now, through the directory's own scope clause (rule 2). An
 * erased member is matched as their row stands; one no longer there fails the check.
 */
export const memberExportScopeCheck =
  (database: Database): ExportScopeCheck =>
  async ({ scopes, subject }) => {
    const ids = subject.filters.member_ids;
    if (!Array.isArray(ids) || ids.length === 0) return false;
    if (!ids.every((id): id is string => typeof id === 'string' && UUID.test(id))) return false;
    const unique = [...new Set(ids)];
    const [row] = await database.db
      .select({ n: sql<number>`count(*)::int` })
      .from(users)
      .leftJoin(profiles, eq(profiles.userId, users.id))
      .where(
        and(
          directoryWhere({}, null, directoryScope(scopes)),
          sql`${users.id} = ANY(${list(unique)}::uuid[])`,
        ),
      );
    return Number(row?.n ?? 0) === unique.length;
  };

/** The global search's member group (P-0893): the provider's type key. */
export const MEMBER_SEARCH_TYPE = 'members';

/**
 * Members in A04's global search (MOD-00-ADM-03, P-0893; coordinator, 24 Dec 2026): a nickname
 * prefix or an id's last 8, through the directory's own scope and where-clause, so it never finds
 * a member `/members` would not. An email or phone is never looked up here: it finds nobody and
 * writes no audit row, and the console points to the Members page, where rule 4's audited
 * identifier search lives. Registered under `users.read`; the framework runs it for a global
 * holder only.
 */
export const memberSearchProvider = (database: Database) => ({
  type: MEMBER_SEARCH_TYPE,
  permission: DIRECTORY_PERMISSION,
  async search(query: { q: string; limit: number; admin: { adminId: string } }) {
    const search = searchOf(query.q, identifierQuery);
    if (!search || search.kind === 'email' || search.kind === 'phone') return [];
    const scope = directoryScope(
      await adminScopes(database, query.admin.adminId, DIRECTORY_PERMISSION),
    );
    const { builder } = directoryQuery(
      database.db,
      { limit: 25, sort: 'created_at:desc' },
      directoryWhere({}, search, scope),
    );
    const rows = ((await builder) as unknown as DirectoryRow[]).slice(0, query.limit);
    return rows.map((row) => ({
      id: row.id,
      title: row.nickname ?? `…${row.id.slice(-8)}`,
      subtitle: [`…${row.id.slice(-8)}`, row.country].filter(Boolean).join(' · '),
      link: `/members/${row.id}`,
    }));
  },
});
