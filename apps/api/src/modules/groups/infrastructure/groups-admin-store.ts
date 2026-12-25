import { enqueueNotification, type Database, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { createCursorCodec } from '../../../platform/pagination';
import { scopeAllows, withAuditedAdminTx, type AuditFn } from '../../admin-access';
import { decideCases, openCasesFor } from '../../review-queue';
import type {
  AdminGroupMembersQuery,
  AdminGroupsQuery,
  GroupsAdminActor,
  GroupsAdminStore,
  GroupStatusAction,
} from '../application/groups-admin';
import type { AudienceMember } from '../application/groups-manage';
import { iso } from './groups-store';

// A18 Groups in PostgreSQL (MOD-12-API-09, P-0584; TRX-369). The admin API writes the rows itself,
// as every admin module does (app_admin_api: BYPASSRLS, permissions in code, the audit row in the
// same transaction: `withAuditedAdminTx`); the member invariants the definers keep (one active
// owner, the member count, a removed member's RSVPs) are kept here the same way.

/** What a read needs: a transaction (writes) or the admin pool (reads, no transaction). */
type Reader = Pick<Tx, 'execute'>;
const rows = async <T>(tx: Reader, query: SQL) => (await tx.execute(query)) as unknown as T[];
/** MOD-01 rule 37: admin code opens transactions only through withAuditedAdminTx; reads use the pool. */
const read = <T>(database: Database, run: (reader: Reader) => Promise<T>) => run(database.db);

/** A group's country: its city's, else its owner's (as `create_group`'s review case). */
const COUNTRY = sql`coalesce(c.country, ou.country)`;
const FROM = sql`groups g JOIN users ou ON ou.id = g.owner_id LEFT JOIN cities c ON c.id = g.city_id
                 LEFT JOIN profiles op ON op.user_id = g.owner_id`;
const PAGE = 20;
/** P-1007 (TRX-783): A18's list page, admin-managed within 1..100 (no ADM pager here). */
export const ADMIN_GROUPS_PAGE_SETTINGS = {
  'groups.admin_page_size': { fallback: PAGE, min: 1, max: 100 },
} as const;

export const adminGroupsCodec = () =>
  createCursorCodec({ list: 'admin.groups', sort: 'created_at:asc', kind: 'timestamp' });

/**
 * P-0896 (TRX-671): a group's members, owner first, then admins, then members, oldest first. The
 * key is that order as text (the role's rank, then the join or request time in microseconds,
 * zero-padded), compared byte by byte (`COLLATE "C"`), with the member's id breaking ties.
 */
export const adminGroupMembersCodec = () =>
  createCursorCodec({ list: 'admin.group-members', sort: 'role,joined_at:asc', kind: 'text' });
const MEMBERS_PAGE = 50;
const MEMBER_KEY = sql`((CASE gm.role WHEN 'owner' THEN '0' WHEN 'admin' THEN '1' ELSE '2' END)
  || ':' || lpad(((extract(epoch FROM coalesce(gm.joined_at, gm.requested_at, 'epoch'::timestamptz))
                   * 1000000)::bigint)::text, 20, '0')) COLLATE "C"`;

interface MemberRaw {
  user_id: string;
  nickname: string | null;
  role: string;
  status: string;
  tier: string;
  joined_at: string | null;
  sort_key: string;
}

interface RowRaw {
  id: string;
  name: string;
  description: string | null;
  owner_id: string;
  owner_nickname: string | null;
  owner_role: string;
  city_id: number | null;
  city_name: string | null;
  join_rule: string;
  post_rule: string;
  status: string;
  member_count: number;
  max_members: number;
  created_at: string;
  country: string;
  sort_key: string;
}

const ROW = sql`g.id::text AS id, g.name, g.description, g.owner_id::text AS owner_id,
  op.nickname AS owner_nickname, ou.role::text AS owner_role, g.city_id, c.name AS city_name,
  g.join_rule::text AS join_rule,
  g.post_rule::text AS post_rule, g.status::text AS status, g.member_count, g.max_members::int AS max_members,
  ${iso(sql`g.created_at`)} AS created_at, ${COUNTRY} AS country,
  ((extract(epoch FROM g.created_at) * 1000000)::bigint)::text AS sort_key`;

const rowView = (r: RowRaw) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  owner_id: r.owner_id,
  owner_nickname: r.owner_nickname,
  owner_role: r.owner_role,
  city_id: r.city_id,
  // P-0887: the console names the city without reading the markets catalogue (config.markets).
  city_name: r.city_name,
  join_rule: r.join_rule,
  post_rule: r.post_rule,
  status: r.status,
  member_count: r.member_count,
  max_members: r.max_members,
  created_at: r.created_at,
});

const inScope = (actor: GroupsAdminActor, row: Pick<RowRaw, 'country' | 'city_id'>) =>
  scopeAllows(
    actor.scopes,
    { country: row.country, city: row.city_id === null ? null : String(row.city_id) },
    actor.adminId,
  );

/** The list's scope filter (rule 21): global, or one of the countries or cities granted. */
const scopeFilter = (actor: GroupsAdminActor): SQL => {
  if (actor.scopes.some((s) => s.kind === 'global')) return sql`true`;
  const countries = actor.scopes
    .filter((s) => s.kind === 'country' && s.value)
    .map((s) => s.value!);
  const cities = actor.scopes.filter((s) => s.kind === 'city' && s.value).map((s) => s.value!);
  if (countries.length === 0 && cities.length === 0) return sql`false`;
  return sql`(${COUNTRY} = ANY(${`{${countries.join(',')}}`}::text[])
              OR g.city_id::text = ANY(${`{${cities.join(',')}}`}::text[]))`;
};

/** The group, locked for a write; 404 when unknown or out of the admin's scope (rule 21). */
const loadForWrite = async (tx: Tx, actor: GroupsAdminActor, groupId: string) => {
  const [row] = await rows<
    RowRaw & { review_note_key: string | null; paused_by_admin: string | null }
  >(
    tx,
    sql`SELECT ${ROW}, g.review_note_key, g.paused_by_admin::text AS paused_by_admin
          FROM ${FROM} WHERE g.id = ${groupId}::uuid FOR UPDATE OF g`,
  );
  if (!row || !inScope(actor, row)) throw new ProblemError('not_found');
  return row;
};

const detailOf = async (tx: Reader, groupId: string) => {
  const [row] = await rows<
    RowRaw & {
      topic: string;
      icon_key: string | null;
      slug: string | null;
      review_note_key: string | null;
      rename_requested_at: string | null;
      rules: { position: number; text: string }[] | null;
      by_role: Record<string, number> | null;
      by_status: Record<string, number> | null;
      flagged: number;
      events: number;
      reports: number;
    }
  >(
    tx,
    sql`SELECT ${ROW}, g.topic, g.icon_key, g.slug, g.review_note_key,
               ${iso(sql`g.rename_requested_at`)} AS rename_requested_at,
               (SELECT jsonb_agg(jsonb_build_object('position', r.position, 'text', r.text)
                                 ORDER BY r.position)
                  FROM group_rules r WHERE r.group_id = g.id) AS rules,
               (SELECT jsonb_object_agg(x.role, x.n) FROM (
                  SELECT gm.role::text AS role, count(*)::int AS n FROM group_members gm
                   WHERE gm.group_id = g.id AND gm.status = 'active' GROUP BY gm.role) x) AS by_role,
               (SELECT jsonb_object_agg(x.status, x.n) FROM (
                  SELECT gm.status::text AS status, count(*)::int AS n FROM group_members gm
                   WHERE gm.group_id = g.id GROUP BY gm.status) x) AS by_status,
               (SELECT count(*)::int FROM group_messages m
                 WHERE m.group_id = g.id AND cardinality(m.safety_flags) > 0) AS flagged,
               (SELECT count(*)::int FROM meetups mt WHERE mt.group_id = g.id) AS events,
               (SELECT count(*)::int FROM reports r
                 WHERE r.subject_type = 'group' AND r.subject_id = g.id) AS reports
          FROM ${FROM} WHERE g.id = ${groupId}::uuid`,
  );
  if (!row) throw new ProblemError('not_found');
  const roles = row.by_role ?? {};
  return {
    ...rowView(row),
    topic: row.topic,
    icon_key: row.icon_key,
    slug: row.slug,
    rules: (row.rules ?? []).map((r) => ({ position: Number(r.position), text: r.text })),
    review_note_key: row.review_note_key,
    rename_requested_at: row.rename_requested_at,
    member_counts: {
      by_role: { owner: roles.owner ?? 0, admin: roles.admin ?? 0, member: roles.member ?? 0 },
      by_status: row.by_status ?? {},
    },
    // Counts only, never a body (rule 22). Reports of the group itself (P-0738; GAP-MOD12-20).
    flagged_message_count: row.flagged,
    report_count: row.reports,
    event_count: row.events,
  };
};

/**
 * The open review cases opened by reports of the group (P-0738, coordinator Q5 (c)): sourced on
 * their first report, found through the reports' subject. Locked for the decision.
 */
const openReportCases = (tx: Tx, groupId: string) =>
  tx.execute<{ id: string }>(sql`
    SELECT c.id::text AS id FROM moderation_cases c
      JOIN reports r ON c.source_table = 'reports' AND r.id = c.source_id
     WHERE c.kind = 'group_review' AND r.subject_type = 'group' AND r.subject_id = ${groupId}::uuid
       AND c.status IN ('queued', 'claimed')
     ORDER BY c.id
       FOR UPDATE OF c`);

/** The open review case decided, and the ledger row of the decision (insert-only). */
const decide = async (
  tx: Tx,
  actor: GroupsAdminActor,
  row: RowRaw,
  action: 'approve_group' | 'remove_group',
  reason: string,
) => {
  const open = await openCasesFor(tx, { table: 'groups', id: row.id, kinds: ['group_review'] });
  // P-0738 (coordinator, Q5 (c)): the open review cases opened by reports of this group, sourced
  // on their first report, are decided with it; their reports are resolved (the group removed:
  // actioned; approved: dismissed).
  const reported = await openReportCases(tx, row.id);
  await decideCases(tx, [...open.map((c) => c.id), ...reported.map((c) => c.id)], action);
  if (reported.length > 0) {
    await tx.execute(sql`
      UPDATE reports
         SET status = ${action === 'remove_group' ? 'actioned' : 'dismissed'}::report_status_t,
             resolution_code = ${action}, resolved_at = now(), updated_at = now()
       WHERE case_id = ANY(${`{${reported.map((c) => c.id).join(',')}}`}::uuid[])
         AND status NOT IN ('actioned', 'dismissed', 'duplicate')`);
  }
  await tx.execute(sql`
    INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                    target_id, action, reason_code, note)
    VALUES (${open[0]?.id ?? null}::uuid, 'admin', ${actor.adminId}::uuid, ${row.owner_id}::uuid,
            'group', ${row.id}::uuid, ${action}::moderation_action_t, ${action}, ${reason})`);
};

/** The status moves of A18, with the state each needs (409 otherwise). */
const MOVES: Record<
  GroupStatusAction,
  { from: readonly string[]; to: string; audit: string; refusal: 'not_pending' | 'illegal_state' }
> = {
  approve: {
    from: ['pending_review'],
    to: 'active',
    audit: 'group.approve',
    refusal: 'not_pending',
  },
  // From paused too, to hold an owner's own pause (api-coordinator, 16 Dec 2026); never twice.
  pause: {
    from: ['active', 'paused'],
    to: 'paused',
    audit: 'group.pause',
    refusal: 'illegal_state',
  },
  resume: { from: ['paused'], to: 'active', audit: 'group.resume', refusal: 'illegal_state' },
  remove: {
    from: ['pending_review', 'active', 'paused'],
    to: 'removed',
    audit: 'group.remove',
    refusal: 'illegal_state',
  },
};

const audited = <T>(
  database: Database,
  actor: GroupsAdminActor,
  run: (tx: Tx, audit: AuditFn) => Promise<T>,
) => withAuditedAdminTx(database, actor.context, run);

export const postgresGroupsAdminStore = (
  database: Database,
  /** `groups.admin_page_size`, read per list (P-1007); else 20. */
  pageSize: () => number = () => PAGE,
): GroupsAdminStore => ({
  list: (actor, query: AdminGroupsQuery) =>
    read(database, async (tx) => {
      const codec = adminGroupsCodec();
      const size = pageSize();
      const at = codec.decode(query.cursor);
      const found = await rows<RowRaw>(
        tx,
        sql`SELECT ${ROW} FROM ${FROM}
             WHERE g.status = ${query.status}::group_status_t AND ${scopeFilter(actor)}
               ${
                 // P-0738 (GAP-MOD12-20): groups that members have reported.
                 query.has_reports === true
                   ? sql`AND EXISTS (SELECT 1 FROM reports r
                                      WHERE r.subject_type = 'group' AND r.subject_id = g.id)`
                   : sql``
               }
               ${query.city_id === undefined ? sql`` : sql`AND g.city_id = ${query.city_id}`}
               ${query.join_rule === undefined ? sql`` : sql`AND g.join_rule = ${query.join_rule}::group_join_rule_t`}
               ${query.q === undefined ? sql`` : sql`AND g.search_tsv @@ websearch_to_tsquery('simple', ${query.q})`}
               ${
                 at
                   ? sql`AND (g.created_at, g.id) > ('epoch'::timestamptz + ${at.key}::bigint * interval '1 microsecond', ${at.id}::uuid)`
                   : sql``
               }
             ORDER BY g.created_at, g.id
             LIMIT ${size + 1}`,
      );
      const page = found.slice(0, size);
      const last = page.at(-1);
      const more = found.length > size;
      return {
        items: page.map(rowView),
        next_cursor:
          more && last ? codec.encode({ key: last.sort_key, id: last.id, toward: 'next' }) : null,
        has_more: more,
      };
    }),

  detail: (actor, groupId) =>
    read(database, async (tx) => {
      const [row] = await rows<RowRaw>(
        tx,
        sql`SELECT ${ROW} FROM ${FROM} WHERE g.id = ${groupId}::uuid`,
      );
      if (!row || !inScope(actor, row)) throw new ProblemError('not_found');
      return detailOf(tx, groupId);
    }),

  members: (actor, groupId, query: AdminGroupMembersQuery) =>
    read(database, async (tx) => {
      const [group] = await rows<RowRaw>(
        tx,
        sql`SELECT ${ROW} FROM ${FROM} WHERE g.id = ${groupId}::uuid`,
      );
      if (!group || !inScope(actor, group)) throw new ProblemError('not_found');
      const codec = adminGroupMembersCodec();
      const at = codec.decode(query.cursor);
      const found = await rows<MemberRaw>(
        tx,
        sql`SELECT gm.user_id::text AS user_id, p.nickname, gm.role::text AS role,
                   gm.status::text AS status, u.role::text AS tier,
                   ${iso(sql`gm.joined_at`)} AS joined_at, ${MEMBER_KEY} AS sort_key
              FROM group_members gm JOIN users u ON u.id = gm.user_id
              LEFT JOIN profiles p ON p.user_id = gm.user_id
             WHERE gm.group_id = ${groupId}::uuid
               ${query.role === undefined ? sql`` : sql`AND gm.role = ${query.role}::group_role_t`}
               ${
                 query.status === undefined
                   ? sql``
                   : sql`AND gm.status = ${query.status}::group_member_status_t`
               }
               ${at ? sql`AND (${MEMBER_KEY}, gm.user_id) > (${at.key}::text COLLATE "C", ${at.id}::uuid)` : sql``}
             ORDER BY ${MEMBER_KEY}, gm.user_id
             LIMIT ${MEMBERS_PAGE + 1}`,
      );
      const page = found.slice(0, MEMBERS_PAGE);
      const last = page.at(-1);
      const more = found.length > MEMBERS_PAGE;
      return {
        // Who is in the group, never what they wrote (rule 22).
        items: page.map((m) => ({
          user_id: m.user_id,
          nickname: m.nickname,
          role: m.role,
          status: m.status,
          tier: m.tier,
          joined_at: m.joined_at,
        })),
        next_cursor:
          more && last
            ? codec.encode({ key: last.sort_key, id: last.user_id, toward: 'next' })
            : null,
        has_more: more,
      };
    }),

  act: (actor, groupId, action) =>
    audited(database, actor, async (tx, audit) => {
      const row = await loadForWrite(tx, actor, groupId);
      const move = MOVES[action];
      const held = row.paused_by_admin !== null;
      if (!move.from.includes(row.status) || (action === 'pause' && held)) {
        throw new ProblemError(move.refusal);
      }
      await tx.execute(
        // 0179: an A18 pause holds the group for staff; every other move lifts the marker.
        sql`UPDATE groups SET status = ${move.to}::group_status_t,
                   paused_by_admin = ${action === 'pause' ? actor.adminId : null}::uuid
             WHERE id = ${groupId}::uuid`,
      );
      const reason = actor.context.reason ?? '';
      if (action === 'approve') {
        await decide(tx, actor, row, 'approve_group', reason);
        // N32 to the owner: their group is live (the copy's argument is `group`, TRX-176).
        await enqueueNotification(tx, {
          templateCode: 'N32',
          recipient: { kind: 'member', userId: row.owner_id },
          params: { group: row.name, group_id: groupId },
          dedupeKey: `n32:approve:${groupId}`,
        });
      }
      if (action === 'remove') await decide(tx, actor, row, 'remove_group', reason);
      await audit({
        action: move.audit,
        targetType: 'group',
        targetId: groupId,
        before: { status: row.status },
        after: { status: move.to },
        plain: ['status'],
      });
      return detailOf(tx, groupId);
    }),

  transfer: (actor, groupId, userId) =>
    audited(database, actor, async (tx, audit) => {
      const row = await loadForWrite(tx, actor, groupId);
      if (row.status === 'removed' || row.status === 'deleted') {
        throw new ProblemError('not_found');
      }
      const [them] = await rows<{ role: string; blocked: boolean }>(
        tx,
        sql`SELECT gm.role::text AS role,
                   EXISTS (SELECT 1 FROM blocks b WHERE b.unblocked_at IS NULL
                            AND ((b.blocker_id = ${row.owner_id}::uuid AND b.blocked_id = gm.user_id)
                                 OR (b.blocker_id = gm.user_id AND b.blocked_id = ${row.owner_id}::uuid)))
                     AS blocked
              FROM group_members gm
             WHERE gm.group_id = ${groupId}::uuid AND gm.user_id = ${userId}::uuid
               AND gm.status = 'active'
             FOR UPDATE`,
      );
      // Never across a block, as the member path (api-coordinator, 16 Dec 2026): 404.
      if (!them || them.blocked) throw new ProblemError('not_found');
      if (them.role !== 'admin') throw new ProblemError('group_role_required');
      // The old owner first, so uq_group_one_owner never sees two.
      await tx.execute(sql`
        UPDATE group_members SET role = 'admin'
         WHERE group_id = ${groupId}::uuid AND user_id = ${row.owner_id}::uuid`);
      await tx.execute(sql`
        UPDATE group_members SET role = 'owner'
         WHERE group_id = ${groupId}::uuid AND user_id = ${userId}::uuid`);
      await tx.execute(
        sql`UPDATE groups SET owner_id = ${userId}::uuid WHERE id = ${groupId}::uuid`,
      );
      await audit({
        action: 'group.transfer',
        targetType: 'group',
        targetId: groupId,
        before: { owner_id: row.owner_id },
        after: { owner_id: userId },
        plain: ['owner_id'],
      });
      return detailOf(tx, groupId);
    }),

  dismissReports: (actor, groupId) =>
    audited(database, actor, async (tx, audit) => {
      const row = await loadForWrite(tx, actor, groupId);
      // P-0746 (GAP-MOD12-48): the group is kept as it is; only its reports are closed.
      const open = await openReportCases(tx, groupId);
      if (open.length === 0) {
        throw new ProblemError('illegal_state', {
          detail: 'No report of this group is waiting for a decision.',
        });
      }
      const ids = open.map((c) => c.id);
      await decideCases(tx, ids, 'dismiss');
      const reason = actor.context.reason ?? '';
      // One ledger row per case (insert-only), as a dismissal from A14 writes.
      await tx.execute(sql`
        INSERT INTO moderation_actions (case_id, actor_kind, admin_id, target_user_id, target_type,
                                        target_id, action, reason_code, note)
        SELECT c, 'admin', ${actor.adminId}::uuid, NULL, 'group', ${groupId}::uuid, 'dismiss',
               'dismiss', ${reason}
          FROM unnest(${`{${ids.join(',')}}`}::uuid[]) AS c`);
      const dismissed = await tx.execute<{ id: string }>(sql`
        UPDATE reports
           SET status = 'dismissed', resolution_code = 'dismiss', resolved_at = now(),
               updated_at = now()
         WHERE case_id = ANY(${`{${ids.join(',')}}`}::uuid[])
           AND status NOT IN ('actioned', 'dismissed', 'duplicate')
        RETURNING id::text AS id`);
      await audit({
        action: 'group.reports.dismiss',
        targetType: 'group',
        targetId: groupId,
        before: { status: row.status, open_report_cases: ids.length },
        after: {
          status: row.status,
          open_report_cases: 0,
          reports_dismissed: dismissed.length,
        },
        plain: ['status', 'open_report_cases', 'reports_dismissed'],
      });
      return detailOf(tx, groupId);
    }),

  requestRename: (actor, groupId, noteKey) =>
    audited(database, actor, async (tx, audit) => {
      const row = await loadForWrite(tx, actor, groupId);
      if (row.status === 'removed' || row.status === 'deleted') {
        throw new ProblemError('not_found');
      }
      // Back to review, hidden, until the owner renames (api-coordinator, 16 Dec 2026); the review
      // case stays open and undecided. A staff pause ends here (0179): the owner is asked to
      // rename, which update_group refuses while the marker stands.
      await tx.execute(sql`
        UPDATE groups SET status = 'pending_review', review_note_key = ${noteKey},
                          rename_requested_at = now(), paused_by_admin = NULL
         WHERE id = ${groupId}::uuid`);
      await audit({
        action: 'group.reject_name',
        targetType: 'group',
        targetId: groupId,
        before: { status: row.status, review_note_key: row.review_note_key },
        after: { status: 'pending_review', review_note_key: noteKey },
        plain: ['status', 'review_note_key'],
      });
      return detailOf(tx, groupId);
    }),

  removeMember: (actor, groupId, userId) =>
    audited(database, actor, async (tx, audit) => {
      await loadForWrite(tx, actor, groupId);
      const [them] = await rows<{ role: string }>(
        tx,
        sql`SELECT gm.role::text AS role FROM group_members gm
             WHERE gm.group_id = ${groupId}::uuid AND gm.user_id = ${userId}::uuid
               AND gm.status = 'active'
             FOR UPDATE`,
      );
      if (!them) throw new ProblemError('not_found');
      if (them.role === 'owner') throw new ProblemError('owner_cannot_leave');
      await tx.execute(sql`
        UPDATE group_members
           SET status = 'removed', removed_by_admin = ${actor.adminId}::uuid, left_at = now()
         WHERE group_id = ${groupId}::uuid AND user_id = ${userId}::uuid`);
      await tx.execute(
        sql`UPDATE groups SET member_count = member_count - 1 WHERE id = ${groupId}::uuid`,
      );
      // Their open RSVPs on this group's upcoming events end with them, as remove_member() (0146).
      await tx.execute(sql`
        UPDATE meetup_rsvps r SET status = 'cancelled', responded_at = now()
          FROM meetups m
         WHERE r.meetup_id = m.id AND m.group_id = ${groupId}::uuid AND r.user_id = ${userId}::uuid
           AND m.starts_at > now()
           AND r.status IN ('invited', 'going', 'maybe', 'pending_approval', 'waitlist')`);
      await audit({
        action: 'group.member_remove',
        targetType: 'group',
        targetId: groupId,
        before: { member_id: userId, status: 'active' },
        after: { member_id: userId, status: 'removed' },
        plain: ['status'],
      });
      return detailOf(tx, groupId);
    }),

  audience: (groupId) =>
    read(database, async (tx) => {
      const [group] = await rows<{ status: string }>(
        tx,
        sql`SELECT status::text AS status FROM groups WHERE id = ${groupId}::uuid`,
      );
      if (!group) return null;
      const members = await rows<{
        user_id: string;
        status: string;
        role: string;
        muted: boolean;
        unread_count: number;
        last_read_at: string | null;
        joined_at: string | null;
        requested_at: string | null;
      }>(
        tx,
        sql`SELECT gm.user_id::text AS user_id, gm.status::text AS status, gm.role::text AS role,
                   gm.muted, gm.unread_count, ${iso(sql`gm.last_read_at`)} AS last_read_at,
                   ${iso(sql`gm.joined_at`)} AS joined_at, ${iso(sql`gm.requested_at`)} AS requested_at
              FROM group_members gm
             WHERE gm.group_id = ${groupId}::uuid AND gm.status = 'active'`,
      );
      return {
        status: group.status,
        members: members.map((m): AudienceMember => ({
          userId: m.user_id,
          membership: {
            status: m.status,
            role: m.role,
            muted: m.muted,
            unreadCount: m.unread_count,
            lastReadAt: m.last_read_at,
            joinedAt: m.joined_at,
            requestedAt: m.requested_at,
          },
        })),
      };
    }),
});
