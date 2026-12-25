import type { Database, Tx } from '@1minitman/db';
import { identityLinks } from '@1minitman/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { defineKeysetList } from '../../../platform/pagination/keyset-list';
import { withAuditedAdminTx } from '../../admin-access';
import type { RemoteConfigReader } from '../../platform-config';
import type { IdentityLinkView, RiskActor, SafetyRisk } from '../application/ports';
import {
  countryFilter,
  DEVICE_TARGET,
  linkVersion,
  memberVisible,
  newGoldAbroadLimit,
  riskCursor,
  unblockRate,
  type CountryFilter,
  type RiskSortKind,
} from '../domain/risk';

// A17 risk views in PostgreSQL (MOD-09-API-09b, P-0499; plan §4.1; [ADM A17]; TRX-289). Every
// statement here selects counts, ids, enums, dates, hashes and countries only: no message body,
// request note, report details or other text a member wrote (rule 31, Risk 3). Blocks are counted,
// never listed pair by pair, and reach no member surface (rule 33). A device's hash is stored as
// 32 bytes (`sha256_hash`) and read and written as 64 hex characters.

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const day = (column: SQL) => sql`to_char((${column} AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD')`;

/** The admin's countries as one text[] parameter; each a plain ISO code. */
const countryArray = (countries: readonly string[]): SQL => {
  if (countries.some((country) => !/^[A-Z]{2}$/.test(country))) throw new Error('not a country');
  return sql`${`{${countries.join(',')}}`}::text[]`;
};

/** Rows where one of `columns` is a country the admin may count (any, for a global admin). */
const inCountries = (filter: CountryFilter, ...columns: SQL[]): SQL => {
  if (filter.all) return sql`true`;
  if (filter.countries.length === 0) return sql`false`;
  const list = countryArray(filter.countries);
  return sql`(${sql.join(
    columns.map((column) => sql`${column}::text = ANY(${list})`),
    sql` OR `,
  )})`;
};

/** The start of a window of `days` whole days, today included (UTC). */
const since = (days: number) =>
  sql`((now() AT TIME ZONE 'UTC')::date - ${days - 1}::int)::timestamp AT TIME ZONE 'UTC'`;

type MemberRow = {
  user_id: string;
  nickname: string | null;
  country: string | null;
  erased: boolean | null;
};
const memberRef = (row: MemberRow) => ({
  user_id: row.user_id,
  nickname: row.erased ? null : row.nickname,
  country: row.country,
  erased: row.erased === true,
});
const ERASED = (alias: string) =>
  sql`(${sql.identifier(alias)}.status = 'deleted' OR ${sql.identifier(alias)}.deleted_at IS NOT NULL)`;

const linkList = defineKeysetList({
  list: 'admin.risk.identity_links',
  sorts: {
    'confidence:desc': { column: identityLinks.confidence, kind: 'numeric', direction: 'desc' },
  },
  id: identityLinks.id,
});

/** One link row as read, with each member's country for the scope check. */
type LinkRow = {
  id: string;
  user_id: string;
  linked_user_id: string;
  link_type: string;
  confidence: string;
  review_status: string;
  reviewed_by: string | null;
  reviewer_name: string | null;
  reviewed_at: string | null;
  created_at: string;
  a_nickname: string | null;
  a_country: string | null;
  a_erased: boolean | null;
  a_banned: boolean | null;
  b_nickname: string | null;
  b_country: string | null;
  b_erased: boolean | null;
  b_banned: boolean | null;
};

const LINK_COLUMNS = sql`
  identity_links.id, identity_links.user_id, identity_links.linked_user_id,
  identity_links.link_type, identity_links.confidence::text AS confidence,
  identity_links.review_status, identity_links.reviewed_by, ad.display_name AS reviewer_name,
  ${iso(sql`identity_links.reviewed_at`)} AS reviewed_at, ${iso(sql`identity_links.created_at`)} AS created_at,
  pa.nickname AS a_nickname, ua.country::text AS a_country, ${ERASED('ua')} AS a_erased,
  (ua.status = 'banned') AS a_banned,
  pb.nickname AS b_nickname, ub.country::text AS b_country, ${ERASED('ub')} AS b_erased,
  (ub.status = 'banned') AS b_banned`;
const LINK_FROM = sql`
  FROM identity_links
  JOIN users ua ON ua.id = identity_links.user_id
  LEFT JOIN profiles pa ON pa.user_id = identity_links.user_id
  JOIN users ub ON ub.id = identity_links.linked_user_id
  LEFT JOIN profiles pb ON pb.user_id = identity_links.linked_user_id
  LEFT JOIN admin_users ad ON ad.id = identity_links.reviewed_by`;

/**
 * A link as the member it was asked for sees it: `member` is that member, `linked` the other.
 * A side outside the admin's countries shows its id only (coordinator and reviewer, 14 Dec 2026):
 * no nickname, country, erasure or ban flag; the link type and confidence stay. Opening that id
 * in a member-scoped view is 404, so it leads nowhere. A global admin sees both sides in full.
 */
export const linkView = (
  row: LinkRow,
  memberId: string,
  filter: CountryFilter = { all: true },
): IdentityLinkView => {
  const side = (
    userId: string,
    nickname: string | null,
    country: string | null,
    erased: boolean | null,
  ) =>
    memberVisible(filter, country)
      ? memberRef({ user_id: userId, nickname, country, erased })
      : { user_id: userId, nickname: null, country: null, erased: false };
  const a = side(row.user_id, row.a_nickname, row.a_country, row.a_erased);
  const b = side(row.linked_user_id, row.b_nickname, row.b_country, row.b_erased);
  const aIsMember = row.user_id === memberId;
  const linkedVisible = memberVisible(filter, aIsMember ? row.b_country : row.a_country);
  return {
    id: row.id,
    member: aIsMember ? a : b,
    linked: aIsMember ? b : a,
    linked_banned: linkedVisible && (aIsMember ? row.b_banned : row.a_banned) === true,
    link_type: row.link_type as IdentityLinkView['link_type'],
    confidence: Number(row.confidence),
    review_status: row.review_status as IdentityLinkView['review_status'],
    reviewed_by:
      row.reviewed_by === null
        ? null
        : { admin_id: row.reviewed_by, display_name: row.reviewer_name ?? '' },
    reviewed_at: row.reviewed_at,
    created_at: row.created_at,
  };
};

const badCursor = () =>
  new ProblemError('validation', {
    errors: [{ path: 'cursor', code: 'invalid_format', message: 'Not a cursor of this list' }],
  });

/** One page of a list keyed by a hash or an IP address: its rows, and the next cursor. */
const pageOf = <R, I>(
  rows: readonly R[],
  limit: number,
  next: (row: R) => string,
  toItem: (row: R) => I,
) => {
  const more = rows.length > limit;
  const shown = more ? rows.slice(0, limit) : [...rows];
  return {
    items: shown.map(toItem),
    next_cursor: more && shown.length > 0 ? next(shown[shown.length - 1]!) : null,
    prev_cursor: null,
    has_more: more,
  };
};

const DEVICE_SORTS: Record<string, { column: SQL; kind: RiskSortKind }> = {
  'risk_score:desc': { column: sql`d.risk_score`, kind: 'numeric' },
  'last_seen_at:desc': { column: sql`d.last_seen_at`, kind: 'timestamp' },
};
const IP_SORTS: Record<string, { column: SQL; kind: RiskSortKind }> = {
  'risk_score:desc': { column: sql`i.risk_score`, kind: 'numeric' },
  'updated_at:desc': { column: sql`i.updated_at`, kind: 'timestamp' },
};
const deviceCursor = riskCursor('admin.risk.devices', 'hash');
const ipCursor = riskCursor('admin.risk.ips', 'ip');

/** The sort key as text, exact: numeric as written, a timestamp to the microsecond. */
const keyText = (column: SQL, kind: RiskSortKind) =>
  kind === 'numeric' ? sql`${column}::text` : iso(column);
const keyValue = (key: string, kind: RiskSortKind) =>
  kind === 'numeric' ? sql`${key}::numeric` : sql`${key}::timestamptz`;

type DeviceRow = {
  fingerprint_hash: string;
  risk_score: string;
  risk_reasons: string[];
  linked_users: number;
  banned_at: string | null;
  ban_reason: string | null;
  banned_by: string | null;
  banned_by_name: string | null;
  pending_approval_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
  sort_key: string;
};

type IpRow = {
  ip: string;
  asn: number | null;
  as_org: string | null;
  country: string | null;
  is_vpn: boolean | null;
  is_hosting: boolean | null;
  risk_score: string;
  updated_at: string;
  sort_key: string;
};

/**
 * P-1007 (TRX-783): the A17 Blocks view's `blocked_by_many` members. TRX-289 (5) names the list
 * with no number; the contract holds it to 100 (`.max(100)`), the ceiling. The two "top 100"
 * cross-border lists are TRX-289's own number and stay constants.
 */
export const BLOCKED_BY_MANY_SETTINGS = {
  'risk.top_members': { fallback: 100, min: 1, max: 100 },
} as const;

export interface RiskStoreDeps {
  database: Database;
  config: Pick<RemoteConfigReader, 'getOr'>;
  /** `risk.top_members`, read per view (P-1007); else 100. */
  topMembers?: () => number;
}

/** The link if the admin may see one of its two members, else 404; `lock` takes the row. */
const linkInScope = async (
  tx: Tx,
  actor: RiskActor,
  linkId: string,
  lock: boolean,
): Promise<LinkRow> => {
  const [row] = await tx.execute<LinkRow>(sql`
    SELECT ${LINK_COLUMNS} ${LINK_FROM}
     WHERE identity_links.id = ${linkId}::uuid
     ${lock ? sql`FOR UPDATE OF identity_links` : sql``}`);
  const filter = countryFilter(actor.scopes);
  if (!row || !(memberVisible(filter, row.a_country) || memberVisible(filter, row.b_country))) {
    throw new ProblemError('not_found');
  }
  return row;
};

export const postgresSafetyRisk = (deps: RiskStoreDeps): SafetyRisk => {
  const db = deps.database.db;
  return {
    async crossBorder(actor, query) {
      const filter = countryFilter(actor.scopes, query.country);
      const from = since(query.days);
      const limit = newGoldAbroadLimit(await deps.config.getOr('gold.new_account_abroad_ds_7d', 2));
      const filtered = await db.execute<{ day: string; count: number }>(sql`
        SELECT ${day(sql`d.created_at`)} AS day, count(*)::int AS count
          FROM dm_requests d
          JOIN users s ON s.id = d.sender_id
          JOIN users r ON r.id = d.recipient_id
         WHERE d.status = 'filtered' AND d.is_cross_border AND d.created_at >= ${from}
           AND ${inCountries(filter, sql`s.country`, sql`r.country`)}
         GROUP BY 1 ORDER BY 1`);
      const scams = await db.execute<{ day: string; count: number }>(sql`
        SELECT ${day(sql`e.created_at`)} AS day, count(*)::int AS count
          FROM safety_escalations e
          JOIN users u ON u.id = e.user_id
         WHERE e.kind = 'money_scam_pattern' AND e.created_at >= ${from}
           AND ${inCountries(filter, sql`u.country`)}
         GROUP BY 1 ORDER BY 1`);
      // New Gold members sending Direct Specs abroad (owner decision, 14 Dec 2026, relayed by
      // api-coordinator; GAP-MOD09-67): an account created within the last 7 days whose current
      // plan is Gold (`users.plan`, the plan the entitlement service keeps for the member's
      // grants), with its cross-border Direct Specs, top 100: the account is under 7 days old, so
      // every request counted was sent in its first 7 days. A member
      // outside the admin's countries (the receiver was theirs) shows its id only.
      const newGold = await db.execute<MemberRow & { count: number }>(sql`
        SELECT u.id AS user_id, p.nickname, u.country::text AS country, ${ERASED('u')} AS erased,
               count(*)::int AS count
          FROM dm_requests d
          JOIN users u ON u.id = d.sender_id
          LEFT JOIN profiles p ON p.user_id = u.id
          JOIN users r ON r.id = d.recipient_id
         WHERE u.plan = 'gold' AND u.created_at > now() - interval '7 days'
           AND d.kind = 'direct_spec' AND d.is_cross_border
           AND ${inCountries(filter, sql`u.country`, sql`r.country`)}
         GROUP BY u.id, p.nickname, u.country, u.status, u.deleted_at
         ORDER BY count(*) DESC, u.id
         LIMIT 100`);
      const money = await db.execute<MemberRow & { count: number }>(sql`
        SELECT u.id AS user_id, p.nickname, u.country::text AS country, ${ERASED('u')} AS erased,
               count(*)::int AS count
          FROM trust_signals t
          JOIN users u ON u.id = t.user_id
          LEFT JOIN profiles p ON p.user_id = u.id
         WHERE t.signal = 'money_report' AND t.created_at >= ${from}
           AND ${inCountries(filter, sql`u.country`)}
         GROUP BY u.id, p.nickname, u.country, u.status, u.deleted_at
         ORDER BY count(*) DESC, u.id
         LIMIT 100`);
      // The other side of a one-to-one conversation is the receiver; a message without a sender
      // (system) has no sender country.
      const warned = await db.execute<{
        day: string;
        sender_country: string | null;
        receiver_country: string | null;
        count: number;
      }>(sql`
        SELECT ${day(sql`m.created_at`)} AS day, su.country::text AS sender_country,
               ru.country::text AS receiver_country, count(*)::int AS count
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          LEFT JOIN users su ON su.id = m.sender_id
          LEFT JOIN users ru ON ru.id = CASE WHEN m.sender_id = c.user_a THEN c.user_b
                                             ELSE c.user_a END
         WHERE m.safety_verdict = 'warned' AND m.created_at >= ${from}
           AND ${inCountries(filter, sql`su.country`, sql`ru.country`)}
         GROUP BY 1, 2, 3
         ORDER BY 1, count(*) DESC, 2 NULLS LAST, 3 NULLS LAST
         LIMIT 2000`);
      return {
        new_gold_abroad_limit: limit,
        new_gold_abroad: newGold.map((row) => ({
          // Visibility by the admin's own countries: a global admin narrowing to one sees all.
          member: memberVisible(countryFilter(actor.scopes), row.country)
            ? memberRef(row)
            : { user_id: row.user_id, nickname: null, country: null, erased: false },
          count: row.count,
        })),
        filtered_dm_requests_by_day: [...filtered],
        money_scam_escalations_by_day: [...scams],
        money_report_members: money.map((row) => ({ member: memberRef(row), count: row.count })),
        warned_messages: [...warned],
      };
    },

    async identityLinks(actor, query) {
      const [member] = await db.execute<{ country: string | null }>(sql`
        SELECT country::text AS country FROM users WHERE id = ${query.user_id}::uuid`);
      if (!member || !memberVisible(countryFilter(actor.scopes), member.country)) {
        throw new ProblemError('not_found');
      }
      const page = linkList.plan({ ...query, sort: 'confidence:desc' });
      const rows = await db.execute<LinkRow & { cursor_key: string }>(sql`
        SELECT ${LINK_COLUMNS}, ${page.key} AS cursor_key ${LINK_FROM}
         WHERE (identity_links.user_id = ${query.user_id}::uuid
                OR identity_links.linked_user_id = ${query.user_id}::uuid)
           ${page.where ? sql`AND ${page.where}` : sql``}
         ORDER BY ${sql.join(page.orderBy, sql`, `)}
         LIMIT ${page.fetch}`);
      const filter = countryFilter(actor.scopes);
      return page.toResponse([...rows], (row) => linkView(row, query.user_id, filter));
    },

    async reviewIdentityLink(actor, linkId, input, expected) {
      return withAuditedAdminTx(deps.database, actor.context, async (tx, audit) => {
        const row = await linkInScope(tx, actor, linkId, true);
        if (linkVersion(row.reviewed_at) !== expected) {
          throw new ProblemError('precondition_failed', {
            detail: 'The link changed since it was read.',
          });
        }
        await tx.execute(sql`
          UPDATE identity_links
             SET review_status = ${input.review_status}, reviewed_by = ${actor.adminId}::uuid,
                 reviewed_at = now()
           WHERE id = ${linkId}::uuid`);
        const after = await linkInScope(tx, actor, linkId, false);
        await audit({
          action: 'risk.identity_link.review',
          targetType: 'identity_link',
          targetId: linkId,
          before: { review_status: row.review_status, reviewed_at: row.reviewed_at },
          after: { review_status: after.review_status, reviewed_at: after.reviewed_at },
          plain: ['review_status', 'reviewed_at'],
        });
        return {
          link: linkView(after, after.user_id, countryFilter(actor.scopes)),
          version: linkVersion(after.reviewed_at),
        };
      });
    },

    async blocks(actor, query) {
      const filter = countryFilter(actor.scopes, query.country);
      const from = since(query.days);
      const scope = inCountries(filter, sql`bu.country`, sql`du.country`);
      const FROM = sql`
        FROM blocks b
        JOIN users bu ON bu.id = b.blocker_id
        JOIN users du ON du.id = b.blocked_id
       WHERE b.created_at >= ${from} AND ${scope}`;
      const byDay = await db.execute<{ day: string; count: number }>(sql`
        SELECT ${day(sql`b.created_at`)} AS day, count(*)::int AS count ${FROM}
         GROUP BY 1 ORDER BY 1`);
      const bySurface = await db.execute<{ surface: string; count: number }>(sql`
        SELECT b.surface, count(*)::int AS count ${FROM}
         GROUP BY 1 ORDER BY count(*) DESC, 1`);
      const [totals] = await db.execute<{ blocks: number; unblocks: number }>(sql`
        SELECT count(*)::int AS blocks, count(b.unblocked_at)::int AS unblocks ${FROM}`);
      const many = await db.execute<MemberRow & { count: number }>(sql`
        SELECT u.id AS user_id, p.nickname, u.country::text AS country, ${ERASED('u')} AS erased,
               count(*)::int AS count
          FROM trust_signals t
          JOIN users u ON u.id = t.user_id
          LEFT JOIN profiles p ON p.user_id = u.id
         WHERE t.signal = 'blocked_by_many' AND t.created_at >= ${from}
           AND ${inCountries(filter, sql`u.country`)}
         GROUP BY u.id, p.nickname, u.country, u.status, u.deleted_at
         ORDER BY count(*) DESC, u.id
         LIMIT ${deps.topMembers?.() ?? BLOCKED_BY_MANY_SETTINGS['risk.top_members'].fallback}`);
      return {
        by_day: [...byDay],
        by_surface: bySurface.map((row) => ({
          surface: row.surface as BlocksSurface,
          count: row.count,
        })),
        blocked_by_many: many.map((row) => ({ member: memberRef(row), count: row.count })),
        unblock_rate: unblockRate(totals?.blocks ?? 0, totals?.unblocks ?? 0),
      };
    },

    async devices(query) {
      const sort = DEVICE_SORTS[query.sort]!;
      const position = query.cursor
        ? deviceCursor.decode(query.cursor, query.sort, sort.kind)
        : undefined;
      if (position === null) throw badCursor();
      const rows = await db.execute<DeviceRow>(sql`
        SELECT encode(d.fingerprint_hash, 'hex') AS fingerprint_hash,
               d.risk_score::text AS risk_score, d.risk_reasons,
               d.linked_users, ${iso(sql`d.banned_at`)} AS banned_at, d.ban_reason, d.banned_by,
               ad.display_name AS banned_by_name,
               (SELECT a.id FROM admin_approvals a
                 WHERE a.target_type = ${DEVICE_TARGET}
                   AND a.target_id = encode(d.fingerprint_hash, 'hex')
                   AND a.status = 'pending' AND a.expires_at > now()
                 ORDER BY a.requested_at DESC LIMIT 1) AS pending_approval_id,
               ${iso(sql`d.first_seen_at`)} AS first_seen_at,
               ${iso(sql`d.last_seen_at`)} AS last_seen_at,
               ${keyText(sort.column, sort.kind)} AS sort_key
          FROM risk_devices d
          LEFT JOIN admin_users ad ON ad.id = d.banned_by
         WHERE true
           ${query.banned === undefined ? sql`` : query.banned ? sql`AND d.banned_at IS NOT NULL` : sql`AND d.banned_at IS NULL`}
           ${
             position
               ? sql`AND (${sort.column}, d.fingerprint_hash) < (${keyValue(position.key, sort.kind)}, decode(${position.id}, 'hex'))`
               : sql``
           }
         ORDER BY ${sort.column} DESC, d.fingerprint_hash DESC
         LIMIT ${query.limit + 1}`);
      return pageOf(
        [...rows],
        query.limit,
        (row) =>
          deviceCursor.encode({ sort: query.sort, key: row.sort_key, id: row.fingerprint_hash }),
        (row) => ({
          fingerprint_hash: row.fingerprint_hash,
          risk_score: Number(row.risk_score),
          risk_reasons: row.risk_reasons,
          linked_users: row.linked_users,
          banned_at: row.banned_at,
          ban_reason: row.ban_reason,
          banned_by:
            row.banned_by === null
              ? null
              : { admin_id: row.banned_by, display_name: row.banned_by_name ?? '' },
          pending_approval_id: row.pending_approval_id,
          first_seen_at: row.first_seen_at,
          last_seen_at: row.last_seen_at,
        }),
      );
    },

    async ips(query) {
      const sort = IP_SORTS[query.sort]!;
      const position = query.cursor
        ? ipCursor.decode(query.cursor, query.sort, sort.kind)
        : undefined;
      if (position === null) throw badCursor();
      const rows = await db.execute<IpRow>(sql`
        SELECT host(i.ip) AS ip, i.asn, i.as_org, i.country::text AS country, i.is_vpn,
               i.is_hosting, i.risk_score::text AS risk_score,
               ${iso(sql`i.updated_at`)} AS updated_at,
               ${keyText(sort.column, sort.kind)} AS sort_key
          FROM risk_ips i
         WHERE true
           ${query.is_vpn === undefined ? sql`` : sql`AND i.is_vpn IS ${query.is_vpn ? sql`TRUE` : sql`NOT TRUE`}`}
           ${query.is_hosting === undefined ? sql`` : sql`AND i.is_hosting IS ${query.is_hosting ? sql`TRUE` : sql`NOT TRUE`}`}
           ${
             position
               ? sql`AND (${sort.column}, i.ip) < (${keyValue(position.key, sort.kind)}, ${position.id}::inet)`
               : sql``
           }
         ORDER BY ${sort.column} DESC, i.ip DESC
         LIMIT ${query.limit + 1}`);
      return pageOf(
        [...rows],
        query.limit,
        (row) => ipCursor.encode({ sort: query.sort, key: row.sort_key, id: row.ip }),
        (row) => ({
          ip: row.ip,
          asn: row.asn,
          as_org: row.as_org,
          country: row.country,
          is_vpn: row.is_vpn,
          is_hosting: row.is_hosting,
          risk_score: Number(row.risk_score),
          updated_at: row.updated_at,
        }),
      );
    },
  };
};

type BlocksSurface = Awaited<ReturnType<SafetyRisk['blocks']>>['by_surface'][number]['surface'];
